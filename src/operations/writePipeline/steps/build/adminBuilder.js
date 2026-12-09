const deepcopy = require('deepcopy');
const { assertTypeEquals } = require('../../../../utils/assertType');
const { PatientFilterManager } = require('../../../../fhir/patientFilterManager');
const { DatabaseAttachmentManager } = require('../../../../dataLayer/databaseAttachmentManager');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { ResourceValidator } = require('../../../common/resourceValidator');
const { OwnerColumnHandler } = require('../../../../preSaveHandlers/handlers/ownerColumnHandler');
const {
    SourceAssigningAuthorityColumnHandler
} = require('../../../../preSaveHandlers/handlers/sourceAssigningAuthorityColumnHandler');
const { FhirResourceWriteSerializer } = require('../../../../fhir/fhirResourceWriteSerializer');
const { ALL_WRITE_ENRICHMENTS } = require('../../../../fhir/writeEnrichments');
const { BadRequestError } = require('../../../../utils/httpErrors');
const { generateUUID } = require('../../../../utils/uid.util');
const { GRIDFS: { RETRIEVE }, BLOB_OP } = require('../../../../constants');
const { InsertBuilder } = require('./insertBuilder');
const { SmartMergeBuilder } = require('./smartMergeBuilder');
const { ReplaceBuilder } = require('./replaceBuilder');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../../writeFailure');
const { WriteItem } = require('../../writeItem');
const { WriteContext } = require('../../writeContext');

/**
 * The resource types whose patient reference an admin write never rewrites, whatever the patient
 * field mapping says. A Person's links are changed only through the link changes.
 */
const NON_REWRITABLE_RESOURCE_TYPES = new Set(['Person']);

/**
 * The suffix of a patient field mapping that names a reference.
 */
const REFERENCE_SUFFIX = '.reference';

/**
 * The builder for the `buildDocument` step of an admin write, per item. It reads the item's
 * `adminChange`, builds the document the change asks for as the item's body, and has the
 * composed builder for that kind of write build it: a new Person by the insert builder, a link
 * added to a stored resource by the smart merge builder, and a link removed or a patient
 * reference rewritten by the replace builder. A change that is already in place is a no-op, and
 * so is a patient reference rewrite on a resource with no single patient reference that can be
 * rewritten (a Person, a type with no patient reference field, or a field that is missing or a
 * list): nothing is built or written for it.
 *
 * The body of a link removal or a patient reference rewrite is built from a copy of the stored
 * document with its GridFS attachments and its base64 data kept in cloud storage read back in, as
 * PATCH does, because the replace builder treats data the body leaves out as removed. The builder
 * itself never writes `item.stored`; the composed builders may (the smart merge builder replaces it
 * with its pre-saved copy).
 *
 * Before a build it sets the request method the history entry records, as the old admin writer
 * does: `POST` for the new Person and `PATCH` for a change to a stored resource. A no-op leaves the
 * method alone. The request info is the admin write runner's own copy for this one write, the
 * instance the bulk inserter writes the history from, so nothing shared is changed. The method is
 * set once per context, so it is right only while an admin run has exactly one item, as it does.
 */
