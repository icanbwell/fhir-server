const { assertTypeEquals } = require('../../../../utils/assertType');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { DatabaseAttachmentManager } = require('../../../../dataLayer/databaseAttachmentManager');
const {
    IdentifierEnrichmentProvider
} = require('../../../../enrich/providers/identifierEnrichmentProvider');
const {
    GroupExtendedTagEnrichmentProvider
} = require('../../../../enrich/providers/groupExtendedTagEnrichmentProvider');
const { WriteItem, WRITE_ITEM_STATUS } = require('../../writeItem');
const { WriteContext } = require('../../writeContext');
const { WRITE_FAILURE_STAGE } = require('../../writeFailure');
const { UrlIdentityResolver } = require('../../steps/identify/urlIdentityResolver');
const { WriteResponder } = require('../../writeResponder');
const { PatientDataViewControlExclusion } = require('../../../../utils/patientDataViewControlExclusion');
const { readSingleResourceBody } = require('../singleResource/singleResourceBody');
const {
    throwIfItemFailed,
    firstExecutedResult,
    notWrittenError
} = require('../singleResource/singleResourceResult');
const {
    unchangedEntry,
    buildResponseDocumentAsync
} = require('../singleResource/singleResourceDocument');

/**
 * The failure stages for which update stores the rejected resource in the access log before it
 * throws, when the failure has an OperationOutcome: the read-time type check, the authority-tag
 * check of the identity, the incoming checks, the size check, the validation against the stored
 * document and the result validation.
 */
const ACCESS_LOGGED_STAGES = Object.freeze([
    WRITE_FAILURE_STAGE.STRUCTURE,
    WRITE_FAILURE_STAGE.IDENTITY,
    WRITE_FAILURE_STAGE.INCOMING_SCHEMA,
    WRITE_FAILURE_STAGE.INCOMING_META,
    WRITE_FAILURE_STAGE.SIZE,
    WRITE_FAILURE_STAGE.STORED_VALIDATION,
    WRITE_FAILURE_STAGE.RESULT_VALIDATION
]);

/**
 * Holds everything that depends on FHIR update's (PUT) request and response format. It reads the
 * body into one item under the URL id, turns a failure into the error update throws, checks the
 * flush result, and answers with the written resource, or with the stored one when nothing
 * changed. Update records no operation metrics.
 */
class UpdateResponder extends WriteResponder {
    /**
     * @param {Base64DataManager} base64DataManager
     * @param {DatabaseAttachmentManager} databaseAttachmentManager
     * @param {IdentifierEnrichmentProvider} identifierEnrichmentProvider
     * @param {GroupExtendedTagEnrichmentProvider} groupExtendedTagEnrichmentProvider
     * @param {PatientDataViewControlExclusion} patientDataViewControlExclusion
     */
    constructor ({
        base64DataManager,
        databaseAttachmentManager,
        identifierEnrichmentProvider,
        groupExtendedTagEnrichmentProvider,
        patientDataViewControlExclusion
    }) {
        super();
        /**
         * @type {Base64DataManager}
         */
        this.base64DataManager = base64DataManager;
        assertTypeEquals(base64DataManager, Base64DataManager);
        /**
         * @type {DatabaseAttachmentManager}
         */
        this.databaseAttachmentManager = databaseAttachmentManager;
        assertTypeEquals(databaseAttachmentManager, DatabaseAttachmentManager);
        /**
         * @type {IdentifierEnrichmentProvider}
         */
        this.identifierEnrichmentProvider = identifierEnrichmentProvider;
        assertTypeEquals(identifierEnrichmentProvider, IdentifierEnrichmentProvider);
        /**
         * @type {GroupExtendedTagEnrichmentProvider}
         */
        this.groupExtendedTagEnrichmentProvider = groupExtendedTagEnrichmentProvider;
        assertTypeEquals(groupExtendedTagEnrichmentProvider, GroupExtendedTagEnrichmentProvider);
        /**
         * @type {PatientDataViewControlExclusion}
         */
        this.patientDataViewControlExclusion = patientDataViewControlExclusion;
        assertTypeEquals(patientDataViewControlExclusion, PatientDataViewControlExclusion);
    }

