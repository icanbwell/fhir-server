'use strict';
const async = require('async');
const { logVerboseAsync, logInfo, logError } = require('../operations/common/logging');
const { PostRequestProcessor } = require('../utils/postRequestProcessor');
const { assertTypeEquals, assertIsValid } = require('../utils/assertType');
const { RethrownError } = require('../utils/rethrownError');
const metrics = require('../utils/metrics');
const { RequestSpecificCache } = require('../utils/requestSpecificCache');
const { ResourceMerger } = require('../operations/common/resourceMerger');
const { ConfigManager } = require('../utils/configManager');
const { Base64DataManager } = require('./base64DataManager');
const { BulkInsertUpdateEntry } = require('./bulkInsertUpdateEntry');
const { FhirRequestInfo } = require('../utils/fhirRequestInfo');
const { SensitivityLabelOptions } = require('../fhir/rootStep/sensitivityLabels');
const { assertGroupInvariant } = require('../operations/common/groupInvariant');
const { applyRootStep } = require('../fhir/rootStep/rootStep');
const { ROOT_STEP_ENRICHMENTS, WRITE_ENRICHMENT } = require('../fhir/writeEnrichments');
const BundleEntryWriteSerializer = require('../fhir/writeSerializers/4_0_0/backboneElements/bundleEntry.js');

const { handleClickHouseGroupPreSave } = require('../utils/clickHouseGroupPreSave');
const { FhirResourceWriteSerializer } = require('../fhir/fhirResourceWriteSerializer');
const { STORAGE_DATES_SERIALIZE_CONTEXT } = require('../fhir/dates/dateSerializeContexts');
const { CustomTracer } = require('../utils/customTracer');

const FALLBACK_WRITE_FAILED_REASON = 'mongo_write_failed';

/**
 * @classdesc This class accepts inserts and updates and when executeAsync() is called it sends them to Mongo in bulk
 */
class FastDatabaseBulkInserter {
    /**
     * Constructor
     * @param {PostRequestProcessor} postRequestProcessor
     * @param {RequestSpecificCache} requestSpecificCache
     * @param {ResourceMerger} resourceMerger
     * @param {ConfigManager} configManager
     * @param {Base64DataManager} base64DataManager
     * @param {BulkWriteExecutor[]} bulkWriteExecutors
     * @param {HistoryKafkaProducer|null} [historyKafkaProducer] optional parallel history produce to Kafka
     * @param {CustomTracer} customTracer
     */
    constructor({
        postRequestProcessor,
        requestSpecificCache,
        resourceMerger,
        configManager,
        base64DataManager,
        bulkWriteExecutors,
        historyKafkaProducer = null,
        customTracer
    }) {
        /**
         * @type {PostRequestProcessor}
         */
        this.postRequestProcessor = postRequestProcessor;
        assertTypeEquals(postRequestProcessor, PostRequestProcessor);

        // https://www.mongodb.com/docs/drivers/node/current/usage-examples/bulkWrite/

        /**
         * @type {RequestSpecificCache}
         */
        this.requestSpecificCache = requestSpecificCache;
        assertTypeEquals(requestSpecificCache, RequestSpecificCache);
        /**
         * @type {ResourceMerger}
         */
        this.resourceMerger = resourceMerger;
        assertTypeEquals(resourceMerger, ResourceMerger);

        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        /**
         * @type {Base64DataManager}
         */
        this.base64DataManager = base64DataManager;
        assertTypeEquals(base64DataManager, Base64DataManager);

        /**
         * @type {BulkWriteExecutor[]}
         */
        this.historyKafkaProducer = historyKafkaProducer;
        this.bulkWriteExecutors = bulkWriteExecutors || [];
        assertIsValid(Array.isArray(this.bulkWriteExecutors), 'bulkWriteExecutors must be an array');
        for (const executor of this.bulkWriteExecutors) {
            assertIsValid(
                executor && typeof executor.canHandle === 'function' && typeof executor.executeBulkAsync === 'function',
                'Each bulkWriteExecutor must implement canHandle and executeBulkAsync'
            );
        }

        /**
         * @type {CustomTracer}
         */
        this.customTracer = customTracer;
        assertTypeEquals(customTracer, CustomTracer);
    }


