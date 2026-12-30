const { copyDocument } = require('../../../../utils/copyDocument');
const { applyPatch, deepClone, JsonPatchError } = require('fast-json-patch');
const { assertTypeEquals } = require('../../../../utils/assertType');
const {
    SensitivityLabelOptions,
    applyReplacedLabels
} = require('../../../../fhir/rootStep/sensitivityLabels');
const { applyRootStep } = require('../../../../fhir/rootStep/rootStep');
const { withStoredAuthority } = require('../../../../fhir/rootStep/internalColumns');
const { ResourceMerger } = require('../../../common/resourceMerger');
const { GroupMemberMerger } = require('../../../common/groupMemberMerger');
const { unchangedStoredEntries } = require('../../../common/groupMemberDedupe');
const { GroupMemberPatchStrategy } = require('../../../patch/strategies/groupMemberPatchStrategy');
const { DatabaseAttachmentManager } = require('../../../../dataLayer/databaseAttachmentManager');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { FhirResourceWriteNormalizeSerializer } = require('../../../../fhir/fhirResourceWriteNormalizeSerializer');
const { FhirResourceWriteSerializer } = require('../../../../fhir/fhirResourceWriteSerializer');
const { WRITE_ENRICHMENT, ROOT_STEP_ENRICHMENTS } = require('../../../../fhir/writeEnrichments');
const { BadRequestError } = require('../../../../utils/httpErrors');
const { ConfigManager } = require('../../../../utils/configManager');
const { removeUnderscoreFieldsRecursive } = require('../../../../utils/removeUnderscoreFields');
const { validateResource } = require('../../../../utils/validator.util');
const { recordValidationFailure, VALIDATION_STAGE, PATH } = require('../../../../utils/metrics');
const { GRIDFS: { RETRIEVE }, BLOB_OP } = require('../../../../constants');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../../writeFailure');
const { WriteItem } = require('../../writeItem');
const { WriteContext } = require('../../writeContext');

/**
 * The builder for the `buildDocument` step of a PATCH, per item: prepares the writes to a Group's
 * members kept outside the document, then applies the rest of the JSON Patch to a hydrated copy of
 * the stored document, reverts the fields a write may not change, runs the root step, keeps one entry
 * per member of an embedded Group, checks the patched document against the FHIR schema before it
 * is normalized and bumps the version when anything changed. When the sensitivity labels are
 * replaced on save, the hydrated copy is compared with the labels a save gives it, so a patch that
 * changes only labels is no change. It writes nothing and never modifies `item.stored`.
 */
class PatchBuilder {
    /**
     * Keeps the collaborators the PATCH build uses and checks that each has the expected type.
     * @param {ResourceMerger} resourceMerger
     * @param {GroupMemberMerger} groupMemberMerger
     * @param {GroupMemberPatchStrategy} groupMemberPatchStrategy
     * @param {DatabaseAttachmentManager} databaseAttachmentManager
     * @param {Base64DataManager} base64DataManager
     * @param {ConfigManager} configManager
     */
    constructor ({
        resourceMerger,
        groupMemberMerger,
        groupMemberPatchStrategy,
        databaseAttachmentManager,
        base64DataManager,
        configManager
    }) {
        /**
         * @type {ResourceMerger}
         */
        this.resourceMerger = resourceMerger;
        assertTypeEquals(resourceMerger, ResourceMerger);
        /**
         * @type {GroupMemberMerger}
         */
        this.groupMemberMerger = groupMemberMerger;
        assertTypeEquals(groupMemberMerger, GroupMemberMerger);
        /**
         * @type {GroupMemberPatchStrategy}
         */
        this.groupMemberPatchStrategy = groupMemberPatchStrategy;
        assertTypeEquals(groupMemberPatchStrategy, GroupMemberPatchStrategy);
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
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
    }

    /**
     * Builds the patched document and sets `memberWrites`, `appliedPatch`, `candidate` (null when
     * nothing changes) and `writeMode` 'update'. Throws the errors the old PATCH path throws, which
     * the step turns into a `BUILD` failure. Returns the schema failure of the patched document,
     * before anything else is set, or null.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<WriteFailure|null>}
     */
    async buildAsync ({ item, context }) {
        const { requestInfo } = context;
        const effectivePatch = await this.prepareMemberWritesAsync({ item, context });
        const hydrated = await this.hydrateStoredAsync({
            stored: item.stored,
            effectivePatch,
            requestInfo
        });
        item.scanBaseline = hydrated;
        const patched = await this.applyPatchAsync({ hydrated, effectivePatch, requestInfo });
        const schemaFailure = await this.schemaFailureAsync({
            stored: item.stored,
            resource: patched,
            requestInfo
        });
        if (schemaFailure) {
            return schemaFailure;
        }
        const resource = this.enrichAndMergeMembers({ hydrated, resource: patched, requestInfo });
        applyReplacedLabels({
            resource: hydrated,
            options: SensitivityLabelOptions.fromRequestInfo(requestInfo),
            resourceTypesForUnclassifiedTagging: this.configManager.resourceTypesForUnclassifiedTagging
        });
        item.appliedPatch = await this.appliedPatchAsync({ hydrated, resource });
        item.candidate = null;
        if (item.appliedPatch.length > 0 || this.hasMemberWritesToMake(item.memberWrites)) {
            this.resourceMerger.fastUpdateMeta({
                patched_resource_incoming: resource,
                currentResource: hydrated,
                original_source: hydrated.meta?.source,
                incrementVersion: true
            });
            item.candidate = resource;
        }
        item.writeMode = 'update';
        return null;
    }

