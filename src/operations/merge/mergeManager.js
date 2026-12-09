const async = require('async');
const moment = require('moment-timezone');
const { buildOperationOutcome, buildOperationOutcomeFromIssues } = require('../../utils/operationOutcomeBuilder');
const { AuditLogger } = require('../../utils/auditLogger');
const { BadRequestError } = require('../../utils/httpErrors');
const { BLOB_OP } = require('../../constants');
const { ConfigManager } = require('../../utils/configManager');
const { DatabaseAttachmentManager } = require('../../dataLayer/databaseAttachmentManager');
const { Base64DataManager } = require('../../dataLayer/base64DataManager');
const { AttachmentScanManager } = require('../../attachmentScan/attachmentScanManager');
const { AttachmentScanError } = require('../../attachmentScan/attachmentScanError');
const { FastDatabaseBulkInserter } = require('../../dataLayer/fastDatabaseBulkInserter');
const { DatabaseBulkLoader } = require('../../dataLayer/databaseBulkLoader');
const { DatabaseQueryFactory } = require('../../dataLayer/databaseQueryFactory');
const { FhirRequestInfo } = require('../../utils/fhirRequestInfo');
const { MergeResultEntry } = require('../common/mergeResultEntry');
const { PostRequestProcessor } = require('../../utils/postRequestProcessor');
const { PreSaveManager } = require('../../preSaveHandlers/preSave');
const { PreSaveOptions } = require('../../preSaveHandlers/preSaveOptions');
const { ResourceMerger } = require('../common/resourceMerger');
const { GroupMemberMerger } = require('../common/groupMemberMerger');
const { PatientDataViewControlExclusion } = require('../../utils/patientDataViewControlExclusion');
const { VIEW_CONTROL_WRITE_OPERATION } = require('../../utils/metrics');
const { ResourceValidator } = require('../common/resourceValidator');
const { RethrownError } = require('../../utils/rethrownError');
const { ScopesManager } = require('../security/scopesManager');
const { ScopesValidator } = require('../security/scopesValidator');
const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { logDebug, logError, logWarn, logInfo } = require('../common/logging');
const { groupByLambda } = require('../../utils/list.util');
const { isUuid, generateUUIDv5 } = require('../../utils/uid.util');
const { mergeObject } = require('../../utils/mergeHelper');
const { SecurityTagSystem } = require('../../utils/securityTagSystem');
const { buildContextDataForHybridStorage } = require('../../utils/contextDataBuilder');
const deepcopy = require('deepcopy');
const { FhirResourceWriteSerializer } = require('../../fhir/fhirResourceWriteSerializer');
const { FhirResourceWriteNormalizeSerializer } = require('../../fhir/fhirResourceWriteNormalizeSerializer');
const { COLLECTION } = require('../../constants');
const { getExtendedGroupMemberWriteError } = require('../../utils/mongoGroupExtendedTag');

/**
 * A failed data view control Consent lookup during a merge. Unlike any other error of one entry, it
 * fails the whole request (fail closed) as it does on the write pipeline, instead of becoming an
 * error entry in a 200 response that would carry the raw error message.
 */
class ViewControlLookupFailedError extends RethrownError {}

class MergeManager {
    /**
     * Constructor
     * @param {DatabaseQueryFactory} databaseQueryFactory
     * @param {AuditLogger} auditLogger
     * @param {FastDatabaseBulkInserter} databaseBulkInserter
     * @param {DatabaseBulkLoader} databaseBulkLoader
     * @param {ScopesManager} scopesManager
     * @param {ScopesValidator} scopesValidator
     * @param {ResourceMerger} resourceMerger
     * @param {ResourceValidator} resourceValidator
     * @param {PreSaveManager} preSaveManager
     * @param {ConfigManager} configManager
     * @param {DatabaseAttachmentManager} databaseAttachmentManager
     * @param {Base64DataManager} base64DataManager
     * @param {AttachmentScanManager} attachmentScanManager
     * @param {PostRequestProcessor} postRequestProcessor
     * @param {GroupMemberMerger} groupMemberMerger
     * @param {PatientDataViewControlExclusion} patientDataViewControlExclusion
     */
    constructor (
        {
            databaseQueryFactory,
            auditLogger,
            databaseBulkInserter,
            databaseBulkLoader,
            scopesManager,
            scopesValidator,
            resourceMerger,
            resourceValidator,
            preSaveManager,
            configManager,
            databaseAttachmentManager,
            base64DataManager,
            attachmentScanManager,
            postRequestProcessor,
            groupMemberMerger,
            patientDataViewControlExclusion
        }
    ) {
        /**
         * @type {DatabaseQueryFactory}
         */
        this.databaseQueryFactory = databaseQueryFactory;
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);
        /**
         * @type {AuditLogger}
         */
        this.auditLogger = auditLogger;
        assertTypeEquals(auditLogger, AuditLogger);
        /**
         * @type {FastDatabaseBulkInserter}
         */
        this.databaseBulkInserter = databaseBulkInserter;
        assertTypeEquals(databaseBulkInserter, FastDatabaseBulkInserter);
        /**
         * @type {DatabaseBulkLoader}
         */
        this.databaseBulkLoader = databaseBulkLoader;
        assertTypeEquals(databaseBulkLoader, DatabaseBulkLoader);
        /**
         * @type {ScopesManager}
         */
        this.scopesManager = scopesManager;
        assertTypeEquals(scopesManager, ScopesManager);
        /**
         * @type {ScopesValidator}
         */
        this.scopesValidator = scopesValidator;
        assertTypeEquals(scopesValidator, ScopesValidator);