    /**
     * Reads the body into an `update` write context and one `WriteItem` with
     * `readSingleResourceBody`. The body's id becomes the URL id (without a `|authority` suffix),
     * whatever id the body had, before the identity step reads it.
     * @param {import('../../../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {import('../../../query/parsedArgs').ParsedArgs} parsedArgs
     * @param {string} resourceType
     * @returns {Promise<{context: WriteContext, items: WriteItem[], requestErrors: Object[], wasIncomingAList: boolean}>}
     */
    async readAsync ({ requestInfo, parsedArgs, resourceType }) {
        const { item } = readSingleResourceBody({
            body: requestInfo.body,
            id: UrlIdentityResolver.parseUrlId(parsedArgs).id,
            resourceType,
            path: requestInfo.path,
            operationName: 'update'
        });
        const context = new WriteContext({
            requestInfo,
            base_version: parsedArgs.base_version,
            parsedArgs,
            smartMerge: false
        });
        return { context, items: [item], requestErrors: [], wasIncomingAList: false };
    }

    /**
     * Returns no results when the item did not fail. Otherwise throws the error update throws for
     * the failure, after storing the rejected resource in the access log for a type, identity,
     * incoming, size, stored-validation or result-validation failure that has an OperationOutcome.
     * @param {WriteItem[]} items
     * @param {Object[]} requestErrors
     * @returns {Object[]}
     */
    failureResults ({ items, requestErrors }) {
        throwIfItemFailed({
            items,
            accessLoggedStages: ACCESS_LOGGED_STAGES
        });
        return [];
    }

    /**
     * Returns the stored document's entry, neither created nor updated, when the item was
     * unchanged, so nothing was flushed for it. Otherwise returns the flush results when the first
     * one was created or updated, and throws a `BadRequestError` with `No merge result` when the
     * flush returned none. When the first result was neither created nor updated and has no issue,
     * an update (a lost write whose replay found the latest stored document equal to the candidate)
     * returns the candidate's entry, neither created nor updated, and a create throws a
     * `BadRequestError`. Any other first result that was neither created nor updated throws a
     * `BadRequestError` with its issue as JSON.
     * @param {WriteItem[]} items
     * @param {Object[]} requestErrors
     * @param {Object[]} executedResults
     * @returns {Object[]}
     */
    results ({ items, requestErrors, executedResults }) {
        const [item] = items;
        if (item?.status === WRITE_ITEM_STATUS.UNCHANGED) {
            return [unchangedEntry(item.stored)];
        }
        const firstResult = firstExecutedResult(executedResults);
        if (!firstResult.created && !firstResult.updated) {
            if (item?.writeMode === 'update' && !firstResult.issue) {
                return [unchangedEntry(item.candidate)];
            }
            throw notWrittenError(firstResult);
        }
        return executedResults;
    }

    /**
     * Returns what `fhirResponseWriter.update` sends: the URL id as requested, whether the resource
     * was created, its version and the resource. The resource is a copy of the document the flush
     * saved when the bulk inserter replayed a write that lost a race (so the version and body are
     * the stored ones), otherwise of the candidate (the written document, or the one a replay found
     * already stored), or of the stored document when the item was unchanged, with its GridFS attachments and externalized
     * base64 data put back inline, its identifiers and extended-Group tag enriched, serialized as a
     * FHIR resource.
     * @param {WriteContext} context
     * @param {WriteItem[]} items
     * @param {Object[]} results
     * @returns {Promise<{id: string, created: boolean, resource_version: string|undefined, resource: Object}>}
     */
    async toResponse ({ context, items, results }) {
        const [item] = items;
        const unchanged = item.status === WRITE_ITEM_STATUS.UNCHANGED;
        const { document, resource } = await buildResponseDocumentAsync({
            item,
            savedResource: results[0].savedResource,
            requestInfo: context.requestInfo,
            databaseAttachmentManager: this.databaseAttachmentManager,
            base64DataManager: this.base64DataManager,
            identifierEnrichmentProvider: this.identifierEnrichmentProvider,
            groupExtendedTagEnrichmentProvider: this.groupExtendedTagEnrichmentProvider,
            patientDataViewControlExclusion: this.patientDataViewControlExclusion,
            base_version: context.base_version
        });
        return {
            id: context.parsedArgs.id,
            created: unchanged ? false : results[0].created,
            resource_version: document.meta?.versionId,
            resource
        };
    }

    /**
     * Records nothing: update has no operation metrics.
     * @returns {void}
     */
    recordMetrics () {
    }
}

module.exports = {
    UpdateResponder
};