class AdminBuilder {
    /**
     * Keeps the composed builders, the patient field mapping, the GridFS and base64 managers
     * that read the stored data back in and the validator that checks a new Person's meta, checks
     * that each has the expected type, and maps each change kind to the method that builds it.
     * @param {InsertBuilder} insertBuilder
     * @param {SmartMergeBuilder} smartMergeBuilder
     * @param {ReplaceBuilder} replaceBuilder
     * @param {PatientFilterManager} patientFilterManager
     * @param {DatabaseAttachmentManager} databaseAttachmentManager
     * @param {Base64DataManager} base64DataManager
     * @param {ResourceValidator} resourceValidator
     * @param {OwnerColumnHandler} ownerColumnHandler
     * @param {SourceAssigningAuthorityColumnHandler} sourceAssigningAuthorityColumnHandler
     */
    constructor ({
        insertBuilder,
        smartMergeBuilder,
        replaceBuilder,
        patientFilterManager,
        databaseAttachmentManager,
        base64DataManager,
        resourceValidator,
        ownerColumnHandler,
        sourceAssigningAuthorityColumnHandler
    }) {
        /**
         * @type {InsertBuilder}
         */
        this.insertBuilder = insertBuilder;
        assertTypeEquals(insertBuilder, InsertBuilder);
        /**
         * @type {SmartMergeBuilder}
         */
        this.smartMergeBuilder = smartMergeBuilder;
        assertTypeEquals(smartMergeBuilder, SmartMergeBuilder);
        /**
         * @type {ReplaceBuilder}
         */
        this.replaceBuilder = replaceBuilder;
        assertTypeEquals(replaceBuilder, ReplaceBuilder);
        /**
         * @type {PatientFilterManager}
         */
        this.patientFilterManager = patientFilterManager;
        assertTypeEquals(patientFilterManager, PatientFilterManager);
        /**
         * @type {DatabaseAttachmentManager}
         */
        this.databaseAttachmentManager = databaseAttachmentManager;
        assertTypeEquals(databaseAttachmentManager, DatabaseAttachmentManager);
        /**
         * @type {Base64DataManager}
         */
        this.base64DataManager = base64DataManager;
        assertTypeEquals(base64DataManager, Base64DataManager);
        /**
         * @type {ResourceValidator}
         */
        this.resourceValidator = resourceValidator;
        assertTypeEquals(resourceValidator, ResourceValidator);
        /**
         * @type {OwnerColumnHandler}
         */
        this.ownerColumnHandler = ownerColumnHandler;
        assertTypeEquals(ownerColumnHandler, OwnerColumnHandler);
        /**
         * @type {SourceAssigningAuthorityColumnHandler}
         */
        this.sourceAssigningAuthorityColumnHandler = sourceAssigningAuthorityColumnHandler;
        assertTypeEquals(sourceAssigningAuthorityColumnHandler, SourceAssigningAuthorityColumnHandler);
        /**
         * @type {Map<string, function(Object): Promise<WriteFailure|null>>}
         */
        this.changeBuilders = new Map([
            ['addLink', (args) => this._buildAddLinkAsync(args)],
            ['removeLink', (args) => this._buildRemoveLinkAsync(args)],
            ['removeLinks', (args) => this._buildRemoveLinksAsync(args)],
            ['rewritePatientReference', (args) => this._buildRewritePatientReferenceAsync(args)]
        ]);
    }

    /**
     * Builds the item's new document for its change and sets `candidate` and `writeMode`, as the
     * composed builder does, or sets `candidate` to null and `writeMode` to 'update' when the
     * change is a no-op. Returns the composed builder's failure, a `BUILD` failure carrying a
     * `BadRequestError` for an unknown change kind, or null.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<WriteFailure|null>}
     */
    async buildAsync ({ item, context }) {
        const kind = item.adminChange.kind;
        const buildChangeAsync = this.changeBuilders.get(kind);
        if (!buildChangeAsync) {
            return this._badRequestFailure({ item, message: `Unsupported admin change: ${kind}` });
        }
        return await buildChangeAsync({ item, context });
    }

    /**
     * Adds a link to the change's `linkTarget`, named `<Type>/<id>` by the id the caller sent, as
     * the old admin path does; preSave adds the link's `_uuid`, `_sourceId` and
     * `_sourceAssigningAuthority`. With no stored target it creates a new Person linked to the
     * Patient. With a stored target it is a no-op when a stored link's `reference` or `_uuid` is
     * that reference (the match a link removal uses); else it appends the link to a copy of the
     * stored document and has the smart merge builder build it.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<WriteFailure|null>}
     */
    async _buildAddLinkAsync ({ item, context }) {
        if (!item.stored) {
            return await this._buildNewPersonAsync({ item, context });
        }
        const reference = this._referenceTo(item.adminChange.linkTarget);
        const document = deepcopy(item.stored);
        const links = document.link || [];
        const namesLinkTarget = (link) =>
            this._namesReference({ referenceObject: link.target, reference });
        if (links.some(namesLinkTarget)) {
            return this._noChange(item);
        }
        document.link = [...links, { target: { reference } }];
        await this._deriveSourceAssigningAuthorityAsync({ document });
        item.incoming = FhirResourceWriteSerializer.serialize({
            obj: document,
            context: { enrich: ALL_WRITE_ENRICHMENTS }
        });
        this._setRequestMethod({ context, method: 'PATCH' });
        return await this.smartMergeBuilder.buildAsync({ item, context });
    }