    /**
     * Sets `memberWrites` and returns the operations to apply to the document. For a Group whose
     * members are kept outside the document ('extended' or 'externalStorage'), the member
     * operations are prepared as member writes and only the other operations are returned. For an
     * embedded Group, `memberWrites` is null and every operation is returned, with its
     * remove-by-entity operations rewritten into index removes (see
     * GroupMemberPatchStrategy.resolveEmbeddedRemoveByEntityOps). For any other resource,
     * `memberWrites` is null and every operation is returned as it is. The member type is only
     * worked out when the patch has member operations. A Group stored without
     * `_sourceAssigningAuthority` takes the one its own tags give.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<Object[]>}
     */
    async prepareMemberWritesAsync ({ item, context }) {
        const { requestInfo, base_version } = context;
        const resourceType = item.stored.resourceType;
        item.memberWrites = null;
        const memberOpsResult = this.groupMemberPatchStrategy.detectMemberOperations({
            patchContent: item.patch,
            resourceType
        });
        if (!memberOpsResult) {
            return item.patch;
        }
        const { memberOps, nonMemberOps } = memberOpsResult;
        const foundResource = withStoredAuthority({
            stored: item.stored,
            configManager: this.configManager
        });
        const groupMemberType = this.groupMemberPatchStrategy.determineGroupMemberType({
            requestInfo,
            foundResource
        });
        if (groupMemberType === 'extended') {
            const { pendingMemberWrites, hasPendingMemberWrites, sourceAssigningAuthority } =
                await this.groupMemberPatchStrategy.prepareExtendedMemberWrites({
                    base_version,
                    memberOperations: memberOps,
                    foundResource
                });
            item.memberWrites = {
                type: 'extended',
                memberOperationCount: memberOps.length,
                pendingMemberWrites,
                hasPendingMemberWrites,
                sourceAssigningAuthority
            };
            return nonMemberOps;
        }
        if (groupMemberType === 'externalStorage') {
            const { eventsToAdd, eventsToRemove } =
                this.groupMemberPatchStrategy.prepareClickHouseMemberWrites({
                    resourceType,
                    memberOperations: memberOps,
                    foundResource
                });
            item.memberWrites = {
                type: 'externalStorage',
                memberOperationCount: memberOps.length,
                events: { eventsToAdd, eventsToRemove }
            };
            return nonMemberOps;
        }
        if (groupMemberType === 'embedded') {
            return this.groupMemberPatchStrategy.resolveEmbeddedRemoveByEntityOps({
                patchContent: item.patch,
                foundResource
            });
        }
        return item.patch;
    }

    /**
     * Returns a copy of the stored document with its GridFS attachments and its base64 data kept
     * in cloud storage read back in. The stored document is not modified.
     * @param {Object} stored
     * @param {Object[]} effectivePatch
     * @param {import('../../../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @returns {Promise<Object>}
     */
    async hydrateStoredAsync ({ stored, effectivePatch, requestInfo }) {
        const hydrated = await this.databaseAttachmentManager.transformAttachments(
            copyDocument(stored), RETRIEVE, effectivePatch
        );
        return await this.base64DataManager.transformAsync(hydrated, BLOB_OP.RETRIEVE, requestInfo);
    }

    /**
     * Returns the error of the first operation that is malformed or cannot be applied to the
     * normalized hydrated document, or null when the whole patch applies. It does what `validate`
     * of `fast-json-patch` does, without the second copy of the document that `validate` makes: the
     * patch is tried on the normalized copy, which nothing else uses. As in the JSON copy of
     * `validate`, `meta.lastUpdated` is a string there. Any other error is thrown.
     * @param {Object} params
     * @param {Object} params.hydrated not changed
     * @param {Object[]} params.effectivePatch not changed
     * @returns {JsonPatchError|null}
     */
    patchErrorOf ({ hydrated, effectivePatch }) {
        const document = FhirResourceWriteNormalizeSerializer.serialize({ obj: copyDocument(hydrated) });
        if (document.meta?.lastUpdated) {
            document.meta.lastUpdated = deepClone(document.meta.lastUpdated);
        }
        try {
            applyPatch(document, deepClone(effectivePatch), true);
            return null;
        } catch (error) {
            if (error instanceof JsonPatchError) {
                return error;
            }
            throw error;
        }
    }

