const httpContext = require('express-http-context');
const { logDebug } = require('../common/logging');
const { generateUUID } = require('../../utils/uid.util');
const moment = require('moment-timezone');
const { NotValidatedError, BadRequestError, PayloadTooLargeError } = require('../../utils/httpErrors');
const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { AuditLogger } = require('../../utils/auditLogger');
const { PostRequestProcessor } = require('../../utils/postRequestProcessor');
const { FhirLoggingManager } = require('../common/fhirLoggingManager');
const { ScopesValidator } = require('../security/scopesValidator');
const { ResourceValidator } = require('../common/resourceValidator');
const { FastDatabaseBulkInserter } = require('../../dataLayer/fastDatabaseBulkInserter');
const { getCircularReplacer } = require('../../utils/getCircularReplacer');
const { ParsedArgs } = require('../query/parsedArgs');
const { DatabaseAttachmentManager } = require('../../dataLayer/databaseAttachmentManager');
const { Base64DataManager } = require('../../dataLayer/base64DataManager');
const { AttachmentScanManager } = require('../../attachmentScan/attachmentScanManager');
const { ACCESS_LOGS_ENTRY_DATA, BLOB_OP } = require('../../constants');
const { buildContextDataForHybridStorage } = require('../../utils/contextDataBuilder');
const { IdentifierEnrichmentProvider } = require('../../enrich/providers/identifierEnrichmentProvider');
const { FhirResourceSerializer } = require('../../fhir/fhirResourceSerializer');
const { removeUnderscoreFieldsRecursive } = require('../../utils/removeUnderscoreFields');
const { FhirResourceWriteSerializer } = require('../../fhir/fhirResourceWriteSerializer');
const deepcopy = require('deepcopy');
const { validateResource } = require('../../utils/validator.util');
const { recordValidationFailure, VALIDATION_STAGE, PATH } = require('../../utils/metrics');
const { WritePipelineSwitch } = require('../writePipeline/writePipelineSwitch');
const { WritePipeline } = require('../writePipeline/writePipeline');
const { CreateResponder } = require('../writePipeline/operations/create/responder');
const { CREATE_WRITE_PROFILE } = require('../writePipeline/operations/create/profile');
const { GroupMemberMerger } = require('../common/groupMemberMerger');

class CreateOperation {
    /**
     * constructor
     * @param {AuditLogger} auditLogger
     * @param {PostRequestProcessor} postRequestProcessor
     * @param {FhirLoggingManager} fhirLoggingManager
     * @param {ScopesValidator} scopesValidator
     * @param {ResourceValidator} resourceValidator
     * @param {FastDatabaseBulkInserter} fastDatabaseBulkInserter
     * @param {DatabaseAttachmentManager} databaseAttachmentManager
     * @param {Base64DataManager} base64DataManager
     * @param {AttachmentScanManager} attachmentScanManager
     * @param {IdentifierEnrichmentProvider} identifierEnrichmentProvider
     * @param {WritePipelineSwitch} writePipelineSwitch
     * @param {WritePipeline} writePipeline
     * @param {CreateResponder} createResponder
     * @param {GroupMemberMerger} groupMemberMerger
     */
    constructor (
        {
            auditLogger,
            postRequestProcessor,
            fhirLoggingManager,
            scopesValidator,
            resourceValidator,
            fastDatabaseBulkInserter,
            databaseAttachmentManager,
            base64DataManager,
            attachmentScanManager,
            identifierEnrichmentProvider,
            writePipelineSwitch,
            writePipeline,
            createResponder,
            groupMemberMerger
        }
    ) {
        /**
         * @type {AuditLogger}
         */
        this.auditLogger = auditLogger;
        assertTypeEquals(auditLogger, AuditLogger);
        /**
         * @type {PostRequestProcessor}
         */
        this.postRequestProcessor = postRequestProcessor;
        assertTypeEquals(postRequestProcessor, PostRequestProcessor);
        /**
         * @type {FhirLoggingManager}
         */
        this.fhirLoggingManager = fhirLoggingManager;
        assertTypeEquals(fhirLoggingManager, FhirLoggingManager);
        /**
         * @type {ScopesValidator}
         */
        this.scopesValidator = scopesValidator;
        assertTypeEquals(scopesValidator, ScopesValidator);

        /**
         * @type {ResourceValidator}
         */
        this.resourceValidator = resourceValidator;
        assertTypeEquals(resourceValidator, ResourceValidator);

        /**
         * @type {FastDatabaseBulkInserter}
         */
        this.databaseBulkInserter = fastDatabaseBulkInserter;
        assertTypeEquals(fastDatabaseBulkInserter, FastDatabaseBulkInserter);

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
         * @type {AttachmentScanManager}
         */
        this.attachmentScanManager = attachmentScanManager;
        assertTypeEquals(attachmentScanManager, AttachmentScanManager);

        /**
         * @type {IdentifierEnrichmentProvider}
         */
        this.identifierEnrichmentProvider = identifierEnrichmentProvider;
        assertTypeEquals(identifierEnrichmentProvider, IdentifierEnrichmentProvider);

        /**
         * @type {WritePipelineSwitch}
         */
        this.writePipelineSwitch = writePipelineSwitch;
        assertTypeEquals(writePipelineSwitch, WritePipelineSwitch);

        /**
         * @type {WritePipeline}
         */
        this.writePipeline = writePipeline;
        assertTypeEquals(writePipeline, WritePipeline);

        /**
         * @type {CreateResponder}
         */
        this.createResponder = createResponder;
        assertTypeEquals(createResponder, CreateResponder);

        /**
         * @type {GroupMemberMerger}
         */
        this.groupMemberMerger = groupMemberMerger;
        assertTypeEquals(groupMemberMerger, GroupMemberMerger);
    }