    /**
     * This map stores an entry per resourceType where the value is a list of operations to perform
     * on that resourceType
     * <resourceType, list of operations>
     * @param {string} requestId
     * @return {Map<string, BulkInsertUpdateEntry[]>}
     */
    getOperationsByResourceTypeMap({ requestId }) {
        return this.requestSpecificCache.getMap({ requestId, name: 'OperationsByResourceTypeMap' });
    }

    /**
     * This map stores an entry per resourceType where the value is a list of operations to perform
     * on that resourceType
     * <resourceType, list of operations>
     * @param {string} requestId
     * @return {Map<string, BulkInsertUpdateEntry[]>}
     */
    getHistoryOperationsByResourceTypeMap({ requestId }) {
        return this.requestSpecificCache.getMap({ requestId, name: 'HistoryOperationsByResourceTypeMap' });
    }

    /**
     * Adds an operation
     * @param {string | null} requestId
     * @param {string} resourceType
     * @param {Object} resource
     * @param {OperationType} operationType
     * @param {import('mongodb').AnyBulkWriteOperation} operation
     * @param {Object|null} [writePrecondition]
     * @private
     */
    addOperationForResourceType({
        requestId,
        resourceType,
        resource,
        operationType,
        operation,
        contextData = null,
        writePrecondition = null,
        smartMerge = true
    }) {
        assertIsValid(requestId, 'requestId is null');
        assertIsValid(resourceType, `resourceType: ${resourceType} is null`);
        assertIsValid(resource, `resource: ${resource} is null`);
        assertIsValid(operation, `operation: ${operation} is null`);
        assertIsValid(!(operation.insertOne && typeof operation.insertOne.document !== 'object'));
        assertIsValid(
            !(
                operation.updateOne &&
                operation.updateOne.replacement &&
                typeof operation.updateOne.replacement !== 'object'
            )
        );
        assertIsValid(
            !(
                operation.updateOne &&
                operation.updateOne.$setOnInsert &&
                typeof operation.updateOne.$setOnInsert !== 'object'
            )
        );
        assertIsValid(!(operation.replaceOne && typeof operation.replaceOne.replacement !== 'object'));
        assertIsValid(resource.id, `resource id is not set`);
        assertIsValid(resource._uuid, `resource _uuid is not set`);
        // If there is no entry for this collection then create one
        const operationsByResourceTypeMap = this.getOperationsByResourceTypeMap({ requestId });
        if (!operationsByResourceTypeMap.has(resourceType)) {
            operationsByResourceTypeMap.set(`${resourceType}`, []);
        }
        // add this operation to the list of operations for this collection
        operationsByResourceTypeMap.get(resourceType).push(
            this.getOperationForResourceAsync({
                resourceType,
                doc: resource,
                operationType,
                operation,
                contextData,
                writePrecondition,
                smartMerge
            })
        );
    }

    /**
     * Adds a history operation
     * @param {string} requestId
     * @param {string} resourceType
     * @param {Object} resource
     * @param {OperationType} operationType
     * @param {import('mongodb').AnyBulkWriteOperation} operation
     * @private
     */
    addHistoryOperationForResourceType({
        requestId,
        resourceType,
        resource,
        operationType,
        operation
    }) {
        // If there is no entry for this collection then create one
        const historyOperationsByResourceTypeMap = this.getHistoryOperationsByResourceTypeMap({ requestId });
        if (!historyOperationsByResourceTypeMap.has(resourceType)) {
            historyOperationsByResourceTypeMap.set(`${resourceType}`, []);
        }
        // add this operation to the list of operations for this collection
        /** @type {string} */
        const sourceAssigningAuthority = resource._sourceAssigningAuthority;
        /** @type {string} */
        const id = resource.id;
        /** @type {string} */
        const uuid = resource._uuid;
        historyOperationsByResourceTypeMap.get(resourceType).push(
            new BulkInsertUpdateEntry({
                id,
                uuid,
                sourceAssigningAuthority,
                resourceType,
                resource,
                operation,
                operationType,
                isCreateOperation: true,
                isUpdateOperation: false
            })
        );
    }