    /**
     * Checks that the patch applies to the hydrated document, throwing a `BadRequestError` with the
     * first error, then applies it to a copy, reverts the fields a write may not change when the
     * document has `meta` and runs the root step on it. Returns the patched document, which still
     * has any field FHIR does not define, so the schema check sees it.
     * @param {Object} hydrated
     * @param {Object[]} effectivePatch
     * @param {import('../../../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @returns {Promise<Object>}
     */
    async applyPatchAsync ({ hydrated, effectivePatch, requestInfo }) {
        const patchError = this.patchErrorOf({ hydrated, effectivePatch });
        if (patchError) {
            throw new BadRequestError(patchError);
        }
        const resource = this.resourceMerger.fastApplyPatch({
            currentResource: copyDocument(hydrated),
            patchContent: copyDocument(effectivePatch)
        });
        const sensitivityLabelOptions = SensitivityLabelOptions.fromRequestInfo(requestInfo);
        if (hydrated.meta) {
            this.resourceMerger.overWriteNonWritableFields({
                currentResource: hydrated,
                resourceToMerge: resource,
                sensitivityLabelOptions
            });
        }
        applyRootStep({
            resource,
            enrich: ROOT_STEP_ENRICHMENTS,
            sensitivityLabelOptions,
            configManager: this.configManager
        });
        return resource;
    }

    /**
     * Gives every reference of the patched document its `_uuid`, `_sourceId` and
     * `_sourceAssigningAuthority` again, so a reference the patch changed has the `_uuid` of its
     * new value, then keeps one entry per member of an embedded Group, where an entry the patch
     * added or changed wins over a stored one. Only the references are enriched and the dates put
     * in the string form here: the rest of the write serialization happens once the document is
     * built.
     * @param {Object} hydrated
     * @param {Object} resource the patched document
     * @param {import('../../../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @returns {Object}
     */
    enrichAndMergeMembers ({ hydrated, resource, requestInfo }) {
        const enriched = FhirResourceWriteSerializer.serialize({
            obj: resource,
            context: { enrich: [WRITE_ENRICHMENT.REFERENCES, WRITE_ENRICHMENT.DATES] }
        });
        return this.groupMemberMerger.mergeMembers({
            resource: enriched,
            requestInfo,
            olderEntries: unchangedStoredEntries(hydrated.member)
        });
    }

    /**
     * Checks a copy of the patched document, with its `_` fields removed and no `meta.lastUpdated`,
     * against the FHIR schema, as the old PATCH path does before it
     * normalizes the document. So a field the patch added that FHIR does not define is rejected
     * rather than dropped by the normalized copy `validateResult` checks, even when it is the
     * patch's only change. Records a schema validation failure and returns a `RESULT_VALIDATION`
     * failure with the stored document's identity and the outcome; null when the copy is valid.
     * @param {Object} stored
     * @param {Object} resource
     * @param {import('../../../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @returns {Promise<WriteFailure|null>}
     */
    async schemaFailureAsync ({ stored, resource, requestInfo }) {
        const resourceToValidate = copyDocument(resource);
        removeUnderscoreFieldsRecursive(resourceToValidate);
        delete resourceToValidate.meta?.lastUpdated;
        const operationOutcome = validateResource({
            resourceBody: resourceToValidate,
            resourceName: stored.resourceType,
            path: requestInfo.path
        });
        if (!operationOutcome) {
            return null;
        }
        recordValidationFailure(
            operationOutcome,
            stored.resourceType,
            VALIDATION_STAGE.SCHEMA,
            PATH.SAVE
        );
        return new WriteFailure({
            stage: WRITE_FAILURE_STAGE.RESULT_VALIDATION,
            subject: WriteFailure.subjectOf(stored),
            operationOutcome
        });
    }

    /**
     * Returns the JSON Patch operations that turn the hydrated stored document into the patched
     * one, both normalize-serialized. Both hold their dates as strings, except the root
     * `meta.lastUpdated`: a `Date` on both, equal but not the same object, so the diff of it is
     * dropped (`ResourceMerger.compareObjects`). Normalizes the hydrated copy in place; the
     * patched document is not modified.
     * @param {Object} hydrated
     * @param {Object} resource
     * @returns {Promise<Object[]>}
     */
    async appliedPatchAsync ({ hydrated, resource }) {
        const mergedObject = copyDocument(resource);
        FhirResourceWriteNormalizeSerializer.serialize({ obj: hydrated });
        FhirResourceWriteNormalizeSerializer.serialize({ obj: mergedObject });
        return this.resourceMerger.compareObjects({ currentObject: hydrated, mergedObject });
    }

    /**
     * Whether the member writes need a new version of the Group although its document did not
     * change: an extended Group with a pending member write, or an external storage Group with at
     * least one member event.
     * @param {Object|null} memberWrites
     * @returns {boolean}
     */
    hasMemberWritesToMake (memberWrites) {
        if (memberWrites?.type === 'extended') {
            return memberWrites.hasPendingMemberWrites;
        }
        if (memberWrites?.type === 'externalStorage') {
            const { eventsToAdd, eventsToRemove } = memberWrites.events;
            return eventsToAdd.length > 0 || eventsToRemove.length > 0;
        }
        return false;
    }
}

module.exports = {
    PatchBuilder
};
