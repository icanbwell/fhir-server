const httpContext = require('express-http-context');
const { parse, Kind, OperationTypeNode } = require('graphql');
const { Mutex } = require('async-mutex');
const os = require('os');

const { ACCESS_LOGS_COLLECTION_NAME, REQUEST_ID_TYPE } = require('../constants');
const { assertTypeEquals } = require('./assertType');
const { FhirOperationsManager } = require('../operations/fhirOperationsManager');
const { get_all_args } = require('../operations/common/get_all_args');
const { getCircularReplacer } = require('./getCircularReplacer');
const { truncateUtf8 } = require('./truncateUtf8');
const { getAuthTokenLogMetadata } = require('./authTokenLogMetadata');
const {
    OPERATIONS: { READ, WRITE }
} = require('../constants');
const { logInfo, logError, logDebug } = require('../operations/common/logging');
const { FastDatabaseBulkInserter } = require('../dataLayer/fastDatabaseBulkInserter');
const { AccessLogClickHouseWriter } = require('./accessLogClickHouseWriter');
const { buildBulkWriteRequestContext } = require('../dataLayer/bulkWriteRequestContext');
const mutex = new Mutex();
const GRAPHQL_ENDPOINT_NAMES = new Set(['$graphql', '$graphqlv2']);

class AccessLogger {
    /**
     * constructor
     * @typedef {Object} params
     * @property {FhirOperationsManager} fhirOperationsManager
     * @property {string} base_version
     * @property {string|null} imageVersion
     * @property {ConfigManager} configManager
     * @property {FastDatabaseBulkInserter} databaseBulkInserter
     * @property {AccessLogClickHouseWriter|null} [accessLogClickHouseWriter]
     *
     * @param {params}
     */
    constructor({
        fhirOperationsManager,
        base_version = '4_0_0',
        imageVersion,
        configManager,
        databaseBulkInserter,
        accessLogClickHouseWriter = null
    }) {
        /**
         * @type {FhirOperationsManager}
         */
        this.fhirOperationsManager = fhirOperationsManager;
        assertTypeEquals(fhirOperationsManager, FhirOperationsManager);
        /**
         * @type {string}
         */
        this.base_version = base_version;
        /**
         * @type {string|null}
         */
        this.imageVersion = String(imageVersion);
        /**
         * @type {string|null}
         */
        this.hostname = os.hostname() ? String(os.hostname()) : null;
        /**
         * @type {FastDatabaseBulkInserter}
         */
        this.databaseBulkInserter = databaseBulkInserter;
        assertTypeEquals(databaseBulkInserter, FastDatabaseBulkInserter);
        /**
         * @type {AccessLogClickHouseWriter|null}
         */
        this.accessLogClickHouseWriter = accessLogClickHouseWriter;
        if (accessLogClickHouseWriter) {
            assertTypeEquals(accessLogClickHouseWriter, AccessLogClickHouseWriter);
        }
        /**
         * @type {object[]}
         */
        this.queue = [];

        this.enableAccessLogs = configManager.enableAccessLogs;
        this.accessLogResultLimit = configManager.accessLogResultLimit;
        this.accessLogRequestBodyLimit = configManager.accessLogRequestBodyLimit;

        this.clickHouseEnabled = configManager.enableAccessLogsClickHouse && this.accessLogClickHouseWriter;
        this.mongoEnabled = configManager.enableAccessLogsMongoDB;
    }

    /**
     * Name of the GraphQL endpoint a request came in on ('$graphql' or '$graphqlv2').
     * Used when a GraphQL request resolved no single resource type (federation _entities calls,
     * validation errors, mutations), so req.resourceType was never set. Taken from the mount path
     * (req.baseUrl), not the request path, so a sub-path such as /4_0_0/$graphqlv2/Patient is still
     * recorded as the endpoint and a client can never choose the stored value. Anything other than
     * the two known endpoint names yields undefined.
     * @param {Request} req
     * @return {string|undefined}
     */
    static graphQLEndpointName(req) {
        const mountName = (req.baseUrl || '').split('/').filter(Boolean).pop();
        return GRAPHQL_ENDPOINT_NAMES.has(mountName) ? mountName : undefined;
    }