        /**
         * @type {ResourceMerger}
         */
        this.resourceMerger = resourceMerger;
        assertTypeEquals(resourceMerger, ResourceMerger);

        /**
         * @type {ResourceValidator}
         */
        this.resourceValidator = resourceValidator;
        assertTypeEquals(resourceValidator, ResourceValidator);

        /**
         * @type {PreSaveManager}
         */
        this.preSaveManager = preSaveManager;
        assertTypeEquals(preSaveManager, PreSaveManager);

        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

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
         * @type {PostRequestProcessor}
         */
        this.postRequestProcessor = postRequestProcessor;
        assertTypeEquals(postRequestProcessor, PostRequestProcessor);

        /**
         * @type {GroupMemberMerger}
         */
        this.groupMemberMerger = groupMemberMerger;
        assertTypeEquals(groupMemberMerger, GroupMemberMerger);
        /**
         * @type {PatientDataViewControlExclusion}
         */
        this.patientDataViewControlExclusion = patientDataViewControlExclusion;
        assertTypeEquals(patientDataViewControlExclusion, PatientDataViewControlExclusion);
    }

    /**
     * resource to merge
     * @param {Object} resourceToMerge
     * @param {Object} currentResource
     * @param {string} base_version
     * @param {FhirRequestInfo} requestInfo
     * @param {boolean} smartMerge
     * @returns {Promise<OperationOutcome|null>}
     */
    async mergeExistingAsync ({
        resourceToMerge,
        currentResource,
        base_version,
        requestInfo,
        smartMerge=true
    }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);

        /**
         * @type {string}
         */
        const uuid = resourceToMerge._uuid;
        assertIsValid(uuid, `No uuid found for resource ${resourceToMerge.resourceType}/${resourceToMerge.id}`);

        // found an existing resource
        currentResource = await this.preSaveManager.preSaveAsync({
            resource: currentResource, options: PreSaveOptions.forStoredCopy(requestInfo)
        });
        // Members the Group already stores more than once are merged before the sent Group is
        // merged in: a sent member matched by id is merged into the stored entry in place, so a
        // later stored entry of the same member would otherwise win over it. A merge that changes
        // nothing else then compares equal to this Group and writes nothing. Every entry here is
        // stored, so none counts toward the per-member entry limit.
        currentResource = this.groupMemberMerger.mergeMembers({
            resource: currentResource,
            requestInfo,
            olderEntries: new Set(currentResource.member)
        });

        // Extended Group's member[] doesn't exist on the live document -- a submitted member
        // must go through PATCH instead (design doc §5.1). Checked before any merge/persist
        // work, and unconditional on ENABLE_EXTENDED_GROUP (see getExtendedGroupMemberWriteError's
        // own docstring for why). Returned as this entry's outcome rather than thrown, so the
        // too-costly issue reaches the caller instead of a generic exception.
        const extendedGroupMemberWriteError = getExtendedGroupMemberWriteError({
            currentResource,
            hasMemberField: resourceToMerge.resourceType === 'Group' &&
                Array.isArray(resourceToMerge.member) &&
                resourceToMerge.member.length > 0
        });
        if (extendedGroupMemberWriteError) {
            return buildOperationOutcomeFromIssues(extendedGroupMemberWriteError.issue);
        }

        // Scan before the merge: the merge deactivates the stored files the entry replaces, which a
        // rejected entry must not do. A rejection is this entry's outcome, like a validation error.
        const scanOutcome = await this.scanAttachmentsAsync({
            resourceToMerge, storedResource: currentResource, requestInfo
        });
        if (scanOutcome) {
            return scanOutcome;
        }

        /**
         * @type {Object|null}
         */
        const {
            updatedResource: patched_resource_incoming
        } = await this.resourceMerger.fastMergeResourceAsync({
            requestInfo,
            currentResource,
            resourceToMerge,
            smartMerge,
            databaseAttachmentManager: this.databaseAttachmentManager,
            base64DataManager: this.base64DataManager,
            ignoreDateOnlyChange: true
        });
        if (patched_resource_incoming) {
            /**
             * @type {OperationOutcome|null}
             */
            let validationOperationOutcome = this.resourceValidator.validateResourceMetaSync(
                patched_resource_incoming
            );

            const resourceToValidate = deepcopy(patched_resource_incoming);
            FhirResourceWriteNormalizeSerializer.serialize({obj: resourceToValidate});

            if (!validationOperationOutcome) {
                validationOperationOutcome = await this.resourceValidator.validateResourceAsync({
                    accessRequested: 'u',
                    base_version,
                    requestInfo,
                    resourceType: patched_resource_incoming.resourceType,
                    resourceToValidate,
                    path: requestInfo.path,
                    resourceObj: patched_resource_incoming,
                    currentResource
                });
            }
            if (validationOperationOutcome) {
                return validationOperationOutcome;
            }

            await this.performMergeDbUpdateAsync({
                    requestInfo,
                    resourceToMerge: patched_resource_incoming,
                    previousVersionId: currentResource.meta.versionId,
                    smartMerge,
                    currentMembers: currentResource.member
                }
            );
            return null;
        }
    }

    /**
     * Has the attachment bytes of an entry scanned. A rejection is returned as the entry's
     * OperationOutcome so the other entries of the request go on.
     * @param {Object} params
     * @param {Object} params.resourceToMerge
     * @param {Object} [params.storedResource]
     * @param {FhirRequestInfo} params.requestInfo
     * @returns {Promise<Object|null>} an OperationOutcome when the scan refuses the entry, else null
     */
    async scanAttachmentsAsync ({ resourceToMerge, storedResource, requestInfo }) {
        try {
            await this.attachmentScanManager.scanAsync({ resource: resourceToMerge, storedResource, requestInfo });
            return null;
        } catch (e) {
            if (e instanceof AttachmentScanError) {
                return buildOperationOutcomeFromIssues(e.issue);
            }
            throw e;
        }
    }

    /**
     * merge insert
     * @param {string} base_version
     * @param {FhirRequestInfo} requestInfo
     * @param {Object} resourceToMerge
     * @returns {Promise<OperationOutcome|null>}
     */
    async mergeInsertAsync ({
        base_version,
        requestInfo,
        resourceToMerge
    }) {
        // not found so insert
        logDebug(
            'Merging new resource',
            {
                args: { uuid: resourceToMerge._uuid, resource: resourceToMerge }
            }
        );

        if (resourceToMerge.meta) {
            resourceToMerge.meta.versionId = '1';
            resourceToMerge.meta.lastUpdated = new Date(moment.utc().format('YYYY-MM-DDTHH:mm:ss.SSSZ'));
        }
        // A member can have two entries here: the entry may list it twice, and two $merge entries
        // for one new Group are combined into one. Merge them before the member count is validated
        resourceToMerge = this.groupMemberMerger.mergeMembers({ resource: resourceToMerge, requestInfo });

        const resourceToValidate = deepcopy(resourceToMerge);
        FhirResourceWriteNormalizeSerializer.serialize({obj: resourceToValidate});

        /**
         * Validate resource to create with fhir schema
         * @type {Object|null}
         */
        const validationOperationOutcome = await this.resourceValidator.validateResourceAsync({
            accessRequested: 'u',
            base_version,
            requestInfo,
            resourceType: resourceToMerge.resourceType,
            resourceToValidate,
            path: requestInfo.path,
            resourceObj: resourceToMerge
        });

        if (validationOperationOutcome) {
            return validationOperationOutcome;
        }

        const scanOutcome = await this.scanAttachmentsAsync({ resourceToMerge, requestInfo });
        if (scanOutcome) {
            return scanOutcome;
        }

        await this.performMergeDbInsertAsync({
            requestInfo,
            resourceToMerge
        });
        return null;
    }

    /**
     * Merges a single resource
     * @param {Object} resourceToMerge
     * @param {string} resourceType
     * @param {string} base_version
     * @param {FhirRequestInfo} requestInfo
     * @param {boolean} smartMerge
     * @return {Promise<MergeResultEntry|null>}
     */
    async mergeResourceAsync (
        {
            resourceToMerge,
            resourceType,
            base_version,
            requestInfo,
            smartMerge=true
        }
    ) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        const {
            /** @type {string|null} */
            user,
            /** @type {string} */
            requestId
        } = requestInfo;
        /**
         * @type {string}
         */
        const uuid = resourceToMerge._uuid;
        assertIsValid(uuid, `No uuid for resource ${resourceToMerge.resourceType}/${resourceToMerge.id}`);

        if (resourceToMerge.meta && resourceToMerge.meta.lastUpdated && typeof resourceToMerge.meta.lastUpdated !== 'string') {
            resourceToMerge.meta.lastUpdated = new Date(resourceToMerge.meta.lastUpdated).toISOString();
        }

        try {
            /**
             * @type {Object|null}
             */
            let currentResource;

            currentResource = this.databaseBulkLoader.getResourceFromExistingList(
                {
                    requestId,
                    resourceType: resourceToMerge.resourceType,
                    uuid
                }
            );
            const resourceTypeWasLoaded = this.databaseBulkLoader.isResourceTypeLoaded(
                { requestId, resourceType: resourceToMerge.resourceType }
            );
            if (!currentResource && !resourceTypeWasLoaded) {
                // getResourceFromExistingList() returns null both when the resource was
                // confirmed not to exist (resourceType was loaded, uuid just wasn't in it) and
                // when this resourceType was never loaded into the bulk loader for this request.
                // Only the latter is ambiguous -- trusting it as confirmed non-existence would
                // misroute an existing resource to the insert path -- so only fall back to a
                // direct query in that case. Querying on every miss would add a redundant DB
                // round-trip for every ordinary create.
                const databaseQueryManager = this.databaseQueryFactory.createQuery(
                    { resourceType: resourceToMerge.resourceType, base_version }
                );

                currentResource = await databaseQueryManager.fastFindOneAsync({
                    query: { _uuid: uuid.toString() }
                });
            }

            if (currentResource) {
                // a stored resource the user's Consent hides is reported as not found, like a PATCH or PUT
                try {
                    await this.patientDataViewControlExclusion.assertNotHiddenAsync({
                        requestInfo,
                        base_version,
                        resourceType: resourceToMerge.resourceType,
                        resource: currentResource,
                        id: resourceToMerge.id,
                        operation: VIEW_CONTROL_WRITE_OPERATION.MERGE
                    });
                } catch (error) {
                    if (error?.statusCode !== 404) {
                        throw new ViewControlLookupFailedError({ error });
                    }
                    return MergeResultEntry.createFromError({ error, resource: resourceToMerge });
                }
            }

            let validationError;
            // check if resource was found in database or not
            if (currentResource && currentResource.meta && resourceToMerge.resourceType !== 'AuditEvent') {
                validationError = await this.mergeExistingAsync({
                    resourceToMerge, currentResource, requestInfo, base_version, smartMerge
                });
            } else {
                // Check if meta & meta.source exists in resource
                if (this.configManager.requireMetaSourceTags && (!resourceToMerge.meta || !resourceToMerge.meta.source)) {
                    throw new BadRequestError(
                        new Error(
                            'Unable to merge resource. Missing either metadata or metadata source.'
                        )
                    );
                }
                validationError = await this.mergeInsertAsync({
                    base_version,
                    requestInfo,
                    resourceToMerge
                });
            }

            if (validationError) {
                if (this.configManager.logUpdatedMergeValidations) {
                    // general logger for validations error which include updated reference validations
                    logInfo('merge validation failed for resource', {
                        originService: requestInfo.headers['origin-service'] || 'unknown',
                        resourceType: resourceToMerge.resourceType,
                        id: resourceToMerge.id,
                        uuid: resourceToMerge._uuid,
                        sourceAssigningAuthority: resourceToMerge._sourceAssigningAuthority,
                        operationOutcome: validationError
                    });
                }

                return new MergeResultEntry({
                    id: resourceToMerge.id,
                    uuid: resourceToMerge._uuid,
                    sourceAssigningAuthority: resourceToMerge._sourceAssigningAuthority,
                    resourceType: resourceToMerge.resourceType,
                    created: false,
                    updated: false,
                    issue: (validationError.issue && validationError.issue.length > 0) ? validationError.issue[0] : null,
                    operationOutcome: validationError
                });
            }
            return null;
        } catch (e) {
            if (e instanceof ViewControlLookupFailedError) {
                throw e;
            }
            logError(
                'Error with merging resource',
                {
                    user,
                    args: {
                        resourceType: resourceToMerge.resourceType,
                        id: resourceToMerge.id,
                        sourceAssigningAuthority: resourceToMerge._sourceAssigningAuthority,
                        error: e
                    }
                }
            );
            throw new RethrownError(
                {
                    message: e.message,
                    error: e,
                    source: 'MergeManager',
                    args: MergeResultEntry.createFromMergeException({
                        error: e,
                        resource: resourceToMerge,
                        resourceType
                    })
                }
            );
        }
    }

    /**
     * merges duplicate resources present in the list
     * @param {Object[]} resources
     * @returns {Object[]}
     */
    mergeDuplicateResourceEntries (resources) {
        if (!Array.isArray(resources)) {
            return resources;
        }
        /**
         * @type {{string: Object[]}}
         */
        const resourceGroups = groupByLambda(resources, resource => {
            if (
                !isUuid(resource?.id) &&
                (
                    resource?.meta?.security?.some(s => s.system === SecurityTagSystem.owner) ||
                    resource?.meta?.security?.some(s => s.system === SecurityTagSystem.sourceAssigningAuthority)
                )
            ) {
                const sourceAssigningAuthority =
                    resource?.meta?.security?.find(s => s.system === SecurityTagSystem.sourceAssigningAuthority)?.code ||
                    resource?.meta?.security?.find(s => s.system === SecurityTagSystem.owner)?.code;

                return generateUUIDv5(`${resource?.id}|${sourceAssigningAuthority}|${resource?.resourceType}`);
            }
            return generateUUIDv5(`${resource?.id}|${resource?.resourceType}`);
        });

        /**
         * @type {string[]}
         */
        const duplicateResources = [];
        /**
         * @type {Object[]}
         */
        const mergedResources = [];
        Object.values(resourceGroups).forEach((duplicateResourceArray) => {
            if (duplicateResourceArray.length > 1) {
                duplicateResources.push(duplicateResourceArray[0].id);
                const mergedResource = duplicateResourceArray.reduce(
                    (mergedResource, resource) => mergeObject(mergedResource, resource),
                    {}
                );
                mergedResources.push(FhirResourceWriteSerializer.serialize({obj: mergedResource}));
            } else {
                mergedResources.push(duplicateResourceArray[0]);
            }
        });

        if (duplicateResources.length > 0) {
            logWarn(
                'Resource with same body is present multiple times in the request body, ' +
                `resource ids are ${duplicateResources.join(', ')}`, {}
            );
        }

        return mergedResources;
    }

    /**
     * merges a list of resources
     * @param {Object[]} resources_incoming
     * @param {string} resourceType
     * @param {string} base_version
     * @param {FhirRequestInfo} requestInfo
     * @param {boolean} smartMerge
     * @returns {Promise<{resource: (Object|null), mergeError: (MergeResultEntry|null)}[]>}
     */
    async mergeResourceListAsync (
        {
            resources_incoming,
            resourceType,
            base_version,
            requestInfo,
            smartMerge = true
        }
    ) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        try {
            /**
             * @type {string[]}
             */
            const uuidsOfResources = resources_incoming.map(r => r._uuid);
            logDebug('Merge received array', {
                user: requestInfo.user,
                args: { length: resources_incoming.length, id: uuidsOfResources }
            });

            /**
             * @type {number}
             */
            const chunkSize = this.configManager.mergeParallelChunkSize;
            const mergeResourceFn = async (/** @type {Object} */ x) => this.mergeResourceWithRetryAsync({
                resourceToMerge: x,
                resourceType,
                base_version,
                requestInfo,
                smartMerge
            });

            /**
             * @type {{resource: (Object|null), mergeError: (MergeResultEntry|null)}[]}
             */
            const result = [];
            for (let i = 0; i < resources_incoming.length; i += chunkSize) {
                const chunk = resources_incoming.slice(i, i + chunkSize);
                const chunkResults = await async.mapLimit(chunk, chunkSize, mergeResourceFn);
                result.push(...chunkResults);
                if (i + chunkSize < resources_incoming.length) {
                    await new Promise(resolve => setImmediate(resolve));
                }
            }
            return result.filter(r => (r.resource || r.mergeError));
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Tries to merge and retries if there is an error to protect against race conditions where 2 calls are happening
     *  in parallel for the same resource. Both of them see that the resource does not exist, one of them inserts it
     *  and then the other ones tries to insert too
     * @param {Object} resourceToMerge
     * @param {string} resourceType
     * @param {string} base_version
     * @param {FhirRequestInfo} requestInfo
     * @param {boolean} smartMerge
     * @return {Promise<{resource: (Object|null), mergeError: (MergeResultEntry|null)}>}
     */
    async mergeResourceWithRetryAsync (
        {
            resourceToMerge,
            resourceType,
            base_version,
            requestInfo,
            smartMerge=true
        }
    ) {
        try {
            const mergeError = await this.mergeResourceAsync({
                resourceToMerge,
                resourceType,
                base_version,
                requestInfo,
                smartMerge
            });
            return { resource: resourceToMerge, mergeError };
        } catch (error) {
            if (error instanceof ViewControlLookupFailedError) {
                throw error;
            }
            return { resource: null,
                mergeError: MergeResultEntry.createFromError({ error,
                    resource: resourceToMerge
                })
            };
        }
    }

    /**
     * performs the db update
     * @param {FhirRequestInfo} requestInfo
     * @param {Object} resourceToMerge
     * @param {string} previousVersionId
     * @returns {Promise<void>}
     */
    async performMergeDbUpdateAsync (
        {
            requestInfo,
            resourceToMerge,
            previousVersionId,
            smartMerge,
            currentMembers
        }
    ) {
        try {
            const preSaveOptions = PreSaveOptions.fromRequestInfo(requestInfo);
            resourceToMerge = await this.preSaveManager.preSaveAsync({
                resource: resourceToMerge, options: preSaveOptions
            });

            // Update attachments after all validations
            resourceToMerge = await this.databaseAttachmentManager.transformAttachments(resourceToMerge);
            resourceToMerge = await this.base64DataManager.transformAsync(resourceToMerge, BLOB_OP.INSERT, requestInfo);

            // Build contextData with merged members (for ClickHouse event processing)
            const contextData = buildContextDataForHybridStorage(resourceToMerge.resourceType, resourceToMerge, requestInfo, { smartMerge });

            // For smartMerge=true with external storage:
            // 1. Only track truly NEW members in ClickHouse (not existing MongoDB members)
            // 2. Restore current MongoDB members on the resource so MongoDB keeps them intact
            if (smartMerge && contextData?.useExternalStorage && currentMembers &&
                this.configManager.enableClickHouse &&
                this.configManager.mongoWithClickHouseResources.includes(resourceToMerge.resourceType)) {
                const currentRefs = new Set(
                    (currentMembers || []).map(m => m.entity?.reference).filter(Boolean)
                );
                contextData.groupMembers = (resourceToMerge.member || []).filter(
                    m => m.entity?.reference && !currentRefs.has(m.entity.reference)
                );
                resourceToMerge.member = currentMembers;
            }

            // Defense-in-depth: deduplicate meta.security by system+code right before the
            // write, regardless of whether an upstream merge/preSave step already did so -
            // this is the last point before the document is actually persisted.
            if (Array.isArray(resourceToMerge.meta?.security)) {
                const seenSecurityTags = new Set();
                resourceToMerge.meta.security = resourceToMerge.meta.security.filter((tag) => {
                    const key = `${tag.system}|${tag.code}`;
                    if (seenSecurityTags.has(key)) {
                        return false;
                    }
                    seenSecurityTags.add(key);
                    return true;
                });
            }

            await this.databaseBulkInserter.mergeOneAsync(
                {
                    requestInfo,
                    resourceType: resourceToMerge.resourceType,
                    doc: resourceToMerge,
                    previousVersionId,
                    contextData,
                    smartMerge
                }
            );
        } catch (e) {
            throw new RethrownError({
                message: `Error updating: resource_uuid=${resourceToMerge._uuid}`,
                error: e
            });
        }
    }

    /**
     * performs the db insert
     * @param {FhirRequestInfo} requestInfo
     * @param {Object} resourceToMerge
     * @returns {Promise<void>}
     */
    async performMergeDbInsertAsync (
        {
            requestInfo,
            resourceToMerge
        }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        try {
            const preSaveOptions = PreSaveOptions.fromRequestInfo(requestInfo);
            await this.preSaveManager.preSaveAsync({
                resource: resourceToMerge, options: preSaveOptions
            });
            // Update attachments after all validations
            resourceToMerge = await this.databaseAttachmentManager.transformAttachments(resourceToMerge);
            resourceToMerge = await this.base64DataManager.transformAsync(resourceToMerge, BLOB_OP.INSERT, requestInfo);

            // Insert/update our resource record
            const contextData = buildContextDataForHybridStorage(resourceToMerge.resourceType, resourceToMerge, requestInfo);

            await this.databaseBulkInserter.insertOneAsync({
                    requestInfo,
                    resourceType: resourceToMerge.resourceType,
                    doc: resourceToMerge,
                    contextData
                }
            );
        } catch (e) {
            throw new RethrownError({
                message: `Error inserting: resource_uuid=${resourceToMerge._uuid}`,
                error: e
            });
        }
    }

    /**
     * Helper to create error response with OperationOutcome and MergeResultEntry
     * @param {Object} resourceToMerge
     * @param {string} resourceType
     * @param {string} diagnostics
     * @param {string} expression
     * @returns {MergeResultEntry}
     */
    createMergeError(resourceToMerge, resourceType, diagnostics, expression) {
        const operationOutcome = buildOperationOutcome({
            severity: 'error',
            code: 'exception',
            details: {
                text: 'Error merging: ' + JSON.stringify(resourceToMerge)
            },
            diagnostics,
            expression: [expression]
        });

        return new MergeResultEntry({
            id: resourceToMerge.id,
            uuid: resourceToMerge._uuid,
            sourceAssigningAuthority: resourceToMerge._sourceAssigningAuthority,
            created: false,
            updated: false,
            issue: operationOutcome.issue?.[0] || null,
            operationOutcome,
            resourceType
        });
    }

    /**
     * run any pre-checks before merge
     * @param {Object} resourceToMerge
     * @param {string} resourceType
     * @param {FhirRequestInfo} requestInfo
     * @param {string} [base_version] the FHIR version of the resource being merged
     * @returns {Promise<MergeResultEntry|null>}
     */
    async preMergeChecksAsync ({
        requestInfo,
        resourceToMerge,
        resourceType,
        base_version
    }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        try {
            const id = resourceToMerge.id;

            if (!id) {
                return this.createMergeError(resourceToMerge, resourceType, 'resource is missing id', resourceType);
            }

            if (!resourceToMerge.resourceType) {
                return this.createMergeError(resourceToMerge, resourceType, 'resource is missing resourceType', `${resourceType}/${id}`);
            }

            if (COLLECTION[resourceToMerge.resourceType.toUpperCase()] !== resourceToMerge.resourceType) {
                return this.createMergeError(resourceToMerge, resourceType, 'resourceType is not supported', `${resourceType}/${id}`);
            }

            if (
                !isUuid(resourceToMerge.id) &&
                !this.scopesManager.doesResourceHaveSourceAssigningAuthority(resourceToMerge) &&
                !this.scopesManager.doesResourceHaveOwnerTags(resourceToMerge)
            ) {
                return this.createMergeError(
                    resourceToMerge,
                    resourceType,
                    'Either id passed in resource should be uuid or meta.security tag with system: https://www.icanbwell.com/owner or https://www.icanbwell.com/sourceAssigningAuthority should be present',
                    `${resourceType}/${id}`
                );
            }

            const forbiddenError = await this.scopesValidator.isScopesValidAsync({
                requestInfo,
                resourceType: resourceToMerge.resourceType,
                accessRequested: 'u',
                action: 'merge',
                base_version
            });

            if (forbiddenError) {
                const operationOutcome = buildOperationOutcomeFromIssues(forbiddenError.issue);

                return new MergeResultEntry({
                    id,
                    uuid: resourceToMerge._uuid,
                    sourceAssigningAuthority: resourceToMerge._sourceAssigningAuthority,
                    created: false,
                    updated: false,
                    issue: operationOutcome.issue?.[0] || null,
                    operationOutcome,
                    resourceType: resourceToMerge.resourceType
                });
            }

            return null;
        } catch (e) {
            throw new RethrownError({
                message: `Error pre merge checks: resource_uuid=${resourceToMerge._uuid}`,
                error: e
            });
        }
    }

    /**
     * run any pre-checks on multiple resources before merge
     * @param {FhirRequestInfo} requestInfo
     * @param {Object[]} resourcesToMerge
     * @param {string} [base_version] the FHIR version of the resources being merged
     * @returns {Promise<{mergePreCheckErrors: MergeResultEntry[], validResources: Object[]}>}
     */
    async preMergeChecksMultipleAsync (
        {
            requestInfo,
            resourcesToMerge,
            base_version
        }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        assertIsValid(Array.isArray(resourcesToMerge), 'resourcesToMerge should be an array');
        try {
            /**
             * @type {MergeResultEntry[]}
             */
            const mergePreCheckErrors = [];
            /**
             * @type {Object[]}
             */
            const validResources = [];
            for (const /** @type {Object} */ r of resourcesToMerge) {
                /**
                 * @type {MergeResultEntry|null}
                 */
                const mergeResult = await this.preMergeChecksAsync(
                    {
                        requestInfo,
                        resourceToMerge: r,
                        resourceType: r.resourceType,
                        base_version
                    }
                );
                if (mergeResult) {
                    mergePreCheckErrors.push(mergeResult);
                    continue;
                }

                // Reject oversized resources (currently only AuditEvent) as a per-resource merge
                // error, after all other pre-checks have passed. This runs post-dedup -- so a
                // resource formed by combining several same-id entries is measured at its true
                // persisted size -- but before enrichment (_uuid / _sourceAssigningAuthority /
                // reference rewriting), keeping parity with create.
                const sizeOperationOutcome = this.resourceValidator.validateResourceSizeSync({
                    resource: r,
                    resourceType: r.resourceType
                });
                if (sizeOperationOutcome) {
                    mergePreCheckErrors.push(new MergeResultEntry({
                        id: r.id,
                        uuid: r._uuid,
                        sourceAssigningAuthority: r._sourceAssigningAuthority,
                        created: false,
                        updated: false,
                        issue: sizeOperationOutcome.issue?.[0] || null,
                        operationOutcome: sizeOperationOutcome,
                        resourceType: r.resourceType
                    }));
                    continue;
                }

                validResources.push(r);
            }
            return { mergePreCheckErrors, validResources };
        } catch (e) {
            throw new RethrownError({
                message: 'Error in MergeManager.preMergeChecksMultipleAsync()',
                error: e
            });
        }
    }

    /**
     * logs audit entries for merge result entries
     * @param {FhirRequestInfo} requestInfo
     * @param {string} requestId
     * @param {string} base_version
     * @param {ParsedArgs} parsedArgs
     * @param {MergeResultEntry[]} mergeResults
     * @returns {Promise<void>}
     */
    async logAuditEntriesForMergeResults (
        {
            requestInfo,
            requestId,
            base_version,
            parsedArgs,
            mergeResults
        }
    ) {
        try {
            assertIsValid(requestInfo);
            this.postRequestProcessor.add({
                requestId,
                fnTask: async () => {
                    /**
                     * merge results grouped by resourceType
                     * @type {Object}
                     */
                    const groupByResourceType = groupByLambda(mergeResults, (mergeResult) => {
                        return mergeResult.resourceType;
                    });

                    for (const [resourceType, mergeResultsForResourceType] of Object.entries(
                        groupByResourceType
                    )) {
                        /**
                         * @type {MergeResultEntry[]}
                         */
                        const failedItems = mergeResultsForResourceType.filter(
                            (r) => r.issue
                        );
                        if (resourceType !== 'AuditEvent') {
                            // we don't log success (create/update) audits on AuditEvent itself
                            /**
                             * @type {MergeResultEntry[]}
                             */
                            const createdItems = mergeResultsForResourceType.filter(
                                (r) => r.created === true
                            );
                            /**
                             * @type {MergeResultEntry[]}
                             */
                            const updatedItems = mergeResultsForResourceType.filter(
                                (r) => r.updated === true
                            );
                            if (createdItems && createdItems.length > 0) {
                                await this.auditLogger.logAuditEntryAsync({
                                    requestInfo,
                                    base_version,
                                    resourceType,
                                    operation: 'create',
                                    args: parsedArgs.getRawArgs(),
                                    ids: createdItems.map((r) => r._uuid)
                                });
                            }
                            if (updatedItems && updatedItems.length > 0) {
                                await this.auditLogger.logAuditEntryAsync({
                                    requestInfo,
                                    base_version,
                                    resourceType,
                                    operation: 'update',
                                    args: parsedArgs.getRawArgs(),
                                    ids: updatedItems.map((r) => r._uuid)
                                });
                            }
                        }
                        // error audits are logged for all resource types, including
                        // AuditEvent, to match the create path (logErrorAuditEntryAsync
                        // does not skip AuditEvent).
                        if (failedItems && failedItems.length > 0) {
                            for (const entry of failedItems) {
                                await this.auditLogger.logErrorAuditEntryAsync({
                                    requestInfo,
                                    resourceType,
                                    errorCode: entry.issue?.code === 'too-long' ? 413 : 400,
                                    errorMessage: `${resourceType}/${entry.id}: Bad Request`
                                });
                            }
                        }
                    }
                }
            });
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }
}

module.exports = {
    MergeManager,
    ViewControlLookupFailedError
};