    /**
     * Inserts item into collection without checking if item exists
     * @typedef {Object} getOperationForResourceAsyncParam
     * @property {string} resourceType
     * @property {Object} doc
     * @property {string} operationType
     * @property {import('mongodb').AnyBulkWriteOperation} operation
     * @property {boolean} isAccessLogOperation
     * @property {Object|null} contextData
     * @property {Object|null} writePrecondition
     *
     * @param {getOperationForResourceAsyncParam}
     * @returns {BulkInsertUpdateEntry}
     */
    getOperationForResourceAsync({
        resourceType,
        doc,
        operationType,
        operation,
        isAccessLogOperation = false,
        contextData = null,
        writePrecondition = null,
        smartMerge = true
    }) {
        try {
            if (!isAccessLogOperation) {
                assertIsValid(doc._uuid, `No uuid found for ${doc.resourceType}/${doc.id}`);
            }
            if (doc._id) {
                logInfo('_id still present', {
                    args: {
                        source: 'DatabaseBulkInserter.getOperationForResourceAsync',
                        doc
                    }
                });
            }

            return new BulkInsertUpdateEntry({
                id: doc.id,
                uuid: doc._uuid,
                sourceAssigningAuthority: doc._sourceAssigningAuthority,
                resourceType,
                resource: doc,
                operation,
                operationType,
                isCreateOperation: operationType === 'insert' || operationType === 'insertUniqueId',
                isUpdateOperation: operationType === 'replace' || operationType === 'merge',
                contextData,
                writePrecondition,
                smartMerge
            });
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Inserts item into collection if item doesn't exists else updates the item. The document must
     * already be serialized for a write.
     * @param {FhirRequestInfo} requestInfo
     * @param {string} resourceType
     * @param {Object} doc
     * @param {Object|null} contextData - Optional context data for resource-specific handling
     * @param {boolean} [rejectIfExists] - fail with 412 instead of folding a lost create race into an update
     * @param {boolean} [smartMerge] - how a lost create race is folded into the stored doc: true appends to it, false replaces it; not forwarded when an insert for the same _uuid is already pending
     * @returns {Promise<void>}
     */
    async insertOneAsync({
        requestInfo,
        resourceType,
        doc,
        contextData = null,
        rejectIfExists = false,
        smartMerge = true
    }) {
        try {
            if (!doc.meta) {
                doc.meta = {};
            }
            if (!doc.meta.versionId || isNaN(parseInt(doc.meta.versionId))) {
                doc.meta.versionId = '1';
            }
            handleClickHouseGroupPreSave(doc, contextData, this.configManager);

            assertIsValid(doc._uuid, `No uuid found for ${doc.resourceType}/${doc.id}`);

            // check to see if we already have this insert and if so use replace
            /** @type {string|null} */
            const requestId = requestInfo.requestId;
            /**
             * @type {Map<string, BulkInsertUpdateEntry[]>}
             */
            const operationsByResourceTypeMap = this.getOperationsByResourceTypeMap({ requestId });
            /**
             * @type {BulkInsertUpdateEntry[]}
             */
            const operationsByResourceType = operationsByResourceTypeMap.get(resourceType);
            if (
                operationsByResourceType &&
                operationsByResourceType.filter(
                    (bulkEntry) => bulkEntry.uuid === doc._uuid && bulkEntry.operationType === 'insertUniqueId'
                ).length > 0
            ) {
                const previousVersionId = 1;
                await this.mergeOneAsync({
                    requestInfo,
                    resourceType,
                    doc,
                    previousVersionId: `${previousVersionId}`,
                    contextData
                });
            } else {
                // else insert it
                await logVerboseAsync({
                    source: 'DatabaseBulkInserter.insertOneAsync',
                    args: {
                        message: 'start',
                        bufferLength: operationsByResourceTypeMap.size
                    }
                });

                if (resourceType === 'AuditEvent') {
                    this.addOperationForResourceType({
                        requestId,
                        resourceType,
                        resource: doc,
                        operation: {
                            insertOne: {
                                document: doc
                            }
                        },
                        operationType: 'insert',
                        contextData
                    });
                } else {
                    this.addOperationForResourceType({
                        requestId,
                        resourceType,
                        resource: doc,
                        operation: {
                            // use an updateOne instead of insertOne to handle concurrency when another entity may have already inserted this entity
                            updateOne: {
                                filter: {
                                    _uuid: doc._uuid
                                },
                                update: {
                                    $setOnInsert: doc
                                },
                                upsert: true
                            }
                        },
                        operationType: 'insertUniqueId',
                        contextData,
                        writePrecondition: rejectIfExists ? { rejectIfExists: true } : null,
                        smartMerge
                    });
                }
            }
            if (doc._id) {
                logInfo('_id still present', {
                    args: {
                        source: 'DatabaseBulkInserter.insertOneAsync',
                        doc
                    }
                });
            }
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Replaces a document with this one, skipping resourceMerger's diff-based merge. The document
     * must already be serialized for a write.
     * @param {FhirRequestInfo} requestInfo
     * @param {string} resourceType
     * @param {string} uuid
     * @param {Object} doc
     * @param {Object|null} [contextData]
     * @param {string[]} [ifMatchVersionIds] - normalized If-Match version ids the live doc must match
     * @returns {Promise<void>}
     */
    async replaceOneAsync({
        requestInfo,
        resourceType,
        uuid,
        doc,
        contextData = null,
        ifMatchVersionIds = []
    }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        const requestId = requestInfo.requestId;
        try {
            handleClickHouseGroupPreSave(doc, contextData, this.configManager);

            assertIsValid(doc._uuid, `No uuid found for ${doc.resourceType}/${doc.id}`);


            // see if there are any other pending updates for this doc
            const pendingUpdates = this.getPendingUpdates({ requestId, resourceType })
                .filter((a) => a.uuid === doc._uuid);
            const previousUpdate = pendingUpdates.length > 0 ? pendingUpdates[pendingUpdates.length - 1] : null;
            if (previousUpdate) {
                // don't merge but replace
                previousUpdate.resource = doc;
                previousUpdate.operation.replaceOne.replacement = doc;
                // replace without a filter so we replace regardless of version in db
                previousUpdate.operation.replaceOne.filter = null;
                return;
            }

            const pendingInserts = this.getPendingInsertsWithUniqueId({ requestId, resourceType })
                .filter((a) => a.uuid === doc._uuid);
            const previousInsert = pendingInserts.length > 0 ? pendingInserts[pendingInserts.length - 1] : null;
            if (previousInsert) {
                previousInsert.resource = doc;
                previousInsert.operation.updateOne.update.$setOnInsert = doc;
                return;
            }

            // no previous insert or update found
            const enforceIfMatch = ifMatchVersionIds.length > 0 && !ifMatchVersionIds.includes('*');
            this.addOperationForResourceType({
                requestId,
                resourceType,
                resource: doc,
                operationType: 'replace',
                operation: {
                    replaceOne: {
                        filter: enforceIfMatch
                            ? { $and: [{ _uuid: uuid }, { 'meta.versionId': { $in: ifMatchVersionIds } }] }
                            : { _uuid: uuid },
                        upsert: false,
                        replacement: doc
                    }
                },
                contextData,
                writePrecondition: ifMatchVersionIds.length > 0 ? { ifMatchVersionIds } : null
            });
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Queues the history entry of a document. The document must already be serialized for a write,
     * as it is stored, and must be a copy that nothing else uses: the entry holds it, without the
     * `_id` Mongo may have added. Only the entry around it is serialized here.
     * @param {string} base_version
     * @param {FhirRequestInfo} requestInfo
     * @param {string} resourceType
     * @param {Object} doc
     * @returns {Promise<void>}
     */
    async insertOneHistoryAsync({ requestInfo, base_version, resourceType, doc }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        const requestId = requestInfo.requestId;
        const userRequestId = requestInfo.userRequestId;
        const method = requestInfo.method;
        try {
            const { id, request } = FhirResourceWriteSerializer.serialize({
                obj: {
                    id: doc._uuid,
                    request: {
                        id: userRequestId,
                        method,
                        url: `/${base_version}/${resourceType}/${doc.id}`
                    }
                },
                SerializerClass: BundleEntryWriteSerializer
            });
            delete doc._id;
            const historyResource = { id, resource: doc, request };

            // stamped once here (Mongo Date, ms precision) so retries of this bulk op reuse the same value
            historyResource._recorded = new Date();

            await this.base64DataManager.transformHistoryAsync(historyResource, requestInfo);

            this.addHistoryOperationForResourceType({
                requestId,
                resourceType,
                resource: doc,
                operationType: 'insert', // history operations are blind merges without checking id
                operation: {
                    insertOne: {
                        document: historyResource
                    }
                }
            });
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Replaces a document in Mongo with this one. The document must already be serialized for a
     * write. When the request already queued a write of the same resource, the document is merged
     * into the queued one.
     * @param {FhirRequestInfo} requestInfo
     * @param {string} resourceType
     * @param {string|null} previousVersionId
     * @param {Object} doc
     * @param {Object|null} contextData - Optional context data for resource-specific handling
     * @param {boolean} [smartMerge] - how a lost write is replayed against the latest stored doc: true appends, false replaces
     * @param {Object|null} [writePrecondition] - the If-Match precondition the replay re-checks against the latest stored doc
     * @returns {Promise<void>}
     */
    async mergeOneAsync({
        requestInfo,
        resourceType,
        previousVersionId,
        doc,
        contextData = null,
        smartMerge = true,
        writePrecondition = null
    }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);

        const requestId = requestInfo.requestId;
        const lastVersionId = previousVersionId;
        try {
            handleClickHouseGroupPreSave(doc, contextData, this.configManager);

            assertIsValid(doc._uuid, `No uuid found for ${doc.resourceType}/${doc.id}`);

            // see if there are any other pending updates for this doc
            /**
             * @type {BulkInsertUpdateEntry[]}
             */
            const pendingUpdates = this.getPendingUpdates({ requestId, resourceType }).filter(
                (a) => a.uuid === doc._uuid
            );
            // noinspection JSValidateTypes
            /**
             * @type {BulkInsertUpdateEntry|null}
             */
            const previousUpdate = pendingUpdates.length > 0 ? pendingUpdates[pendingUpdates.length - 1] : null;
            if (previousUpdate) {
                /**
                 * @type {Object}
                 */
                const previousResource = previousUpdate.resource;
                /**
                 * returns null if doc is the same
                 * @type {Object|null}
                 */
                const { updatedResource } = await this.resourceMerger.fastMergeResourceAsync({
                    requestInfo,
                    currentResource: previousResource,
                    resourceToMerge: doc,
                    incrementVersion: false
                });
                if (updatedResource) {
                    doc = this.enrichMergedDocument({ doc: updatedResource, requestInfo });
                    previousUpdate.resource = doc;
                    previousUpdate.operation.replaceOne.replacement = doc;
                }
            } else {
                /**
                 * @type {BulkInsertUpdateEntry[]}
                 */
                const pendingInserts = this.getPendingInsertsWithUniqueId({ requestId, resourceType }).filter(
                    (a) => a.uuid === doc._uuid
                );
                // noinspection JSValidateTypes
                /**
                 * @type {BulkInsertUpdateEntry|null}
                 */
                const previousInsert = pendingInserts.length > 0 ? pendingInserts[pendingInserts.length - 1] : null;
                if (previousInsert) {
                    /**
                     * @type {Object}
                     */
                    const previousResource = previousInsert.resource;
                    /**
                     * returns null if doc is the same
                     * @type {Object|null}
                     */
                    const { updatedResource } = await this.resourceMerger.fastMergeResourceAsync({
                        requestInfo,
                        currentResource: previousResource,
                        resourceToMerge: doc,
                        incrementVersion: false
                    });
                    if (updatedResource) {
                        doc = this.enrichMergedDocument({ doc: updatedResource, requestInfo });
                        previousInsert.resource = doc;
                        previousInsert.operation.updateOne.update.$setOnInsert = doc;
                    }
                } else {
                    // no previuous insert or update found
                    const filter =
                        lastVersionId && lastVersionId !== '0'
                            ? { $and: [{ _uuid: doc._uuid }, { 'meta.versionId': `${lastVersionId}` }] }
                            : { _uuid: doc._uuid };
                    assertIsValid(
                        !lastVersionId || lastVersionId < parseInt(doc.meta.versionId),
                        `lastVersionId ${lastVersionId} is not less than doc versionId ${doc.meta.versionId}` +
                            `, resource_uuid: ${doc._uuid}`
                    );
                    // https://www.mongodb.com/docs/manual/reference/method/db.collection.bulkWrite/#mongodb-method-db.collection.bulkWrite
                    this.addOperationForResourceType({
                        requestId,
                        resourceType,
                        resource: doc,
                        operationType: 'merge',
                        operation: {
                            replaceOne: {
                                filter,
                                upsert: false,
                                replacement: doc
                            }
                        },
                        contextData,
                        writePrecondition,
                        smartMerge
                    });
                }
            }
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Runs the root step and the reference enrichment on a document that was merged into a write
     * queued by the same request, so its internal columns and labels follow the merged tags and the
     * internal fields of its references follow the merged references.
     * @param {Object} params
     * @param {Object} params.doc changed in place
     * @param {FhirRequestInfo} params.requestInfo
     * @returns {Object} the enriched document
     * @throws {BadRequestError} if the merge gives a Group that is not actual members
     */
    enrichMergedDocument({ doc, requestInfo }) {
        assertGroupInvariant(doc);
        applyRootStep({
            resource: doc,
            enrich: ROOT_STEP_ENRICHMENTS,
            sensitivityLabelOptions: SensitivityLabelOptions.fromRequestInfo(requestInfo),
            configManager: this.configManager
        });
        return FhirResourceWriteSerializer.serialize({
            obj: doc,
            context: { enrich: [WRITE_ENRICHMENT.REFERENCES] }
        });
    }

    /**
     * Executes all the operations in bulk
     * @param {string} base_version
     * @param {FhirRequestInfo} requestInfo
     * @param {Map<string, BulkInsertUpdateEntry[]>|undefined} operationsMap
     * @param {boolean} maintainOrder
     * @param {boolean} isAccessLogOperation
     * @returns {Promise<MergeResultEntry[]>}
     */
    async executeAsync({
        requestInfo,
        base_version,
        operationsMap,
        maintainOrder = true,
        isAccessLogOperation = false
    }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        const requestId = requestInfo.requestId;
        assertIsValid(requestId, 'requestId is null');
        try {
            /**
             * @type {Map<string, BulkInsertUpdateEntry[]>}
             */
            const operationsByResourceTypeMap = operationsMap || this.getOperationsByResourceTypeMap({ requestId });

            await logVerboseAsync({
                source: 'DatabaseBulkInserter.executeAsync',
                args: {
                    message: 'start',
                    bufferLength: operationsByResourceTypeMap.size
                }
            });
            // run both the operations on the main tables and the history tables in parallel
            /**
             * @type {BulkWriteExecutionResult[]}
             */
            const resultsByResourceType = await async.map(
                operationsByResourceTypeMap.entries(),
                async (mapEntry) =>
                    await this.performBulkForResourceTypeWithMapEntryAsync({
                        requestInfo,
                        mapEntry,
                        base_version,
                        useHistoryCollection: false,
                        maintainOrder,
                        isAccessLogOperation
                    })
            );

            if (!operationsMap) {
                await this.executeHistoryInPostRequestAsync({
                    requestInfo,
                    base_version
                });
            }

            operationsByResourceTypeMap.clear();

            await logVerboseAsync({
                source: 'DatabaseBulkInserter.executeAsync',
                args: {
                    message: 'end',
                    bufferLength: operationsByResourceTypeMap.size
                }
            });
            return resultsByResourceType.flatMap((r) => r.mergeResultEntries);
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Executes all the history operations in bulk in a Post Request operation
     * @param {string} base_version
     * @param {FhirRequestInfo} requestInfo
     * @returns {Promise<void>}
     */
    async executeHistoryInPostRequestAsync({ requestInfo, base_version }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        const requestId = requestInfo.requestId;
        const historyOperationsByResourceTypeMap = this.getHistoryOperationsByResourceTypeMap({ requestId });
        if (historyOperationsByResourceTypeMap.size > 0) {
            this.postRequestProcessor.add({
                requestId,
                fnTask: async () => {
                    await this.customTracer.trace({
                        name: 'FastDatabaseBulkInserter.executeHistoryInPostRequestAsync',
                        func: async () => {
                            await async.map(
                                historyOperationsByResourceTypeMap.entries(),
                                async (x) =>
                                    await this.performBulkForResourceTypeWithMapEntryAsync({
                                        requestInfo,
                                        mapEntry: x,
                                        base_version,
                                        useHistoryCollection: true,
                                        retryOnPoolWaitTimeout: true
                                    })
                            );
                            historyOperationsByResourceTypeMap.clear();
                        }
                    });
                }
            });
        }
    }

    /**
     * Executes all the history operations in bulk
     * @param {string} base_version
     * @param {FhirRequestInfo} requestInfo
     * @returns {Promise<void>}
     */
    async executeHistoryAsync({ requestInfo, base_version }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        const requestId = requestInfo.requestId;
        const historyOperationsByResourceTypeMap = this.getHistoryOperationsByResourceTypeMap({ requestId });
        if (historyOperationsByResourceTypeMap.size > 0) {
            await async.map(
                historyOperationsByResourceTypeMap.entries(),
                async (x) =>
                    await this.performBulkForResourceTypeWithMapEntryAsync({
                        requestInfo,
                        mapEntry: x,
                        base_version,
                        useHistoryCollection: true
                    })
            );
            historyOperationsByResourceTypeMap.clear();
        }
    }

    /**
     * Performs bulk operations
     * @param {FhirRequestInfo} requestInfo
     * @param {[string, BulkInsertUpdateEntry[]]} mapEntry
     * @param {string} base_version
     * @param {boolean|null} useHistoryCollection
     * @param {boolean} maintainOrder
     * @param {boolean} isAccessLogOperation
     * @param {boolean} [retryOnPoolWaitTimeout] retry a bulk write that hit a pool checkout timeout (post-request writes only)
     * @returns {Promise<BulkWriteExecutionResult>}
     */
    async performBulkForResourceTypeWithMapEntryAsync({
        base_version,
        requestInfo,
        mapEntry,
        useHistoryCollection,
        maintainOrder = true,
        isAccessLogOperation = false,
        retryOnPoolWaitTimeout = false
    }) {
        try {
            const [/** @type {string} */ resourceType, /** @type {BulkInsertUpdateEntry[]} */ operations] = mapEntry;

            return await this.performBulkForResourceTypeAsync({
                requestInfo,
                resourceType,
                base_version,
                useHistoryCollection,
                operations,
                maintainOrder,
                isAccessLogOperation,
                retryOnPoolWaitTimeout
            });
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Run bulk operations for collection of resourceType.
     * Delegates to the first matching BulkWriteExecutor, after the date fields of every operation's
     * resource are turned into Dates in place (access log operations are not FHIR resources and are
     * left as they are).
     * @param {string} base_version
     * @param {FhirRequestInfo} requestInfo
     * @param {string} resourceType
     * @param {boolean|null} useHistoryCollection
     * @param {BulkInsertUpdateEntry[]} operations
     * @param {boolean} maintainOrder
     * @param {boolean} isAccessLogOperation
     * @param {boolean} [retryOnPoolWaitTimeout] retry a bulk write that hit a pool checkout timeout (post-request writes only)
     * @returns {Promise<BulkWriteExecutionResult>}
     */
    async performBulkForResourceTypeAsync ({
        resourceType,
        base_version,
        useHistoryCollection,
        operations,
        requestInfo,
        maintainOrder = true,
        isAccessLogOperation = false,
        retryOnPoolWaitTimeout = false
    }) {
        const executor = this.bulkWriteExecutors.find(e => e.canHandle(resourceType));
        if (!executor) {
            const available = this.bulkWriteExecutors
                .map(e => e.constructor.name)
                .join(', ') || 'none';
            throw new Error(
                `No BulkWriteExecutor registered for resourceType=${resourceType}. Available: ${available}`
            );
        }
        if (!isAccessLogOperation && !useHistoryCollection) {
            this.serializeDatesForStorage(operations);
        }
        // Kafka-only history: produce first and write to MongoDB only what Kafka did not accept, so a
        // Kafka outage loses no history. The producer never throws.
        const mongoHistoryDisabled = useHistoryCollection === true && !!this.historyKafkaProducer &&
            this.historyKafkaProducer.isMongoWriteDisabledFor(resourceType);
        let operationsToWrite = operations;
        if (mongoHistoryDisabled) {
            operationsToWrite = await this.historyKafkaProducer.produceWithMongoFallbackAsync({
                resourceType, operations, requestId: requestInfo.requestId
            });
            if (operationsToWrite.length === 0) {
                return { resourceType, mergeResult: undefined, error: null, mergeResultEntries: [] };
            }
        }
        let result;
        try {
            result = await executor.executeBulkAsync({
                resourceType, operations: operationsToWrite, requestInfo, base_version,
                useHistoryCollection, maintainOrder, isAccessLogOperation, retryOnPoolWaitTimeout,
                insertOneHistoryFn: this.insertOneHistoryAsync.bind(this)
            });
        } catch (e) {
            if (mongoHistoryDisabled) {
                this._recordFallbackWriteFailed({
                    resourceType, requestId: requestInfo.requestId, operationsToWrite, error: e
                });
            }
            throw e;
        }
        // The executor returns (does not throw) a document-size rejection, which also loses the history.
        if (mongoHistoryDisabled && result?.error) {
            this._recordFallbackWriteFailed({
                resourceType, requestId: requestInfo.requestId, operationsToWrite, error: result.error
            });
        }
        return result;
    }

    /**
     * Turns the date fields of each operation's resource into Dates, in place, with the write
     * serializer in the date form. Not called for history operations: a history document holds a
     * copy of a resource that was already converted when it was written, or of a stored document.
     * @param {BulkInsertUpdateEntry[]} operations
     * @returns {void}
     */
    serializeDatesForStorage (operations) {
        for (const operation of operations) {
            FhirResourceWriteSerializer.serialize({
                obj: operation.resource,
                context: STORAGE_DATES_SERIALIZE_CONTEXT
            });
        }
    }

    /**
     * Records history documents lost because the Kafka-only fallback write to MongoDB failed.
     * Counts the documents not written (the whole batch unless the driver reports how many were inserted).
     * Logs the resource type, count, request id and reason only: no ids or payloads.
     * @param {Object} params
     * @param {string} params.resourceType
     * @param {string} params.requestId
     * @param {BulkInsertUpdateEntry[]} params.operationsToWrite
     * @param {Error} params.error
     * @private
     */
    _recordFallbackWriteFailed ({ resourceType, requestId, operationsToWrite, error }) {
        const inserted = error?.result?.insertedCount ?? error?.error?.result?.insertedCount;
        const count = Number.isInteger(inserted) && inserted >= 0 && inserted < operationsToWrite.length
            ? operationsToWrite.length - inserted
            : operationsToWrite.length;
        metrics.recordHistoryMongoFallbackFailed(resourceType, count, FALLBACK_WRITE_FAILED_REASON);
        logError('FastDatabaseBulkInserter: history lost, Kafka produce and MongoDB fallback write both failed', {
            resourceType, count, requestId, reason: FALLBACK_WRITE_FAILED_REASON
        });
    }

    /**
     * Gets list of pending inserts for this resourceType
     * @param {string} requestId
     * @param {string} resourceType
     * @returns {BulkInsertUpdateEntry[]}
     */
    getPendingInsertsWithUniqueId({ requestId, resourceType }) {
        /**
         * @type {BulkInsertUpdateEntry[]|undefined}
         */
        const operationsByResourceType = this.getOperationsByResourceTypeMap({ requestId }).get(resourceType);
        return operationsByResourceType
            ? operationsByResourceType.filter((operation) => operation.operationType === 'insertUniqueId')
            : [];
    }

    /**
     * Gets list of pending updates for this resourceType
     * @param {string} requestId
     * @param {string} resourceType
     * @returns {BulkInsertUpdateEntry[]}
     */
    getPendingUpdates({ requestId, resourceType }) {
        /**
         * @type {BulkInsertUpdateEntry[]|undefined}
         */
        const operationsByResourceType = this.getOperationsByResourceTypeMap({ requestId }).get(resourceType);
        return operationsByResourceType
            ? operationsByResourceType.filter((operation) => operation.isUpdateOperation)
            : [];
    }

}

module.exports = {
    FastDatabaseBulkInserter
};