    /**
     * Whether a GraphQL request may write. A document that contains a mutation is a write. A
     * request without query text (an Apollo automatic-persisted-query hash, whose text the logger
     * never sees) is conservatively counted as a write, so an audit never undercounts writes.
     * A document that does not parse never executes, so it is a read.
     * @param {Request} req
     * @return {boolean}
     */
    static isGraphQLWrite(req) {
        const query = req.body?.query;
        if (typeof query !== 'string') {
            return true;
        }
        try {
            return parse(query).definitions.some(
                (d) => d.kind === Kind.OPERATION_DEFINITION && d.operation === OperationTypeNode.MUTATION
            );
        } catch {
            return false;
        }
    }

    /**
     * Logs a FHIR operation
     * @typedef {Object} logAccessLogAsyncParams
     * @property {Request} req
     * @property {number} statusCode
     * @property {number|null} startTime
     * @property {number|null|undefined} [stopTime]
     * @property {string|undefined} [query]
     * @property {object[]} [operationResult]
     * @property {string|undefined} [streamRequestBody]
     * @property {boolean} [streamingMerge]
     * @property {string|undefined} [authorizationHeader]
     * @property {boolean} [skipBody] leave the request body out of the entry (metadata, status and operationResult are
     *           still logged; this gates the access log only, not other loggers)
     *
     * @param {logAccessLogAsyncParams}
     */
    async logAccessLogAsync({
        req,
        statusCode,
        startTime,
        stopTime = Date.now(),
        streamRequestBody,
        streamingMerge,
        operationResult,
        authorizationHeader,
        skipBody = false
    }) {
        if (!this.enableAccessLogs) {
            return;
        }
        /**
         * @type {string}
         */
        const resourceType = req.resourceType
            ? req.resourceType
            : req.isGraphQLRoute
              ? AccessLogger.graphQLEndpointName(req)
              : req.url.split('/')[2]?.split('?')[0];
        if (!resourceType && statusCode !== 401) {
            return;
        }
        /**
         * @type {import('./fhirRequestInfo').FhirRequestInfo}
         */
        const requestInfo = this.fhirOperationsManager.getRequestInfo(req);
        const isError = !(statusCode >= 200 && statusCode < 300);

        // Inside the mounted GraphQL routers req.url is stripped to '/', so GraphQL requests are
        // classified by route: a write if the document contains a mutation or its text is unknown.
        const operation = req.isGraphQLRoute
            ? AccessLogger.isGraphQLWrite(req)
                ? WRITE
                : READ
            : req.method === 'GET'
              ? READ
              : req.method === 'POST' && req.url.includes('$graph')
                ? READ
                : WRITE;

        // Fetching detail
        const details = {
            version: this.imageVersion,
            host: this.hostname
        };

        // Args parsing requires a resourceType; on a 401 the URL may not carry one (e.g. /$graphql).
        //
        // Deliberately does NOT call fhirOperationsManager.getParsedArgsAsync() here: that runs
        // the full query-rewriter pipeline (proxy-patient expansion, reference rewriting, etc.),
        // which is meant for the real request, not a post-hoc logging pass over one that has
        // already fully completed. Doing so once caused two production bugs -- an
        // assertion crash (PersonToPatientIdsExpander.getPatientProxyIdsAsync requires a
        // requestInfo the rewriters here had no legitimate one to give) and, once that was
        // "fixed" by passing requestInfo through, a permanent memory leak (PatientProxyQueryRewriter's
        // writeProaSafeCache recreating a RequestSpecificCache entry for a requestId the real
        // handler had already cleared, which nothing would ever clear again). Logging the raw,
        // unrewritten args below avoids the entire rewriter pipeline -- and its side effects --
        // for this logging-only pass.
        if (resourceType) {
            let combined_args = get_all_args(req, req.sanitized_args);
            if (!skipBody) {
                // Parameters and form bodies carry values that parseParametersFromBody copies into the
                // args; a request that keeps its body out of the log must not log them either.
                combined_args = this.fhirOperationsManager.parseParametersFromBody({ req, combined_args });
            }

            const params = {};
            Object.entries(combined_args)
                // 'handling' is a request-processing hint get_all_args() always injects (defaulted
                // to lenient when the caller doesn't set it), not a real search parameter --
                // r4ArgsParser.parseArgs() consumes and deletes it the same way before building
                // parsedArgItems, so it never appeared in the old getParsedArgsAsync()-derived params
                .filter(([k, _]) => !['resource', 'base_version', 'handling'].includes(k))
                .forEach(([k, v]) => {
                    params[k] = !v || typeof v === 'string' ? v : JSON.stringify(v, getCircularReplacer());
                });
            if (Object.keys(params).length > 0) {
                details['params'] = params;
            }
        }

        if (requestInfo.contentTypeFromHeader) {
            details['contentType'] = requestInfo.contentTypeFromHeader.type;
        }

        if (requestInfo.accept) {
            details['accept'] = Array.isArray(requestInfo.accept) ? requestInfo.accept.join(',') : requestInfo.accept;
        }

        if (req.headers['origin-service']) {
            details['originService'] = req.headers['origin-service'];
        }

        const authTokenMetadata = getAuthTokenLogMetadata(authorizationHeader);
        if (authTokenMetadata) {
            // never log the credential: only the scheme and unverified iss/aud/client id/exp/kid
            details['authTokenMetadata'] = JSON.stringify(authTokenMetadata);
        }

        if (operationResult) {
            const resultStr = JSON.stringify(operationResult);
            if (Buffer.byteLength(resultStr) > this.accessLogResultLimit) {
                details['operationResult'] = truncateUtf8(
                    Buffer.from(resultStr),
                    this.accessLogResultLimit
                ).text;
                details['operationResultTruncated'] = 'true';
                logInfo(
                    `AccessLogger: operationResult truncated in access log for request id: ${requestInfo.userRequestId}`
                );
            } else {
                details['operationResult'] = resultStr;
            }
        }

        if (requestInfo.body && !skipBody) {
            // Resolve the body string. Prefer the raw Buffer captured by the
            // express.json verify hook (avoids re-stringifying a parsed object).
            // Falls back to streamRequestBody (ndjson) or a JSON.stringify of
            // requestInfo.body (urlencoded etc.). Track whether truncation
            // happened at the source so the marker is applied uniformly.
            let body;
            let bodyTruncated = false;
            if (streamRequestBody) {
                body = streamRequestBody;
            } else if (Buffer.isBuffer(req.rawBodyBuffer)) {
                ({ text: body, truncated: bodyTruncated } = truncateUtf8(
                    req.rawBodyBuffer,
                    this.accessLogRequestBodyLimit
                ));
            } else {
                body =
                    typeof requestInfo.body === 'string'
                        ? requestInfo.body
                        : JSON.stringify(requestInfo.body, getCircularReplacer());
            }

            // streamRequestBody / fallback paths haven't been size-checked yet.
            if (!bodyTruncated && Buffer.byteLength(body) > this.accessLogRequestBodyLimit) {
                body = truncateUtf8(Buffer.from(body), this.accessLogRequestBodyLimit).text;
                bodyTruncated = true;
            }

            details['body'] = body;
            if (bodyTruncated) {
                details['bodyTruncated'] = 'true';
                logInfo(`AccessLogger: body truncated in access log for request id: ${requestInfo.userRequestId}`);
            }
        }

        if (streamingMerge) {
            details['streamingMerge'] = 'true';
        }

        // Creating log entry
        const logEntry = {
            timestamp: new Date(),
            outcomeDesc: isError ? 'Error' : 'Success',
            agent: {
                altId:
                    !requestInfo.user || typeof requestInfo.user === 'string'
                        ? requestInfo.user
                        : requestInfo.user.name || requestInfo.user.id,
                networkAddress: requestInfo.remoteIpAddress,
                scopes: requestInfo.scope
            },
            details,
            request: {
                // represents the id that is passed as header or req.id.
                id: httpContext.get(REQUEST_ID_TYPE.USER_REQUEST_ID),
                // represents the server unique requestId and that is used in operations.
                systemGeneratedRequestId: httpContext.get(REQUEST_ID_TYPE.SYSTEM_GENERATED_REQUEST_ID),
                url: requestInfo.originalUrl,
                start: new Date(startTime).toISOString(),
                end: new Date(stopTime).toISOString(),
                resourceType,
                operation,
                duration: stopTime - startTime,
                method: requestInfo.method
            }
        };

        // requestInfo is only consumed by the Mongo flush path. When ClickHouse is
        // the only sink we omit it entirely; otherwise we stash a stripped clone
        // carrying just the four fields the bulk-write chain reads, letting the
        // rest of FhirRequestInfo (headers/body/scopes/user) be GC'd at request end.
        this.queue.push(
            this.mongoEnabled
                ? { doc: logEntry, requestInfo: buildBulkWriteRequestContext(requestInfo) }
                : { doc: logEntry }
        );
    }