    /**
     * Builds a new Person as the item's body, as the old admin path does: a generated uuid as its
     * `id` and `_uuid`, a generated `meta.id`, the loaded Patient's `meta.source` and a copy of its
     * `meta.security`, and one link `Patient/<id>` by the id the caller sent. Checks its meta with
     * the validator's meta check (meta.source when required, one owner tag, no empty security
     * system or code), because the admin profiles turn off the step that checks a new resource's
     * meta, and returns a `BUILD` failure carrying the check's OperationOutcome (a 400) when it
     * fails, with nothing built. Otherwise gives it its `_sourceAssigningAuthority` from the owner and
     * source assigning authority handlers, serializes it again with its references enriched, and
     * has the insert builder build it.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<WriteFailure|null>}
     */
    async _buildNewPersonAsync ({ item, context }) {
        const [{ resource: patient }] = item.linked;
        const personId = generateUUID();
        const person = {
            resourceType: 'Person',
            id: personId,
            _uuid: personId,
            meta: {
                id: generateUUID(),
                source: patient.meta?.source,
                security: deepcopy(patient.meta?.security)
            },
            link: [{ target: { reference: this._referenceTo(item.adminChange.linkTarget) } }]
        };
        item.incoming = FhirResourceWriteSerializer.serialize({ obj: person });
        const metaOutcome = this.resourceValidator.validateResourceMetaSync(item.incoming);
        if (metaOutcome) {
            return new WriteFailure({
                stage: WRITE_FAILURE_STAGE.BUILD,
                subject: WriteFailure.subjectOf(item.incoming),
                operationOutcome: metaOutcome
            });
        }
        await this.ownerColumnHandler.preSaveAsync({ resource: item.incoming });
        await this.sourceAssigningAuthorityColumnHandler.preSaveAsync({ resource: item.incoming });
        item.incoming = FhirResourceWriteSerializer.serialize({
            obj: item.incoming,
            context: { enrich: ALL_WRITE_ENRICHMENTS }
        });
        this._setRequestMethod({ context, method: 'POST' });
        return await this.insertBuilder.buildAsync({ item, context });
    }

    /**
     * Removes the links to the change's `linkTarget` from a hydrated copy of the stored document
     * and has the replace builder build it. A link is removed when its `reference` or its `_uuid`
     * is `<Type>/<id>` with the id the caller sent, as the old admin path matches it. A no-op when
     * no stored link matches, found before anything is read back in.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<WriteFailure|null>}
     */
    async _buildRemoveLinkAsync ({ item, context }) {
        return await this._removeLinksAsync({
            item,
            context,
            references: [this._referenceTo(item.adminChange.linkTarget)],
            namesReference: (args) => this._namesReference(args)
        });
    }

    /**
     * Removes the links to every one of the change's `linkTargets` in one build. A link is
     * removed when its `_uuid` is `<Type>/<id>` with one of the ids the caller sent.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<WriteFailure|null>}
     */
    async _buildRemoveLinksAsync ({ item, context }) {
        return await this._removeLinksAsync({
            item,
            context,
            references: item.adminChange.linkTargets.map((linkTarget) => this._referenceTo(linkTarget)),
            namesReference: ({ referenceObject, reference }) => referenceObject?._uuid === reference
        });
    }

    /**
     * Removes the links that name one of the references from a hydrated copy of the stored
     * document and has the replace builder build it. A no-op when no stored link matches, found
     * before anything is read back in.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @param {string[]} references
     * @param {function({referenceObject: Object|undefined, reference: string}): boolean} namesReference
     *   whether a link's target names the reference
     * @returns {Promise<WriteFailure|null>}
     */
    async _removeLinksAsync ({ item, context, references, namesReference }) {
        const pointsToLinkTarget = (link) =>
            references.some((reference) => namesReference({ referenceObject: link.target, reference }));
        if (!(item.stored.link || []).some(pointsToLinkTarget)) {
            return this._noChange(item);
        }
        const document = await this._hydratedStoredAsync({ item, context });
        document.link = document.link.filter((link) => !pointsToLinkTarget(link));
        await this._deriveSourceAssigningAuthorityAsync({ document });
        item.incoming = FhirResourceWriteSerializer.serialize({
            obj: document,
            context: { enrich: ALL_WRITE_ENRICHMENTS }
        });
        this._setRequestMethod({ context, method: 'PATCH' });
        return await this.replaceBuilder.buildAsync({ item, context });
    }

    /**
     * Sets the `reference` of the patient field of a hydrated copy of the stored document to
     * `Patient/<id as sent>`, as today, and has the replace builder build it. The field's `_uuid`,
     * `_sourceId` and `_sourceAssigningAuthority` are left as stored, so preSave recomputes them
     * from the new reference and the stored authority. A no-op when the field's `reference` already
     * is that text, and when the resource has no single patient reference that can be rewritten;
     * both checks run on the stored document, before anything is read back in, copied into the
     * body or built. The new Patient is not looked up (`linkTargetLookup` is `never`).
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<WriteFailure|null>}
     */
    async _buildRewritePatientReferenceAsync ({ item, context }) {
        const reference = this._referenceTo(item.adminChange.linkTarget);
        const storedPatientReference = this._rewritablePatientReference(item.stored);
        if (!storedPatientReference || storedPatientReference.reference === reference) {
            return this._noChange(item);
        }
        const document = await this._hydratedStoredAsync({ item, context });
        this._rewritablePatientReference(document).reference = reference;
        await this._deriveSourceAssigningAuthorityAsync({ document });
        item.incoming = FhirResourceWriteSerializer.serialize({
            obj: document,
            context: { enrich: ALL_WRITE_ENRICHMENTS }
        });
        this._setRequestMethod({ context, method: 'PATCH' });
        return await this.replaceBuilder.buildAsync({ item, context });
    }

