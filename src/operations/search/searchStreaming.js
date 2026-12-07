const { MongoError } = require('../../utils/mongoErrors');
const { isTrue } = require('../../utils/isTrue');
const { fhirContentTypes, hasNdJsonContentType } = require('../../utils/contentTypes');
const { assertTypeEquals } = require('../../utils/assertType');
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
const { FhirResourceSerializer } = require('../../fhir/fhirResourceSerializer');
const BundleSerializer = require('../../fhir/serializers/4_0_0/resources/bundle');
const { PostRequestProcessor } = require('../../utils/postRequestProcessor');
const { READ } = require('../../constants').OPERATIONS;

class SearchStreamingOperation {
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
     * @param {import('../../utils/fhirRequestInfo').FhirRequestInfo} options.requestInfo
     * @param {import('express').Response} options.res
     * @param {ParsedArgs} options.parsedArgs
     * @param {string} options.resourceType
     * @return {Promise<Resource[] | {entry:{resource: Resource}[]}>} array of resources or a bundle
     */
    async searchStreamingAsync (
        { requestInfo, res, parsedArgs, resourceType }) {
        assertTypeEquals(parsedArgs, ParsedArgs);
        const currentOperationName = 'searchStreaming';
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
            userType,
            /** @type {string | null} */
            scope,
            /** @type {string | null} */
            originalUrl,
            /** @type {string | null} */
            protocol,
            /** @type {string | null} */
            host,
            /** @type {string} */
            personIdFromJwtToken,
            /** @type {boolean} */
            isUser,
            /** @type {string} */
            requestId,
            /** @type {string} */
            userRequestId,
            /** @type {import('../../utils/fhirRequestInfo').JwtActor|null} */
            actor,
            /** @type {string} */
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

        const accessRequested = parsedArgs.isRequestById() ? 'r' : 's';
        await this.scopesValidator.verifyHasValidScopesAsync(
            {
                requestInfo,
                parsedArgs,
                resourceType,
                startTime,
                action: currentOperationName,
                accessRequested
            }
        );

        /**
         * @type {boolean}
         */
        const useAccessIndex = (this.configManager.useAccessIndex || isTrue(parsedArgs._useAccessIndex));

        const { /** @type {string} **/base_version } = parsedArgs;

        /** @type {import('mongodb').Document}**/
        let query = {};
        /** @type {Set} **/
        let columns = new Set();
        /** @type {{must: object[]}|null} **/
        let atlasSearchCompound = null;
        /** @type {import('../../queryRewriters/rewriters/queryRewriter').AdditionalRewriteQuery[]} **/
        let additionalRewriteQueries = [];

        // check if required filters for AuditEvent are passed
        if (resourceType === 'AuditEvent') {
            this.searchManager.validateAuditEventQueryParameters(parsedArgs);
        }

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
                    userType,
                    resourceType,
                    useAccessIndex,
                    personIdFromJwtToken,
                    parsedArgs,
                    operation: READ,
                    accessRequested,
                    actor
                }));
        } catch (e) {
            await this.fhirLoggingManager.logOperationFailureAsync({
                requestInfo,
                args: parsedArgs.getRawArgs(),
                resourceType,
                startTime,
                action: currentOperationName,
                error: e,
                message: `Error in constructing query: ${e.message}`
            });
            throw e;
        }
        /**
         * @type {import('mongodb').FindOneOptions}
         */
        const options = {};

        /**
         * @type {Boolean}
         */
        const isStreaming = true;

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
        let collectionName;
        /**
         * @type {string}
         */
        let databaseName = '';

        try {
            const params = {
                resourceType,
                base_version,
                parsedArgs,
                columns,
                options,
                query,
                maxMongoTimeMS,
                user,
                isStreaming,
                useAccessIndex,
                extraInfo,
                atlasSearchCompound
            };
            /** @type {GetCursorResult} **/
            const __ret = await this.searchManager.getCursorForQueryAsync({
                ...params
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
            const resources = __ret.resources;
            /**
             * @type {number | null}
             */
            const total_count = __ret.total_count;
            /**
             * @type {string | null}
             */
            const indexHint = __ret.indexHint;
            /**
             * @type {number}
             */
            const cursorBatchSize = __ret.cursorBatchSize;
            /**
             * @type {DatabaseCursor}
             */
            const cursor = __ret.cursor;

            /**
             * @type {number}
             */
            const stopTime = Date.now();

            /**
             * @type {boolean}
             */
            const useNdJson = hasNdJsonContentType(requestInfo.accept);

            /**
             * @type {string[]}
             */
            let resourceIds = [];

            /**
             * @type {import('mongodb').Document[]}
             */
            const explanations = (cursor && (parsedArgs._explain || parsedArgs._debug || process.env.LOGLEVEL === 'DEBUG'))
                ? (await cursor.explainAsync()) : [];
            if (cursor && parsedArgs._explain) {
                // if explain is requested then don't return any results
                cursor.setEmpty();
            }

            collectionName = cursor ? cursor.getCollection() : null;
            databaseName = cursor ? cursor.getDatabase() : null;
            /**
             * @type {string[]}
             */
            const allCollectionsToSearch = cursor ? [cursor.getCollection()] : [];

            if (cursor !== null) {
                /**
                 * @type {Resource[]}
                 */
                const resources1 = [];
                const defaultSortId = this.configManager.defaultSortId;
                /**
                 * bundle
                 * @param {string|null} last_id
                 * @param {number} stopTime1
                 * @return {Bundle}
                 */
                const fnBundle = (last_id, stopTime1) => this.bundleManager.createRawBundle(
                    {
                        type: 'searchset',
                        requestId: requestInfo.userRequestId,
                        originalUrl,
                        host,
                        protocol,
                        last_id,
                        resources: resources1,
                        base_version,
                        total_count,
                        originalQuery: new QueryItem(
                            {
                                query,
                                resourceType,
                                collectionName
                            }
                        ),
                        databaseName,
                        originalOptions,
                        columns,
                        stopTime: stopTime1,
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
                resourceIds = await this.searchManager.streamResourcesFromCursorAsync(
                    {
                        requestId,
                        cursor,
                        url: originalUrl,
                        fnBundle,
                        res,
                        user,
                        parsedArgs,
                        resourceType,
                        defaultSortId,
                        accepts: requestInfo.accept,
                        params,
                        enrichmentContext: {
                            userType: requestInfo.userType,
                            actor: requestInfo.actor,
                            viewControlExcludeMap: parsedArgs.viewControlExcludeMap,
                            patientScopeIds: await this.patientScopeManager.getPatientScopeIdsForRequestAsync({
                                base_version, requestInfo
                            })
                        }
                    });

                if (resourceIds.length > 0 && resourceType !== 'AuditEvent') {
                    this.postRequestProcessor.add({
                        requestId,
                        fnTask: async () => {
                            // log access to audit logs
                            await this.auditLogger.logAuditEntryAsync(
                                {
                                    requestInfo,
                                    base_version,
                                    resourceType,
                                    operation: 'read',
                                    args: parsedArgs.getRawArgs(),
                                    ids: resourceIds
                                }
                            );
                        }
                    });
                }
            } else { // no records found
                if (useNdJson) {
                    if (requestId && !res.headersSent) {
                        res.setHeader('X-Request-ID', String(userRequestId));
                    }
                    // empty response
                    res.type(fhirContentTypes.ndJson);
                    res.status(200).end();
                } else {
                    // return empty bundle
                    if (this.configManager.enableReturnBundle || parsedArgs._bundle) {
                        /**
                         * @type {Bundle}
                         */
                        const bundle = this.bundleManager.createRawBundle(
                            {
                                type: 'searchset',
                                requestId: requestInfo.requestId,
                                originalUrl,
                                host,
                                protocol,
                                last_id: null,
                                resources,
                                base_version,
                                total_count,
                                originalQuery,
                                databaseName,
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
                                parsedArgs
                            }
                        );
                        if (requestId && !res.headersSent) {
                            res.setHeader('X-Request-ID', String(userRequestId));
                        }
                        // noinspection JSUnresolvedFunction
                        res.type(fhirContentTypes.fhirJson).json(FhirResourceSerializer.serialize(bundle, BundleSerializer));
                    } else {
                        if (requestId && !res.headersSent) {
                            res.setHeader('X-Request-ID', String(userRequestId));
                        }
                        res.type(fhirContentTypes.fhirJson).json([]);
                    }
                }
            }
            await this.fhirLoggingManager.logOperationSuccessAsync({
                requestInfo,
                args: parsedArgs.getRawArgs(),
                resourceType,
                startTime,
                action: currentOperationName
            });
        } catch (e) {
            /**
             * @type {string}
             */
            collectionName = collectionName || resourceLocator.getCollectionName();
            await this.fhirLoggingManager.logOperationFailureAsync({
                requestInfo,
                args: parsedArgs.getRawArgs(),
                resourceType,
                startTime,
                action: currentOperationName,
                error: e,
                message: `Error in streaming resources: ${e.message}`
            });
            throw new MongoError(requestId, e.message, e, collectionName, query, (Date.now() - startTime), options);
        }
    }
}

module.exports = {
    SearchStreamingOperation
};