    /**
     * Flush
     * @return {Promise<number>} number of entries dispatched to the database (not necessarily persisted successfully)
     */
    async flushAsync() {
        if (this.queue.length === 0) {
            return 0;
        }
        const release = await mutex.acquire();
        let currentQueue = [];
        try {
            currentQueue = this.queue.splice(0, this.queue.length);
        } finally {
            release();
        }

        logDebug(`Flushing ${currentQueue.length} access log entries`, {});

        /**
         * @type {Map<string,import('../dataLayer/bulkInsertUpdateEntry').BulkInsertUpdateEntry>}
         */
        const operationsMap = new Map();
        operationsMap.set(ACCESS_LOGS_COLLECTION_NAME, []);
        const clickHouseAccessLogs = [];

        for (const entry of currentQueue) {
            const { doc } = entry;
            if (this.mongoEnabled) {
                operationsMap.get(ACCESS_LOGS_COLLECTION_NAME).push(
                    this.databaseBulkInserter.getOperationForResourceAsync({
                        doc,
                        operationType: 'insert',
                        operation: {
                            insertOne: {
                                document: doc
                            }
                        },
                        isAccessLogOperation: true
                    })
                );
            }
            if (this.clickHouseEnabled) {
                clickHouseAccessLogs.push(doc);
            }
        }
        if (clickHouseAccessLogs.length > 0) {
            // Writer swallows errors internally; a lost access-log must not break the request cycle.
            await this.accessLogClickHouseWriter.writeBatchAsync(clickHouseAccessLogs);
        }
        if (operationsMap.get(ACCESS_LOGS_COLLECTION_NAME).length > 0) {
            const requestInfo = currentQueue[0].requestInfo;
            /**
             * @type {import('../operations/common/mergeResultEntry').MergeResultEntry[]}
             */
            const mergeResults = await this.databaseBulkInserter.executeAsync({
                requestInfo,
                base_version: this.base_version,
                operationsMap,
                maintainOrder: false,
                isAccessLogOperation: true
            });
            /**
             * @type {import('../operations/common/mergeResultEntry').MergeResultEntry[]}
             */
            const mergeResultErrors = (mergeResults || []).filter((m) => m.issue);
            if (mergeResultErrors.length > 0) {
                logError('Error creating access-log entries', {
                    error: mergeResultErrors,
                    source: 'flushAsync',
                    args: {
                        errors: mergeResultErrors
                    }
                });
            }
        }

        return currentQueue.length;
    }
}

module.exports = {
    AccessLogger
};