    /**
     * Gives a copy of a stored document the `_sourceAssigningAuthority` it lacks (a document stored
     * before the column existed) from its `meta.security` tags, with the owner and source assigning
     * authority handlers, so its references can be enriched. A document that has the value is left as it is.
     * @param {Object} document
     * @returns {Promise<void>}
     */
    async _deriveSourceAssigningAuthorityAsync ({ document }) {
        if (document._sourceAssigningAuthority) {
            return;
        }
        await this.ownerColumnHandler.preSaveAsync({ resource: document });
        await this.sourceAssigningAuthorityColumnHandler.preSaveAsync({ resource: document });
    }

    /**
     * Returns a copy of the stored document with its GridFS attachments and its base64 data kept
     * in cloud storage read back in, as the PATCH builder does. `item.stored` is not modified.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<Object>}
     */
    async _hydratedStoredAsync ({ item, context }) {
        const hydrated = await this.databaseAttachmentManager.transformAttachments(
            deepcopy(item.stored), RETRIEVE
        );
        return await this.base64DataManager.transformAsync(
            hydrated, BLOB_OP.RETRIEVE, context.requestInfo
        );
    }

    /**
     * Returns the document's patient reference object, or null when it has none that can be
     * rewritten: a resource type the admin write never rewrites, a type whose patient field is not
     * a reference (such as Patient, whose field is its own `id`) or not mapped, or a field that is
     * missing or that passes through a list.
     * @param {Object} document
     * @returns {Object|null}
     */
    _rewritablePatientReference (document) {
        const resourceType = document.resourceType;
        if (NON_REWRITABLE_RESOURCE_TYPES.has(resourceType)) {
            return null;
        }
        const patientProperty = this.patientFilterManager.getPatientPropertyForResource({
            resourceType
        });
        if (typeof patientProperty !== 'string' || !patientProperty.endsWith(REFERENCE_SUFFIX)) {
            return null;
        }
        const path = patientProperty.slice(0, -REFERENCE_SUFFIX.length).split('.');
        let value = document;
        for (const field of path) {
            value = value[`${field}`];
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
                return null;
            }
        }
        return value;
    }

    /**
     * Whether the reference object names the reference, as the old admin link removal matches a
     * link: its `reference` or its `_uuid` is the reference.
     * @param {Object|undefined} referenceObject
     * @param {string} reference
     * @returns {boolean}
     */
    _namesReference ({ referenceObject, reference }) {
        if (!referenceObject) {
            return false;
        }
        return referenceObject.reference === reference || referenceObject._uuid === reference;
    }

    /**
     * Returns the `<resourceType>/<id>` reference to the resource.
     * @param {{resourceType: string, id: string}} target `id` is the id the caller sent
     * @returns {string}
     */
    _referenceTo ({ resourceType, id }) {
        return `${resourceType}/${id}`;
    }

    /**
     * Sets the method of the request info the write is flushed with, which the history entry
     * records as its `request.method`. The request info is the admin write runner's own copy.
     * @param {WriteContext} context
     * @param {'POST'|'PATCH'} method
     * @returns {void}
     */
    _setRequestMethod ({ context, method }) {
        context.requestInfo.method = method;
    }

    /**
     * Marks the change as a no-op: no document to write, as an update. Returns null.
     * @param {WriteItem} item
     * @returns {null}
     */
    _noChange (item) {
        item.candidate = null;
        item.writeMode = 'update';
        return null;
    }

    /**
     * Returns a `BUILD` failure for the item carrying a `BadRequestError` with the message.
     * @param {WriteItem} item
     * @param {string} message
     * @returns {WriteFailure}
     */
    _badRequestFailure ({ item, message }) {
        return new WriteFailure({
            stage: WRITE_FAILURE_STAGE.BUILD,
            subject: WriteFailure.subjectOf(item.incoming),
            error: new BadRequestError(new Error(message))
        });
    }
}

module.exports = {
    AdminBuilder
};