    // noinspection ExceptionCaughtLocallyJS
    /**
     * does a FHIR Create (POST)
     * When the write pipeline switch is on for `create`, the request goes to
     * `WritePipeline.runAsync` with the create profile and responder.
     * @param {FhirRequestInfo} requestInfo
     * @param {ParsedArgs} parsedArgs
     * @param {string} path
     * @param {string} resourceType
     * @returns {Resource}
     */

    async createAsync ({ requestInfo, parsedArgs, path, resourceType }) {
        assertIsValid(requestInfo !== undefined);
        assertIsValid(resourceType !== undefined);
        assertTypeEquals(parsedArgs, ParsedArgs);
        if (this.writePipelineSwitch?.useNewPathFor('create')) {
            return await this.writePipeline.runAsync({
                profile: CREATE_WRITE_PROFILE,
                responder: this.createResponder,
                requestInfo,
                parsedArgs,
                resourceType
            });
        }
        const currentOperationName = 'create';
        /**
         * @type {number}
         */
        const startTime = Date.now();
        const {
            /** @type {string|null} */
            user,
            /* @type {Object|Object[]|null} */
            body,
            /** @type {string} */ requestId
        } = requestInfo;

        await this.scopesValidator.verifyHasValidScopesAsync(
            {
                requestInfo,
                parsedArgs,
                resourceType,
                startTime,
                action: currentOperationName,
                accessRequested: 'c'
            }
        );

        const resource_incoming = body;

        if (resource_incoming && Array.isArray(resource_incoming)) {
            throw new BadRequestError(
                new Error(
                    'Only single resource can be sent to create.'
                )
            );
        }

        const { base_version } = parsedArgs;

        // Per https://www.hl7.org/fhir/http.html#create, we should ignore the id passed in and generate a new one
        resource_incoming.id = generateUUID();

        // Internal fields (_uuid, _sourceAssigningAuthority, _file_id, etc.) are never
        // legitimate client input on create -- they're always (re)computed server-side
        // (pre-save handlers, DatabaseAttachmentManager after a real GridFS upload). Strip
        // them from the raw payload before constructing the Resource so a client-supplied
        // value (e.g. an arbitrary `_file_id` claiming another resource's GridFS content)
        // can never reach validation or attachment handling.
        removeUnderscoreFieldsRecursive(resource_incoming);

        /**
         * @type {object}
         */
        let resource = resource_incoming;

        let validationOperationOutcome = this.resourceValidator.validateResourceMetaSync(
            resource_incoming
        );
        if (!validationOperationOutcome) {
            validationOperationOutcome = await this.resourceValidator.validateResourceAsync({
                accessRequested: 'c',
                base_version,
                requestInfo,
                resourceType,
                resourceToValidate: body,
                path,
                resourceObj: resource
            });
        }
        if (!validationOperationOutcome) {
            resource = FhirResourceWriteSerializer.serialize({ obj: resource_incoming });
            validationOperationOutcome = validateResource({
                resourceBody: resource,
                resourceName: resourceType,
                path
            });
            if (validationOperationOutcome) {
                recordValidationFailure(validationOperationOutcome, resourceType, VALIDATION_STAGE.SCHEMA, PATH.SAVE);
            }
        }
        // Oversized AuditEvents are rejected with 413 (payload too large) once
        // schema validation passes, rather than a generic 400 validation error.
        const sizeOperationOutcome = validationOperationOutcome
            ? null
            : this.resourceValidator.validateResourceSizeSync({ resource: resource_incoming, resourceType });
        if (validationOperationOutcome || sizeOperationOutcome) {
            httpContext.set(ACCESS_LOGS_ENTRY_DATA, {
                operationResult: [{
                    id: resource.id,
                    uuid: resource.id,
                    sourceAssigningAuthority: resource._sourceAssigningAuthority,
                    resourceType: resource.resourceType,
                    operationOutcome: validationOperationOutcome || sizeOperationOutcome,
                    created: false,
                    updated: false
                }]
            });
            // noinspection JSValidateTypes
            /**
             * @type {Error}
             */
            const validationError = sizeOperationOutcome
                ? new PayloadTooLargeError(new Error('Payload size too large.'))
                : new NotValidatedError(validationOperationOutcome);
            await this.fhirLoggingManager.logOperationFailureAsync({
                requestInfo,
                args: parsedArgs.getRawArgs(),
                resourceType,
                startTime,
                action: currentOperationName,
                error: validationError
            });
            throw validationError;
        }

        try {
            resource.meta.versionId = '1';
            // noinspection JSValidateTypes,SpellCheckingInspection
            resource.meta.lastUpdated = new Date(moment.utc().format('YYYY-MM-DDTHH:mm:ss.SSSZ'));
            await this.scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes({
                requestInfo, resource, base_version, accessRequested: 'c'
            });
            // creating with an access tag counts as adding it - the caller must be
            // authorized for every access tag on the new resource, not just one of them
            this.scopesValidator.isAccessTagChangeAllowedByAccessScopes({
                requestInfo, currentResource: null, updatedResource: resource, accessRequested: 'c'
            });
            // Only now that the caller is known to be allowed to create this resource may its
            // attachment bytes be scanned and then written to GridFS or cloud storage.
            await this.attachmentScanManager.scanAsync({ resource, requestInfo });
            resource = await this.databaseAttachmentManager.transformAttachments(resource);
            resource = await this.base64DataManager.transformAsync(resource, BLOB_OP.INSERT, requestInfo);
            /**
             * @type {Resource}
             */
            let doc = resource;
            Object.assign(doc, { id: resource_incoming.id });
            // A Group that lists a member more than once is stored with one entry for it
            doc = this.groupMemberMerger.mergeMembers({ resource: doc, requestInfo });

            // Create a clone of the object without the _id parameter before assigning a value to
            // the _id parameter in the original document
            // noinspection JSValidateTypes
            logDebug('Inserting', { user, args: { doc } });

            // Insert our resource record
            const contextData = buildContextDataForHybridStorage(resourceType, doc, requestInfo);

            await this.databaseBulkInserter.insertOneAsync({
                requestInfo,
                resourceType,
                doc,
                contextData
            });
            /**
             * @type {MergeResultEntry[]}
             */
            const mergeResults = await this.databaseBulkInserter.executeAsync(
                {
                    requestInfo,
                    base_version
                }
            );

            if (!mergeResults || mergeResults.length === 0 || (!mergeResults[0].created && !mergeResults[0].updated)) {
                throw new BadRequestError(
                    new Error(mergeResults.length > 0
                        ? JSON.stringify(mergeResults[0].issue, getCircularReplacer())
                        : 'No merge result'
                    )
                );
            }

            if (resourceType !== 'AuditEvent') {
                const resourceUuid = doc._uuid;
                this.postRequestProcessor.add({
                    requestId,
                    fnTask: async () => {
                        await this.auditLogger.logAuditEntryAsync(
                            {
                                requestInfo,
                                base_version,
                                resourceType,
                                operation: currentOperationName,
                                args: parsedArgs.getRawArgs(),
                                ids: [resourceUuid]
                            }
                        );
                    }
                });
            }

            // log operation
            await this.fhirLoggingManager.logOperationSuccessAsync({
                requestInfo,
                args: parsedArgs.getRawArgs(),
                resourceType,
                startTime,
                action: currentOperationName
            });
            httpContext.set(ACCESS_LOGS_ENTRY_DATA, {
                operationResult: mergeResults
            });

            // Inline any externalized base64 payload so the response body matches the
            // client's request shape
            doc = deepcopy(doc);
            doc = await this.base64DataManager.transformAsync(doc, BLOB_OP.RETRIEVE, requestInfo);

            // enrich resource
            this.identifierEnrichmentProvider.enrichIdentifierList(doc);
            doc = FhirResourceSerializer.serialize(doc);

            return doc;
        } catch (/** @type {Error} */ e) {
            await this.fhirLoggingManager.logOperationFailureAsync({
                requestInfo,
                args: parsedArgs.getRawArgs(),
                resourceType,
                startTime,
                action: currentOperationName,
                error: e
            });
            throw e;
        }
    }
}

module.exports = {
    CreateOperation
};
