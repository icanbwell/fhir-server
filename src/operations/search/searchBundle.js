const { MongoError } = require('../../utils/mongoErrors');
const { logDebug } = require('../common/logging');
const { isTrue } = require('../../utils/isTrue');
const { mongoQueryAndOptionsStringify } = require('../../utils/mongoQueryStringify');
const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { SearchManager } = require('./searchManager');
const { PatientScopeManager } = require('../security/patientScopeManager');
const { ResourceLocatorFactory } = require('../common/resourceLocatorFactory');
const { AuditLogger } = require('../../utils/auditLogger');
const { FhirLoggingManager } = require('../common/fhirLoggingManager');
const { ScopesValidator } = require('../security/scopesValidator');
const { BundleManager } = require('../common/bundleManager');
const { ConfigManager } = require('../../utils/configManager');
const { ParsedArgs } = require('../query/parsedArgs');
const { QueryItem } = require('../graph/queryItem');
const { PostRequestProcessor } = require('../../utils/postRequestProcessor');
const { OPERATIONS: { READ } } = require('../../constants');
const { ResourceLocator } = require('../common/resourceLocator');
const { resourceReferenceUpdater } = require('../../utils/resourceUpdater');
const { enrichReferenceExtension } = require('../../fhir/serializers/4_0_0/custom_utils/referenceEnricher');

class SearchBundleOperation {
    /**
     * constructor
     * @param {SearchManager} searchManager
     * @param {ResourceLocatorFactory} resourceLocatorFactory
     * @param {AuditLogger} auditLogger
     * @param {FhirLoggingManager} fhirLoggingManager
     * @param {ScopesValidator} scopesValidator
     * @param {BundleManager} bundleManager
     * @param {ConfigManager} configManager
     * @param {PostRequestProcessor} postRequestProcessor
     * @param {PatientScopeManager} patientScopeManager
     */
    constructor (
        {
            searchManager,
            resourceLocatorFactory,
            auditLogger,
            fhirLoggingManager,
            scopesValidator,
            bundleManager,
            configManager,
            postRequestProcessor,
            patientScopeManager
        }
    ) {
        /**
         * @type {SearchManager}
         */
        this.searchManager = searchManager;
        assertTypeEquals(searchManager, SearchManager);

        /**
         * @type {ResourceLocatorFactory}
         */
        this.resourceLocatorFactory = resourceLocatorFactory;
        assertTypeEquals(resourceLocatorFactory, ResourceLocatorFactory);

        /**
         * @type {AuditLogger}
         */
        this.auditLogger = auditLogger;
        assertTypeEquals(auditLogger, AuditLogger);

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
         * @type {BundleManager}
         */
        this.bundleManager = bundleManager;
        assertTypeEquals(bundleManager, BundleManager);

        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        /**
         * @type {PostRequestProcessor}
         */
        this.postRequestProcessor = postRequestProcessor;
        assertTypeEquals(postRequestProcessor, PostRequestProcessor);

        /**
         * @type {PatientScopeManager}
         */
        this.patientScopeManager = patientScopeManager;
        assertTypeEquals(patientScopeManager, PatientScopeManager);
    }

    /**
     * does a FHIR Search
     * @param {Object} options
     * @param {FhirRequestInfo} options.requestInfo
     * @param {ParsedArgs} options.parsedArgs
     * @param {string} options.resourceType
     * @param {boolean} options.useAggregationPipeline
     * @param {'READ'|'WRITE'|'DELETE'|null} [options.parentOperationType] - If this search is being called from another operation (e.g. GraphQL)
     * pass the parent operation type here
     * @return {Promise<Bundle>} array of resources or a bundle
     */
    async searchBundleAsync (
        { requestInfo, parsedArgs, resourceType, useAggregationPipeline, parentOperationType }
    ) {
        assertIsValid(requestInfo !== undefined);
        assertIsValid(resourceType !== undefined);
        assertTypeEquals(parsedArgs, ParsedArgs);
        const currentOperationName = 'search';
        const extraInfo = {
            currentOperationName,
            headers: requestInfo.headers
        };
        /**
         * @type {number}
         */
        const startTime = Date.now();
        const {
            /** @type {string | null} */
            user,
            /** @type {string | null} */
            scope,
            /** @type {string | null} */
            originalUrl: url,
            /** @type {string} */
            personIdFromJwtToken,
            /** @type {boolean} */
            isUser,
            /** @type {string | null} */
            protocol,
            /** @type {string | null} */
            host,
            /**
             * @type {string}
             */
            requestId,
            /** @type {import('../../utils/fhirRequestInfo').JwtActor|null} */
            actor,
            /** @type {string|null} */
            userType,
            /** @type {string | undefined} */
            externalReqUrlPrefix
        } = requestInfo;

        // _explain/_debug/_setIndexHint expose Mongo query plans, collection internals, and
        // let the caller pick the query's index; only an admin-scoped caller may use them.
        if (
            (parsedArgs._explain || parsedArgs._debug || parsedArgs._setIndexHint) &&
            !this.scopesValidator.isAdminScope({ scope })
        ) {
            parsedArgs._explain = undefined;
            parsedArgs._debug = undefined;
            parsedArgs._setIndexHint = undefined;
        }

        assertIsValid(requestId, 'requestId is null');
        const accessRequested = parsedArgs.isRequestById() ? 'r' : 's';
        await this.scopesValidator.verifyHasValidScopesAsync({
            requestInfo,
            parsedArgs,
            resourceType,
            startTime,
            action: currentOperationName,
            accessRequested
        });

        /**
         * @type {boolean}
         */
        const useAccessIndex = (this.configManager.useAccessIndex || isTrue(parsedArgs._useAccessIndex));

        const { /** @type {string} **/base_version } = parsedArgs;

        /** @type {import('mongodb').Document}**/
        let query = {};
        /** @type {Set} **/
        let columns;
        /** @type {{must: object[]}|null} **/
        let atlasSearchCompound = null;
        /** @type {import('../../queryRewriters/rewriters/queryRewriter').AdditionalRewriteQuery[]} **/
        let additionalRewriteQueries = [];

        // check if required filters for AuditEvent are passed
        if (resourceType === 'AuditEvent') {
            this.searchManager.validateAuditEventQueryParameters(parsedArgs);
        }

        const applyUserTypeBasedFiltering = !parentOperationType || parentOperationType === READ;

        try {
            ({
                /** @type {import('mongodb').Document}**/
                query,
                /** @type {Set} **/
                columns,
                atlasSearchCompound,
                additionalRewriteQueries
            } = await this.searchManager.constructQueryAsync(
                {
                    user,
                    scope,
                    isUser,
                    resourceType,
                    useAccessIndex,
                    personIdFromJwtToken,
                    parsedArgs,
                    operation: READ,
                    accessRequested,
                    ...(applyUserTypeBasedFiltering ? { userType, actor } : {})
                }));
        } catch (e) {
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
        /**
         * @type {import('mongodb').FindOneOptions}
         */
        const options = {};

        // Query our collection for this observation
        /**
         * @type {number}
         */
        const maxMongoTimeMS = this.configManager.mongoTimeout;
        /**
         * @type {ResourceLocator}
         */
        const resourceLocator = this.resourceLocatorFactory.createResourceLocator(
            { resourceType, base_version });
        /**
         * @type {string}
         */
        const collectionName = resourceLocator.getCollectionName();
        try {
            /** @type {GetCursorResult} **/
            const __ret = await this.searchManager.getCursorForQueryAsync(
                {
                    resourceType,
                    base_version,
                    columns,
                    options,
                    query,
                    maxMongoTimeMS,
                    user,
                    isStreaming: false,
                    useAccessIndex,
                    parsedArgs,
                    useAggregationPipeline,
                    extraInfo,
                    atlasSearchCompound
                });
            /**
             * @type {Set}
             */
            columns = __ret.columns;
            /**
             * @type {QueryItem|QueryItem[]}
             */
            const originalQuery = __ret.originalQuery;
            /**
             * @type {import('mongodb').FindOneOptions[]}
             */
            const originalOptions = __ret.originalOptions;
            /**
             * @type {Resource[]}
             */
            let resources = __ret.resources;
            /**
             * @type {number | null}
             */
            const total_count = __ret.total_count;
            /**
             * @type {string | null}
             */
            const indexHint = __ret.indexHint;
            /**
             * @type {Number}
             */
            const cursorBatchSize = __ret.cursorBatchSize;
            /**
             * @type {import('../../dataLayer/databaseCursor').DatabaseCursor}
             */
            const cursor = __ret.cursor;

            /**
             * @type {string[]}
             */
            const allCollectionsToSearch = cursor ? [cursor.getCollection()] : [];

            /**
             * @type {import('mongodb').Document[]}
             */
            const explanations = (cursor && !useAggregationPipeline && (parsedArgs._explain || parsedArgs._debug || process.env.LOGLEVEL === 'DEBUG')) ? await cursor.explainAsync() : [];
            if (cursor && parsedArgs._explain) {
                // if explain is requested then don't return any results
                cursor.setEmpty();
            }
            // process results
            if (cursor) {
                logDebug('', {
                    user,
                    args: {
                        query:
                            mongoQueryAndOptionsStringify(
                                { query: originalQuery, options: originalOptions })
                    }
                });
                resources = await this.searchManager.readResourcesFromCursorAsync(
                    {
                        cursor,
                        user,
                        parsedArgs,
                        resourceType,
                        enrichmentContext: {
                            userType,
                            actor: requestInfo.actor,
                            viewControlExcludeMap: parsedArgs.viewControlExcludeMap,
                            patientScopeIds: await this.patientScopeManager.getPatientScopeIdsForRequestAsync({
                                base_version, requestInfo
                            })
                        }
                    }
                );

                if (resources.length > 0 && resourceType !== 'AuditEvent') {
                    // capture UUIDs eagerly before serialization can mutate plain objects
                    const resourceUuids = resources.map((r) => r._uuid);
                    this.postRequestProcessor.add({
                        requestId,
                        fnTask: async () => {
                            // https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop#partitioning
                            // calling in setImmediate to process it in next iteration of event loop
                            // to prevent logging audit entry in MicroTask just after graphql request
                            setImmediate(async () => {
                                // log access to audit logs
                                await this.auditLogger.logAuditEntryAsync({
                                    requestInfo,
                                    base_version,
                                    resourceType,
                                    operation: 'read',
                                    args: parsedArgs.getRawArgs(),
                                    ids: resourceUuids
                                });
                            });
                        }
                    });
                }
            }

            await Promise.all(resources.map(resource => resourceReferenceUpdater(resource, (reference) => {
                enrichReferenceExtension(reference);
                return reference;
            })));

            // NOTE: attachment (GridFS) and base64 (S3) payloads are already rehydrated per
            // resource inside MongoReadableStream (see readResourcesFromCursorAsync ->
            // mongoStreamReader), which is the single authoritative RETRIEVE site for this path.

            /**
             * @type {number}
             */
            const stopTime = Date.now();

            /**
             * id of last resource in the list it can be either _uuid or id depending on DEFAULT_SORT_ID passed
             * @type {?string}
             */
            const defaultSortId = this.configManager.defaultSortId;
            const last_id = resources.length > 0 ? resources[resources.length - 1][defaultSortId] : null;
            /**
             * @type {Bundle}
             */
            const bundle = this.bundleManager.createRawBundle(
                {
                    type: 'searchset',
                    requestId: requestInfo.userRequestId,
                    originalUrl: url,
                    host,
                    protocol,
                    last_id,
                    resources,
                    base_version,
                    total_count,
                    originalQuery,
                    originalOptions,
                    columns,
                    stopTime,
                    startTime,
                    indexHint,
                    cursorBatchSize,
                    user,
                    explanations,
                    allCollectionsToSearch,
                    additionalRewriteQueries,
                    parsedArgs,
                    externalReqUrlPrefix
                }
            );
            await this.fhirLoggingManager.logOperationSuccessAsync({
                requestInfo,
                args: parsedArgs.getRawArgs(),
                resourceType,
                startTime,
                action: currentOperationName
            });
            return bundle;
        } catch (e) {
            await this.fhirLoggingManager.logOperationFailureAsync({
                requestInfo,
                args: parsedArgs.getRawArgs(),
                resourceType,
                startTime,
                action: currentOperationName,
                error: e
            });
            throw new MongoError(requestId, e.message, e, collectionName, query, (Date.now() - startTime), options);
        }
    }
}

module.exports = {
    SearchBundleOperation
};
