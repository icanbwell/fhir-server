/**
 * This file contains functions to retrieve all related resources of given resource from the database
 */
const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { DatabaseQueryFactory } = require('../../dataLayer/databaseQueryFactory');
const { AuditLogger, sanitizeOutcomeDesc } = require('../../utils/auditLogger');
const { PostRequestProcessor } = require('../../utils/postRequestProcessor');
const { ConfigManager } = require('../../utils/configManager');
const { BundleManager } = require('../common/bundleManager');
const { RethrownError } = require('../../utils/rethrownError');
const { SearchManager } = require('../search/searchManager');
const { ScopesValidator } = require('../security/scopesValidator');
const { PatientScopeManager } = require('../security/patientScopeManager');
const { EnrichmentManager } = require('../../enrich/enrich');
const { R4ArgsParser } = require('../query/r4ArgsParser');
const { ParsedArgs } = require('../query/parsedArgs');
const { VERSIONS } = require('../../middleware/fhir/utils/constants');
const { logError, logInfo, logWarn } = require('../common/logging');
const { ClientDisconnectedError } = require('../../utils/clientDisconnectedError');
const { sliceIntoChunksGenerator, sliceIntoChunks } = require('../../utils/list.util');
const { ResourceIdentifier } = require('../../fhir/resourceIdentifier');
const { DatabaseAttachmentManager } = require('../../dataLayer/databaseAttachmentManager');
const { Base64DataManager } = require('../../dataLayer/base64DataManager');
const { PatientEverythingCacheKeyGenerator } = require('./patientEverythingCachekeyGenerator')
const {
    GRIDFS: { RETRIEVE },
    OPERATIONS: { READ },
    BLOB_OP,
    SUBSCRIPTION_RESOURCE_TYPES,
    SUBSCRIPTION_RESOURCES_REFERENCE_FIELDS,
    SUBSCRIPTION_RESOURCES_REFERENCE_KEY_MAP,
    PATIENT_REFERENCE_PREFIX,
    PERSON_REFERENCE_PREFIX,
    SUBSCRIPTION_RESOURCES_REFERENCE_SYSTEM,
    PERSON_PROXY_PREFIX,
    EVERYTHING_OP_NON_CLINICAL_RESOURCE_DEPTH,
    HTTP_CONTEXT_KEYS,
    REGEX,
    AUTH_USER_TYPES
} = require('../../constants');
const { SearchParametersManager } = require('../../searchParameters/searchParametersManager');
const { EverythingRelatedResourcesMapper } = require('./everythingRelatedResourcesMapper');
const { ProcessMultipleIdsAsyncResult } = require('../common/processMultipleIdsAsyncResult');
const { QueryItem } = require('../graph/queryItem');
const { ResourceProccessedTracker } = require('../../fhir/resourceProcessedTracker');
const { NonClinicalReferencesExtractor } = require('./nonClinicalResourceExtractor');
const { BadRequestError } = require('../../utils/httpErrors');
const { MongoQuerySimplifier } = require('../../utils/mongoQuerySimplifier');
const { FilterById } = require('../query/filters/id');
const { EverythingRelatedResourceManager } = require('./everythingRelatedResourceManager');
const { isUuid } = require('../../utils/uid.util');
const { isTrue } = require('../../utils/isTrue');
const { isFalseWithFallback } = require('../../utils/isFalse');
const deepcopy = require('deepcopy');
const clinicalResources = require('./generated.resource_types.json')['clinicalResources'];
const { CustomTracer } = require('../../utils/customTracer');
const { PatientDataViewControlExclusion } = require('../../utils/patientDataViewControlExclusion');
const { ViewControlSubject } = require('../../utils/viewControlSubject');
const { MongoGroupMemberRepository } = require('../../dataLayer/repositories/mongoGroupMemberRepository');
const { MONGO_GROUP_EXTENDED_FIELD } = require('../../utils/mongoGroupExtendedTag');
const { ResourceMapper, UuidOnlyMapper } = require('./resourceMapper');
const { RedisStreamManager } = require('../../utils/redisStreamManager');
const { RedisManager } = require('../../utils/redisManager');
const { CachedFhirResponseStreamer } = require('../../utils/cachedFhirResponseStreamer');
const httpContext = require('express-http-context');
const { recordOutboundEverything, recordEverythingClientDisconnect } = require('../../utils/metrics');

/**
 * @typedef {import('../../utils/fhirRequestInfo').FhirRequestInfo} FhirRequestInfo
 * @typedef {import('./everythingRelatedResourcesMapper').EverythingRelatedResources} EverythingRelatedResources
 * @typedef {import('../query/parsedArgsItem').ParsedArgsItem}  ParsedArgsItem
 * @typedef {import('../../utils/baseResponseStreamer').BaseResponseStreamer}  BaseResponseStreamer
 *
 * @typedef {Record<string, Set<string>> | null} NestedResourceReferences
 */

/**
 * Escapes a value for safe interpolation into a JSON-template string that will later be
 * passed to JSON.parse(). The customQuery templates in everythingRelatedResourcesMapper.js
 * substitute `{placeholder}` markers that always sit inside an existing JSON string literal
 * (e.g. `"{resourceType}/{_uuid}"`), so this only needs to escape the characters that are
 * significant inside a JSON string (quotes, backslashes, control characters) -- it does not
 * add surrounding quotes, since the template already provides them. Without this, a
 * parent resource field containing `"` or `}` (e.g. an attacker-influenced `_sourceId`
 * set at an earlier create/merge) could break out of the string literal and inject
 * arbitrary structure/operators into the resulting MongoDB query.
 * @param {*} value
 * @return {string}
 */
function escapeForJsonTemplate(value) {
    return JSON.stringify(String(value)).slice(1, -1);
}

/**
 * Marks a promise as handled so that, if the caller exits early (e.g. the client disconnected) before
 * awaiting it, its rejection is not reported as an unhandledRejection (which shuts the process down).
 * The caller still sees the rejection when it awaits the same promise later. Non-disconnect failures
 * are logged (warn) here, once, whether or not the caller ever awaits the promise.
 * @template T
 * @param {Promise<T>} promise
 * @return {Promise<T>}
 */
function markHandled(promise) {
    promise.catch((error) => {
        // a disconnect is expected; log any other failure here so it is never lost, even when the caller
        // leaves before awaiting this promise
        if (!(error instanceof ClientDisconnectedError)) {
            // name, message and code only: a driver error object can carry query values or document fragments
            logWarn('$everything parallel fetch failed', {
                error: { name: error?.name, message: error?.message, code: error?.code }
            });
        }
    });
    return promise;
}

/**
 * @param {Promise[]} promises
 * @return {Promise<*[]>}
 */
async function settleAllOrThrow(promises) {
    const settled = await Promise.allSettled(promises);
    const rejections = settled.filter((s) => s.status === 'rejected');
    if (rejections.length > 0) {
        // a disconnect must not hide a real failure: prefer the first non-disconnect error
        // (the others were already logged by markHandled)
        const primary = rejections.find((r) => !(r.reason instanceof ClientDisconnectedError)) || rejections[0];
        throw primary.reason;
    }
    return settled.map((s) => s.value);
}

/**
 * @param {*[]} target
 * @param {*[]|undefined} [source]
 */
function pushAll(target, source) {
    if (!source) {
        return;
    }
    for (const item of source) {
        target.push(item);
    }
}

/**
 * Splits the ids of a $everything request into batches of `chunkSize`, without starting a batch
 * with the proxy-patient id (`person.<id>`) of a Person whose Patients are in the previous batch.
 *
 * The ids are the linked Patient ids of each Person followed by that Person's proxy id. Consent is
 * resolved per batch: a proxy-patient id is only admitted into the consented branch when its batch
 * also holds a real Patient of that Person. A proxy id that starts a batch right after a real
 * Patient id has lost its own Person's Patients to the previous batch (and may sit next to another
 * Person's Patients), so the proxy-referenced resources of a consenting client would be dropped.
 * That one proxy id is therefore moved to the end of the previous batch, which makes the previous
 * batch one id larger than `chunkSize`. A proxy id that follows another proxy id belongs to a
 * Person with no linked Patients, so there is nothing to consent to and nothing is moved: a run of
 * such ids keeps batches of `chunkSize`.
 * @param {string[]} ids
 * @param {number} chunkSize
 * @returns {string[][]} batches of at most `chunkSize + 1` ids
 */
function getEverythingIdChunks(ids, chunkSize) {
    const chunks = sliceIntoChunks(ids, chunkSize);
    // go backwards so that removing a batch does not shift the batches still to be checked
    for (let index = chunks.length - 1; index > 0; index--) {
        const previousChunk = chunks[index - 1];
        const previousEndsWithPatient =
            !previousChunk[previousChunk.length - 1].startsWith(PERSON_PROXY_PREFIX);
        if (previousEndsWithPatient && chunks[index][0].startsWith(PERSON_PROXY_PREFIX)) {
            previousChunk.push(chunks[index].shift());
            if (chunks[index].length === 0) {
                chunks.splice(index, 1);
            }
        }
    }
    return chunks;
}

/**
 * This class is for $everything operation
 */
class EverythingHelper {
    /**
     * @typedef {Object} EverythingHelperParams
     * @property {DatabaseQueryFactory} databaseQueryFactory
     * @property {ConfigManager} configManager
     * @property {BundleManager} bundleManager
     * @property {SearchManager} searchManager
     * @property {ScopesValidator} scopesValidator
     * @property {EnrichmentManager} enrichmentManager
     * @property {R4ArgsParser} r4ArgsParser
     * @property {DatabaseAttachmentManager} databaseAttachmentManager
     * @property {Base64DataManager} base64DataManager
     * @property {SearchParametersManager} searchParametersManager
     * @property {CustomTracer} customTracer
     * @property {PatientDataViewControlExclusion} patientDataViewControlExclusion
     * @property {MongoGroupMemberRepository} mongoGroupMemberRepository
     * @property {AuditLogger} auditLogger
     * @property {PostRequestProcessor} postRequestProcessor
     * @property {PatientScopeManager} patientScopeManager
     *
     * @param {EverythingHelperParams}
     * @param {RedisStreamManager} redisStreamManager
     * @param {RedisManager} redisManager
     */
    constructor({
        databaseQueryFactory,
        configManager,
        bundleManager,
        searchManager,
        scopesValidator,
        enrichmentManager,
        r4ArgsParser,
        databaseAttachmentManager,
        base64DataManager,
        searchParametersManager,
        everythingRelatedResourceMapper,
        customTracer,
        patientDataViewControlExclusion,
        mongoGroupMemberRepository,
        auditLogger,
        postRequestProcessor,
        redisStreamManager,
        redisManager,
        patientScopeManager
    }) {
        /**
         * @type {DatabaseQueryFactory}
         */
        this.databaseQueryFactory = databaseQueryFactory;
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);

        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        /**
         * @type {BundleManager}
         */
        this.bundleManager = bundleManager;
        assertTypeEquals(bundleManager, BundleManager);

        /**
         * @type {SearchManager}
         */
        this.searchManager = searchManager;
        assertTypeEquals(searchManager, SearchManager);

        /**
         * @type {ScopesValidator}
         */
        this.scopesValidator = scopesValidator;
        assertTypeEquals(scopesValidator, ScopesValidator);

        /**
         * @type {EnrichmentManager}
         */
        this.enrichmentManager = enrichmentManager;
        assertTypeEquals(enrichmentManager, EnrichmentManager);

        /**
         * @type {R4ArgsParser}
         */
        this.r4ArgsParser = r4ArgsParser;
        assertTypeEquals(r4ArgsParser, R4ArgsParser);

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
         * @type {SearchParametersManager}
         */
        this.searchParametersManager = searchParametersManager;
        assertTypeEquals(searchParametersManager, SearchParametersManager);

        /**
         * @type {EverythingRelatedResourcesMapper}
         */
        this.everythingRelatedResourceMapper = everythingRelatedResourceMapper;
        assertTypeEquals(everythingRelatedResourceMapper, EverythingRelatedResourcesMapper);

        /**
         * @type {PatientDataViewControlExclusion}
         * */
        this.patientDataViewControlExclusion = patientDataViewControlExclusion;
        assertTypeEquals(patientDataViewControlExclusion, PatientDataViewControlExclusion);

        /**
         * @type {MongoGroupMemberRepository}
         */
        this.mongoGroupMemberRepository = mongoGroupMemberRepository;
        assertTypeEquals(mongoGroupMemberRepository, MongoGroupMemberRepository);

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
         * @type {string[]}
         */
        this.supportedResources = ["Patient"];


        /**
         * @type {string[]}
         */
        this.relatedResourceNeedingPatientScopeFilter = {
            Patient: ['Subscription', 'SubscriptionTopic', 'SubscriptionStatus', 'Person']
        };


        /**
         * @type {object}
         */
        this.uuidProjection = {
            _uuid: 1,
            _sourceId: 1,
            _sourceAssigningAuthority: 1,
            resourceType: 1
        }

        /**
         * @type {CustomTracer}
        */
        this.customTracer = customTracer;

        /**
         * @type {RedisStreamManager}
         */
        this.redisStreamManager = redisStreamManager;

        /**
         * @type {RedisManager}
         */
        this.redisManager = redisManager;
        assertTypeEquals(redisManager, RedisManager);

        /**
         * @type {PatientScopeManager}
         */
        this.patientScopeManager = patientScopeManager;
        assertTypeEquals(patientScopeManager, PatientScopeManager);
    }

    /**
     * Get original ids from parsedArgs
     * @param {ParsedArgs} parsedArgs
     * @returns {string[]}
     */
    fetchOriginalIdsFromParams(parsedArgs) {
        const idParam = parsedArgs.getOriginal('id') || parsedArgs.getOriginal('_id');
        if (!idParam?.queryParameterValue?.value) {
            return [];
        }
        const id = idParam.queryParameterValue.value;
        return id.split(',');
    }

    /**
     * Loads a subject's view-control Consent lookup, which is then reused by the $everything that follows
     * in the same request.
     * @param {FhirRequestInfo} requestInfo
     * @param {string} base_version
     * @param {ViewControlSubject} viewControlSubject
     * @returns {Promise<void>}
     */
    async preloadViewControlLookupAsync({ requestInfo, base_version, viewControlSubject }) {
        await this.customTracer.trace({
            name: 'EverythingHelper.preloadViewControlLookupAsync.patientDataViewControlExclusion.getConsentLookupAsync',
            func: async () => await this.patientDataViewControlExclusion.getConsentLookupAsync({
                requestInfo, base_version, subject: viewControlSubject
            })
        });
    }

    /**
     * Get patient UUID for a given ID
     * @param {ParsedArgs} parsedArgs
     * @param {FhirRequestInfo} requestInfo
     * @param {string} resourceType
     * @param {string} base_version
    * @returns {Promise<string[]>}
    */
    async fetchPatientUUID(parsedArgs, requestInfo, resourceType, base_version) {
        const {
            query
        } = await this.searchManager.constructQueryAsync({
            user: requestInfo.user,
            scope: requestInfo.scope,
            isUser: requestInfo.isUser,
            userType: requestInfo.userType,
            resourceType,
            useAccessIndex: this.configManager.useAccessIndex,
            personIdFromJwtToken: requestInfo.personIdFromJwtToken,
            requestId: requestInfo.requestId,
            actor: requestInfo.actor,
            parsedArgs,
            operation: READ,
            accessRequested: 'r',
            addPersonOwnerToContext: requestInfo.isUser,
            applyPatientFilter: true
        });
        const databaseQueryManager = this.databaseQueryFactory.createQuery({ resourceType, base_version });
        const options = {
            projection: {
                _uuid: 1,
                _id: 0
            }
        };
        let cursor = await databaseQueryManager.findAsync({ query, options });
        let ids = [];
        while (await cursor.hasNext()) {
            const sourceResource = await cursor.next();
            ids.push(sourceResource._uuid);
        }
        return ids;
    }

    /**
     * Get cache key for a given request
     * @param {ParsedArgs} parsedArgs
     * @param {FhirRequestInfo} requestInfo
     * @param {string} resourceType
     * @param {string} base_version
     * @param {boolean} [isPersonEverything] - true only for a genuine Person $everything request;
     *  included in the cache key so a genuine Person $everything response (potentially
     *  PROA-expanded) and the equivalent proxy-patient $everything response (never PROA-expanded)
     *  don't collide on the same key despite sharing the same id/isPersonId/scope/_type
     * @returns {Promise<string|undefined>}
     */
    async getCacheKey(parsedArgs, requestInfo, resourceType, base_version, isPersonEverything) {
        if (!requestInfo.personIdFromJwtToken || requestInfo.userType) {
            return undefined;
        }
        const keyGenerator = new PatientEverythingCacheKeyGenerator({ redisManager: this.redisManager });
        if (!keyGenerator.isResponseTypeCacheable(requestInfo.accept, parsedArgs)) {
            return undefined;
        }

        let paramsIds = this.fetchOriginalIdsFromParams(parsedArgs);
        // Multiple ids are not supported for now
        if (paramsIds.length !== 1) {
            return undefined;
        }
        let idForCache;
        let id = paramsIds[0];
        const isProxyPatient = id.startsWith(PERSON_PROXY_PREFIX);
        if (isProxyPatient) {
            id = id.replace(PERSON_PROXY_PREFIX, '');
            if (isUuid(id) && id == requestInfo.personIdFromJwtToken) {
                idForCache = id;
            }
        } else {
            let patientIds = await this.fetchPatientUUID(parsedArgs, requestInfo, resourceType, base_version);
            idForCache = patientIds && patientIds.length == 1 ? patientIds[0] : undefined;
        }

        return idForCache
            ? await keyGenerator.generateCacheKey({
                id: idForCache,
                isPersonId: isProxyPatient,
                parsedArgs: parsedArgs,
                scope: requestInfo.scope,
                isPersonEverything,
                // a Patient can be linked to more than one user, and each user's view-control
                // Consent hides different resources; a proxy-patient key is already the user's own
                personId: isProxyPatient ? undefined : requestInfo.personIdFromJwtToken
            })
            : undefined;
    }

    /**
     * Id chunks for a non-clinical follow-up fetch, with empty ids removed. An empty chunk
     * would be sent as `id: ''`, which the args parser drops, leaving an unfiltered query.
     * @param {Object} params
     * @param {Iterable<string|undefined>} params.ids
     * @param {boolean} params.explain - explain queries use a single chunk
     * @returns {Iterable<string[]>}
     */
    getNonClinicalIdChunks({ ids, explain }) {
        const nonEmptyIds = Array.from(ids).filter(Boolean);
        if (nonEmptyIds.length === 0) {
            return [];
        }
        return explain
            ? [nonEmptyIds]
            : sliceIntoChunksGenerator(nonEmptyIds, this.configManager.mongoInQueryIdBatchSize);
    }

    /**
     * Groups `resourcesToAudit` by resource type and enqueues an AuditEvent per type. When
     * `outcome` is provided, the AuditEvent(s) also carry `outcome`/`outcomeDesc`, falling back
     * to `resourceType` with an empty entity list when nothing was streamed.
     * @param {Object} params
     * @param {{_uuid: string, resourceType: string}[]} params.resourcesToAudit
     * @param {FhirRequestInfo} params.requestInfo
     * @param {string} params.base_version
     * @param {string} params.resourceType
     * @param {ParsedArgs} params.parsedArgs
     * @param {string} [params.outcome]
     * @param {string} [params.outcomeDesc]
     */
    _logAuditForRequestAsync({
        resourcesToAudit, requestInfo, base_version, resourceType, parsedArgs, outcome, outcomeDesc
    }) {
        if (resourceType === 'AuditEvent') {
            return;
        }
        if (resourcesToAudit.length === 0 && outcome === undefined) {
            return;
        }

        const requestId = requestInfo.requestId;

        // Group resources by type for proper audit logging
        const resourcesByType = new Map();
        resourcesToAudit.forEach(resource => {
            const type = resource.resourceType;
            if (!resourcesByType.has(type)) {
                resourcesByType.set(type, []);
            }
            resourcesByType.get(type).push(resource._uuid);
        });

        if (resourcesByType.size === 0 && outcome !== undefined) {
            resourcesByType.set(resourceType, []);
        }

        for (const [type, ids] of resourcesByType.entries()) {
            this.postRequestProcessor.add({
                requestId,
                fnTask: async () => {
                    // https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop#partitioning
                    // calling in setImmediate to process it in next iteration of event loop
                    setImmediate(async () => {
                        await this.auditLogger.logAuditEntryAsync({
                            requestInfo,
                            base_version,
                            resourceType: type,
                            operation: 'read',
                            args: parsedArgs.getRawArgs(),
                            ids,
                            outcome,
                            outcomeDesc
                        });
                    });
                }
            });
        }
    }

    /**
     * @typedef {Object} retriveEverythingAsyncParams
     * @property {FhirRequestInfo} requestInfo
     * @property {string} resourceType
     * @property {string} base_version
     * @property {BaseResponseStreamer|undefined} responseStreamer
     * @property {ParsedArgs} parsedArgs
     * @property {boolean} supportLegacyId
     * @property {boolean} includeNonClinicalResources
     * @property {string[]|undefined} [scopedPersonIds] - when the original request was Person $everything,
     *  the requested Person ids, used to restrict returned Person resources to only these ids
     * @property {boolean} [isPersonEverything] - true only for a genuine Person $everything request
     *  (not a Patient-endpoint request using a proxy id); gates PROA consented-data-access expansion
     * @property {ViewControlSubject|null} [viewControlSubject] - whose view-control block filters the
     *  result; defaults to the user in the token
     *
     * @param {retriveEverythingAsyncParams}
     * @return {Promise<Bundle>}
     */
    async retriveEverythingAsync({
        requestInfo,
        base_version,
        resourceType,
        responseStreamer,
        parsedArgs,
        includeNonClinicalResources = true,
        scopedPersonIds,
        isPersonEverything,
        viewControlSubject = ViewControlSubject.fromToken(requestInfo)
    }) {
        if (!this.supportedResources.includes(resourceType)) {
            throw new Error('$everything is not supported for resource: ' + resourceType);
        }

        assertTypeEquals(parsedArgs, ParsedArgs);
        let cachedStreamer = undefined;
        let cacheKey = undefined;
        /**
         * @type {{_uuid: string, resourceType: string}[]} - Track resource IDs with types for
         * audit logging; pushed into directly at write time so it survives a throw from any
         * level of this call chain
         */
        let streamedResources = [];

        try {
            /**
             * @type {number}
             */
            const startTime = Date.now();
            /**
             * @type {ParsedArgsItem}
             */
            const idParsedArg = parsedArgs.get('id') || parsedArgs.get('_id');

            if (!idParsedArg) {
                throw new BadRequestError(new Error('No id was passed either in path param or query param'));
            }

            /**
             * @type {string[]|null}
             */
            const ids = idParsedArg.queryParameterValue.values;
            /**
             * @type {string[][]}
             */
            const idChunks = ids
                ? getEverythingIdChunks(ids, this.configManager.everythingBatchSize)
                : [];

            if (parsedArgs._since) {
                parsedArgs._since = new Date(parsedArgs._since);
            }

            /**
             * @type {BundleEntry[]}
             */
            let entries = [];
            /**
             * @type {QueryItem[]}
             */
            let queryItems = [];
            /**
             * queries the query rewriters ran on their own (e.g. the GroupMember lookup), listed in `_debug` / `_explain`
             * @type {import('../../queryRewriters/rewriters/queryRewriter').AdditionalRewriteQuery[]}
             */
            let additionalRewriteQueries = [];
            /**
             * @type {import('mongodb').FindOptions<import('mongodb').DefaultSchema>[]}
             */
            let options = [];
            /**
             * @type {import('mongodb').Document[]}
             */
            let explanations = [];
            /**
             * @type {ResourceProccessedTracker}
             */
            let bundleEntryIdsProcessedTracker = new ResourceProccessedTracker();
            const writeCache = this.configManager.writeToCacheForEverythingOperation;
            cacheKey = writeCache ? await this.getCacheKey(
                parsedArgs, requestInfo, resourceType, base_version, isPersonEverything
            ) : undefined;
            cachedStreamer = cacheKey ? new CachedFhirResponseStreamer({
                redisStreamManager: this.redisStreamManager,
                cacheKey,
                responseStreamer,
                ttlSeconds: this.configManager.everythingCacheTtlSeconds,
                enrichmentManager: this.enrichmentManager,
                parsedArgs
            }) : undefined;
            const readFromCache = (
                this.configManager.readFromCacheForEverythingOperation &&
                responseStreamer &&
                cachedStreamer &&
                await this.redisStreamManager.hasCachedStream(cacheKey) &&
                !requestInfo.skipCachedData()
            );
            // Check if we need to fall back to MongoDB
            let fallbackToMongo = false;
            if (readFromCache) {
                try {
                    // Entries are cached before enrichment, so the subject's view-control lookup
                    // (memoized per request) is loaded here to filter Composition sections on replay.
                    // A failed lookup throws before anything is written and falls back to MongoDB.
                    const viewControlExcludeMap = viewControlSubject
                        ? (await this.customTracer.trace({
                            name: 'EverythingHelper.cachedReplay.patientDataViewControlExclusion.getConsentLookupAsync',
                            func: async () => await this.patientDataViewControlExclusion.getConsentLookupAsync({
                                requestInfo, base_version, subject: viewControlSubject
                            })
                        })).viewControlResourceToExcludeMap
                        : undefined;
                    await cachedStreamer.streamFromCacheAsync({
                        streamedResources,
                        enrichmentContext: {
                            userType: requestInfo.userType,
                            actor: requestInfo.actor,
                            viewControlExcludeMap,
                            patientScopeIds: await this.patientScopeManager.getPatientScopeIdsForRequestAsync({
                                base_version, requestInfo
                            })
                        }
                    });
                } catch (err) {
                    if (err instanceof ClientDisconnectedError) {
                        throw err;
                    }
                    fallbackToMongo = !cachedStreamer.writeFromRedisStarted;
                    logError('Error reading everything response from cache', { error: err, cacheKey });
                    if (!fallbackToMongo) {
                        throw err;
                    }
                }
            }
            if (!readFromCache || fallbackToMongo) {
                let everythingChunkIndex = 0;
                for (const idChunk of idChunks) {
                    this.assertClientConnected({ responseStreamer });
                    const parsedArgsForChunk = parsedArgs.clone();
                    parsedArgsForChunk.id = idChunk;
                    parsedArgsForChunk.resourceFilterList = parsedArgs.resourceFilterList;
                    /**
                     * @type {string[]}
                     */
                    let proxyPatientIds = []
                    if (resourceType === 'Patient') {
                        proxyPatientIds = idChunk.filter(
                            // starts with proxy patient prefix and followed by valid id characters
                            (q) => q && q.startsWith(PERSON_PROXY_PREFIX) && REGEX.ID_FIELD.test(q)
                        );

                        // filter proxy patient ids to only include allowed ids for patient scope
                        if (requestInfo.isUser) {
                            proxyPatientIds = proxyPatientIds.filter(
                                (q) => q && q === PERSON_PROXY_PREFIX + requestInfo.personIdFromJwtToken
                            );
                        }
                    }

                    /**
                     * @type {ProcessMultipleIdsAsyncResult}
                     */
                    const {
                        entries: entries1,
                        queryItems: queryItems1,
                        options: options1,
                        explanations: explanations1,
                        additionalRewriteQueries: additionalRewriteQueries1
                    } = await this.retrieveEverythingMulipleIdsAsync(
                        {
                            base_version,
                            requestInfo,
                            resourceType,
                            explain: !!parsedArgs._explain,
                            debug: !!parsedArgs._debug,
                            parsedArgs: parsedArgsForChunk,
                            bundleEntryIdsProcessedTracker,
                            responseStreamer,
                            includeNonClinicalResources,
                            proxyPatientIds,
                            cachedStreamer,
                            everythingChunkIndex: everythingChunkIndex++,
                            scopedPersonIds,
                            isPersonEverything,
                            streamedResources,
                            viewControlSubject
                        }
                    );

                    entries = entries.concat(entries1);
                    queryItems = queryItems.concat(queryItems1);
                    additionalRewriteQueries = additionalRewriteQueries.concat(additionalRewriteQueries1);
                    options = options.concat(options1);
                    explanations = explanations.concat(explanations1);
                }
            }
            /**
             * @type {number}
             */
            const stopTime = Date.now();

            /**
             * @type {Resource[]}
             */
            const resources = entries.map(bundleEntry => bundleEntry.resource);

            /**
             * @type {Bundle}
             */
            const bundle = this.bundleManager.createRawBundle(
                {
                    type: 'searchset',
                    requestId: requestInfo.userRequestId,
                    host: requestInfo.host,
                    protocol: requestInfo.protocol,
                    resources,
                    base_version,
                    parsedArgs,
                    originalQuery: queryItems,
                    originalOptions: options,
                    additionalRewriteQueries,
                    columns: new Set(),
                    stopTime,
                    startTime,
                    user: requestInfo.user,
                    explanations
                }
            );
            // Log audit events for resources accessed per resource type
            // Works for both streaming and non-streaming modes
            const resourcesToAudit = responseStreamer
                ? streamedResources
                : resources.map((r) => ({ _uuid: r._uuid, resourceType: r.resourceType }));

            if (responseStreamer) {
                responseStreamer.setBundle({ bundle });
            }
            // Outbound bundle size + empty-bundle counter for the
            // $everything success path. Streaming mode pushes resources
            // through `streamedResources` and leaves `bundle.entry` empty by
            // design — count the streamed resources in that case so the
            // empty-bundle counter doesn't saturate. Non-streaming uses the
            // bundle's entry array. This is intentionally success-only:
            // the catch below rethrows, and the empty-bundle metric is a
            // read-correctness signal for 200 responses.
            const entryLength = responseStreamer
                ? streamedResources.length
                : (bundle.entry ? bundle.entry.length : 0);
            recordOutboundEverything(resourceType, entryLength);

            this._logAuditForRequestAsync({
                resourcesToAudit, requestInfo, base_version, resourceType, parsedArgs
            });

            return bundle;
        } catch (error) {
            if (error instanceof ClientDisconnectedError) {
                // a disconnect is not a failure: it is recorded in logs and metrics only. Resources already
                // sent were still disclosed, so they get the normal read audit (no outcome).
                recordEverythingClientDisconnect(resourceType);
                logInfo('$everything stopped: client disconnected', {
                    resourceType,
                    requestId: requestInfo?.requestId,
                    streamedResourceCount: streamedResources.length
                });
                if (responseStreamer && streamedResources.length > 0) {
                    this._logAuditForRequestAsync({
                        resourcesToAudit: streamedResources,
                        requestInfo,
                        base_version,
                        resourceType,
                        parsedArgs
                    });
                }
                if (cachedStreamer && !cachedStreamer.isFirstEntry) {
                    // deleteStream logs and reports its own failures, so it cannot replace the disconnect error
                    await this.redisStreamManager.deleteStream(cacheKey);
                }
                throw error;
            }
            if (responseStreamer) {
                const statusCode = error.statusCode || 500;
                this._logAuditForRequestAsync({
                    resourcesToAudit: streamedResources,
                    requestInfo,
                    base_version,
                    resourceType,
                    parsedArgs,
                    outcome: statusCode >= 500 ? '8' : '4',
                    outcomeDesc: sanitizeOutcomeDesc({ error, statusCode })
                });
            }

            // Deleting cached stream if any error occurs during processing
            if (cachedStreamer && !cachedStreamer.isFirstEntry) {
                await this.redisStreamManager.deleteStream(cacheKey);
            }
            logError(`Error in retriveEverythingAsync(): ${error.message}`, { error });
            throw new RethrownError({
                message: 'Error in retriveEverythingAsync(): ' + `resourceType: ${resourceType} , ` + error.message,
                error,
                args: {
                    requestInfo,
                    base_version,
                    resourceType,
                    parsedArgs,
                    responseStreamer
                }
            });
        }
    }

    /**
     * processing multiple ids
     * @typedef {Object} RetrieveEverythingMulipleIdsAsyncParams
     * @property {string} base_version
     * @property {FhirRequestInfo} requestInfo
     * @property {string} resourceType
     * @property {boolean} [explain]
     * @property {boolean} [debug]
     * @property {ParsedArgs} parsedArgs
     * @property {BaseResponseStreamer|undefined} responseStreamer
     * @property {ResourceProccessedTracker} bundleEntryIdsProcessedTracker
     * @property {boolean} includeNonClinicalResources
     * @property {string[]} proxyPatientIds
     * @property {CachedFhirResponseStreamer|null} [cachedStreamer]
     * @property {string[]|undefined} [scopedPersonIds] - when the original request was Person $everything,
     *  the requested Person ids, used to restrict returned Person resources to only these ids
     * @property {boolean} [isPersonEverything] - true only for a genuine Person $everything request
     *  (not a Patient-endpoint request using a proxy id); gates PROA consented-data-access expansion
     * @property {{_uuid: string, resourceType: string}[]} [streamedResources] - accumulator for
     *  audit logging, pushed into directly at write time so it survives a throw from any level
     *  of this call chain
     * @property {ViewControlSubject|null} [viewControlSubject] - whose view-control block filters the
     *  result; defaults to the user in the token
     *
     * @param {RetrieveEverythingMulipleIdsAsyncParams}
     * @return {Promise<ProcessMultipleIdsAsyncResult>}
     */
    async retrieveEverythingMulipleIdsAsync({
        base_version,
        requestInfo,
        resourceType,
        explain,
        debug,
        parsedArgs,
        responseStreamer,
        bundleEntryIdsProcessedTracker,
        includeNonClinicalResources = false,
        proxyPatientIds = [],
        cachedStreamer = null,
        everythingChunkIndex,
        scopedPersonIds,
        isPersonEverything,
        streamedResources = [],
        viewControlSubject = ViewControlSubject.fromToken(requestInfo)
    }) {
        assertTypeEquals(parsedArgs, ParsedArgs);
        try {
            const everythingRelatedResourceManager = new EverythingRelatedResourceManager({
                resourceFilterList: parsedArgs.resourceFilterList,
                everythingRelatedResourceMapper: this.everythingRelatedResourceMapper,
                userType: requestInfo.userType,
                topLevelResourceType: isPersonEverything ? "Person" : "Patient"
            });

            /**
             * @type {NonClinicalReferencesExtractor|null}
             */
            let nonClinicalReferencesExtractor = null;
            // Extract non-clinical only if includeNonClinicalResources is true or any nonClinical resource is present in _type filter
            if (includeNonClinicalResources || everythingRelatedResourceManager.nonClinicalResources?.size > 0) {
                nonClinicalReferencesExtractor = new NonClinicalReferencesExtractor({
                    resourcesTypeToExclude: clinicalResources,
                    resourcePool: everythingRelatedResourceManager.getRequiredResourcesForNonClinicalResources()
                });
            }

            const realtedResourcesMap = everythingRelatedResourceManager.getRelatedResourcesMap();

            // Subscription resources are fetched in a dedicated step at the end of the batch
            // (after all clinical resources) so that Person identifiers are available for their
            // custom query. Split them out of the main clinical loop here.
            /**
             * @type {import('./everythingRelatedResourcesMapper').EverythingRelatedResources[]}
             */
            const subscriptionRelatedResources = realtedResourcesMap.filter((r) =>
                SUBSCRIPTION_RESOURCE_TYPES.includes(r.type)
            );
            /**
             * @type {import('./everythingRelatedResourcesMapper').EverythingRelatedResources[]}
             */
            const clinicalRelatedResources = realtedResourcesMap.filter(
                (r) => !SUBSCRIPTION_RESOURCE_TYPES.includes(r.type)
            );

            // Subscription custom queries match on Person as well, so Person must be fetched (to
            // collect its identifiers) even when a _type filter would otherwise exclude it.
            // allowedToBeSent('Person') still governs whether Person is emitted in the response.
            if (
                subscriptionRelatedResources.length > 0 &&
                !clinicalRelatedResources.some((r) => r.type === 'Person')
            ) {
                clinicalRelatedResources.push(
                    ...this.everythingRelatedResourceMapper.relatedResources(
                        everythingRelatedResourceManager.topLevelResourceType,
                        new Set(['Person'])
                    )
                );
            }

            /**
             * @type {Generator<import('./everythingRelatedResourcesMapper').EverythingRelatedResources[],void, unknown>}
             */
            const relatedResourceMapChunks = sliceIntoChunksGenerator(clinicalRelatedResources, this.configManager.everythingMaxParallelProcess)

            /**
             * @type {BundleEntry[]}
             */
            let entries = [];
            /**
             * @type {QueryItem[]}
             */
            let queries = [];
            /**
             * @type {import('mongodb').FindOptions<import('mongodb').DefaultSchema>[]}
             */
            let optionsForQueries = [];
            /**
             * @type {import('../../queryRewriters/rewriters/queryRewriter').AdditionalRewriteQuery[]}
             */
            const additionalRewriteQueries = [];
            /**
             * @type {import('mongodb').Document[]}
             */
            let explanations = [];
            /**
             * @type {ResourceIdentifier[]}
             */
            let baseResourceIdentifiers = [];
            /**
             * @type {Boolean}
            */
            let useUuidProjection = false;
            /**
             * @type {ResourceMapper}
             */
            let resourceMapper = new ResourceMapper();

            // Handle UUID-only responses:
            if (isTrue(parsedArgs._includeUuidOnly)) {
                // This is more optimized for clinical resources (uses projection)
                if (everythingRelatedResourceManager.isOnlyClinicalResourcesRequested(includeNonClinicalResources)) {
                    // Use optimized approach for clinical resources only
                    useUuidProjection = true;
                    includeNonClinicalResources = false;
                    nonClinicalReferencesExtractor = null;
                }
                resourceMapper = new UuidOnlyMapper();
            } else if (isTrue(parsedArgs._includePatientLinkedUuidOnly)) {
                useUuidProjection = true;
                includeNonClinicalResources = false;
                nonClinicalReferencesExtractor = null;
                resourceMapper = new UuidOnlyMapper();
            }

            // patient resource don't exist for proxy patient
            if (isFalseWithFallback(parsedArgs._includeProxyPatientLinkedOnly, true)) {
                const baseResult = await this.fetchResourceByArgsAsync({
                    resourceType,
                    base_version,
                    explain,
                    debug,
                    parsedArgs,
                    responseStreamer,
                    bundleEntryIdsProcessedTracker,
                    everythingRelatedResourceManager,
                    resourceIdentifiers: baseResourceIdentifiers,
                    requestInfo,
                    useUuidProjection,
                    resourceMapper,
                    cachedStreamer,
                    everythingChunkIndex,
                    scopedPersonIds,
                    isPersonEverything,
                    streamedResources
                });

                optionsForQueries = baseResult.options;
                explanations = baseResult.explanations;
                entries = baseResult.entries;
                queries = baseResult.queryItems;
            }

            if (isTrue(parsedArgs._excludeProxyPatientLinked)) {
                proxyPatientIds = [];
            }

            let resourceToExcludeIdsMap = {};

            // Resources blocked by the subject's dataConnectionViewControl Consent (the user, or for a
            // service token that opted in, the Person in the URL; enrolled clients only). This is the
            // lookup every read path shares, loaded once per request; it covers all of the Person's
            // view-control Consents, not only those whose actor is one of the requested patients.
            if (viewControlSubject) {
                let {
                    viewControlResourceToExcludeMap,
                    viewControlConsentQueries,
                    viewControlConsentQueryOptions
                } = await this.customTracer.trace({
                    name: 'EverythingHelper.patientDataViewControlExclusion.getConsentLookupAsync',
                    func: async () => await this.patientDataViewControlExclusion.getConsentLookupAsync({
                        requestInfo,
                        base_version,
                        subject: viewControlSubject
                    })
                });

                resourceToExcludeIdsMap = viewControlResourceToExcludeMap;

                for (const q of viewControlConsentQueries) {
                    if (q) {
                        queries.push(q);
                    }

                    if (q?.explanations) {
                        for (const e of q.explanations) {
                            explanations.push(e);
                        }
                    }
                }

                if (viewControlConsentQueryOptions) {
                    optionsForQueries.push(...viewControlConsentQueryOptions);
                }
            }

            const baseResourcesProcessedTracker = new ResourceProccessedTracker();
            baseResourceIdentifiers.forEach(resourceIdentifier => {
                baseResourcesProcessedTracker.add(resourceIdentifier);
            })

            // Person resources discovered while fetching clinical related resources, keyed by
            // _uuid so a Person reached through several patients is only templated once. Their
            // identifiers drive the subscription custom query (client_person_id).
            /**
             * @type {Map<string, ResourceIdentifier>}
             */
            const personResourceIdentifierMap = new Map();

            // Fetch related resources
            /**
             * @type {import('mongodb').Document[]}
             */
            for (const relatedResourceMapChunk of relatedResourceMapChunks) {
                this.assertClientConnected({ responseStreamer });
                let { entities: relatedEntities, queryItems, optionsForQueries: relatedOptions, additionalRewriteQueries: relatedRewriteQueries } = await this.retriveveRelatedResourcesParallelyAsync({
                    requestInfo,
                    base_version,
                    parentResourceType: resourceType,
                    relatedResources: relatedResourceMapChunk,
                    parentResourceIdentifiers: baseResourceIdentifiers,
                    parentResourcesProcessedTracker: baseResourcesProcessedTracker,
                    explain,
                    debug,
                    parsedArgs,
                    responseStreamer,
                    bundleEntryIdsProcessedTracker,
                    proxyPatientIds,
                    nonClinicalReferencesExtractor,
                    everythingRelatedResourceManager,
                    useUuidProjection,
                    resourceToExcludeIdsMap,
                    resourceMapper,
                    cachedStreamer,
                    everythingChunkIndex,
                    personResourceIdentifierMap,
                    scopedPersonIds,
                    isPersonEverything,
                    streamedResources
                });

                if (!responseStreamer) {
                    pushAll(entries, relatedEntities);
                }

                for (const q of queryItems) {
                    if (q) {
                        queries.push(q);
                    }

                    if (q?.explanations) {
                        for (const e of q.explanations) {
                            explanations.push(e);
                        }
                    }
                }

                if (relatedOptions) {
                    optionsForQueries.push(...relatedOptions);
                }
                pushAll(additionalRewriteQueries, relatedRewriteQueries);
            }

            // Dedicated subscription fetch step. Runs after all clinical resources (so every Person
            // has been discovered) but before non-clinical expansion (so non-clinical resources
            // referenced by subscriptions are still expanded). Subscriptions match on the
            // discovered Person _uuids (client_person_id).
            if (subscriptionRelatedResources.length > 0) {
                // Sorted so the generated query is deterministic (stable across runs).
                const personResourceIdentifiers = Array.from(personResourceIdentifierMap.values())
                    .sort((a, b) => a._uuid.localeCompare(b._uuid));

                let { entities: subscriptionEntities, queryItems: subscriptionQueryItems, optionsForQueries: subscriptionOptions, additionalRewriteQueries: subscriptionRewriteQueries } = await this.retriveveRelatedResourcesParallelyAsync({
                    requestInfo,
                    base_version,
                    parentResourceType: resourceType,
                    relatedResources: subscriptionRelatedResources,
                    parentResourceIdentifiers: baseResourceIdentifiers,
                    parentResourcesProcessedTracker: baseResourcesProcessedTracker,
                    explain,
                    debug,
                    parsedArgs,
                    responseStreamer,
                    bundleEntryIdsProcessedTracker,
                    proxyPatientIds,
                    nonClinicalReferencesExtractor,
                    everythingRelatedResourceManager,
                    useUuidProjection,
                    resourceToExcludeIdsMap,
                    resourceMapper,
                    cachedStreamer,
                    everythingChunkIndex,
                    personResourceIdentifiers,
                    scopedPersonIds,
                    isPersonEverything,
                    streamedResources
                });

                if (!responseStreamer) {
                    pushAll(entries, subscriptionEntities);
                }

                for (const q of subscriptionQueryItems) {
                    if (q) {
                        queries.push(q);
                    }

                    if (q?.explanations) {
                        for (const e of q.explanations) {
                            explanations.push(e);
                        }
                    }
                }

                if (subscriptionOptions) {
                    optionsForQueries.push(...subscriptionOptions);
                }
                pushAll(additionalRewriteQueries, subscriptionRewriteQueries);
            }

            if (includeNonClinicalResources || everythingRelatedResourceManager.nonClinicalResources?.size > 0) {
                let resourcesTypeToExclude = clinicalResources;
                // finding non clinical resources in depth using previous result as input
                let referenceExtractor = nonClinicalReferencesExtractor;

                for (let i = 0; i < EVERYTHING_OP_NON_CLINICAL_RESOURCE_DEPTH && referenceExtractor; i++) {
                    /**
                     * @type {Promise<ProcessMultipleIdsAsyncResult>[]}
                     */
                    let depthParallelProcess = [];

                    // for next level
                    let referenceExtractorForNextLevel =
                        i + 1 < EVERYTHING_OP_NON_CLINICAL_RESOURCE_DEPTH
                            ? new NonClinicalReferencesExtractor({
                                resourcesTypeToExclude,
                                resourcePool:
                                    everythingRelatedResourceManager.getRequiredResourcesForNonClinicalResources()
                            })
                            : null;

                    for (const res of Object.entries(referenceExtractor.nestedResourceReferences)) {
                        const [resourceType, ids] = res;

                        const baseArgs = {
                            base_version: base_version,
                            _debug: debug || explain,
                            _includeHidden: parsedArgs._includeHidden,
                            _since: parsedArgs._since
                        };

                        // if explain query, don't break in chunks as will be limit to single resource later
                        const idChunks = this.getNonClinicalIdChunks({ ids, explain });

                        for (const idChunk of idChunks) {
                            await this.assertClientConnectedAfterSettlingAsync({
                                responseStreamer, pending: depthParallelProcess
                            });
                            const childParseArgs = this.r4ArgsParser.parseArgs({
                                resourceType,
                                args: { ...baseArgs, id: idChunk.join(',') }
                            });

                            childParseArgs.headers = { prefer: parsedArgs.headers.prefer };

                            const result = this.fetchResourceByArgsAsync({
                                resourceType,
                                base_version,
                                explain,
                                debug,
                                parsedArgs: childParseArgs,
                                responseStreamer,
                                bundleEntryIdsProcessedTracker,
                                requestInfo,
                                nonClinicalReferencesExtractor: referenceExtractorForNextLevel,
                                everythingRelatedResourceManager,
                                resourceMapper,
                                cachedStreamer,
                                everythingChunkIndex,
                                scopedPersonIds,
                                isPersonEverything,
                                streamedResources,
                                viewControlExcludeMap: resourceToExcludeIdsMap
                            });

                            depthParallelProcess.push(markHandled(result));

                            if (depthParallelProcess.length >= this.configManager.everythingMaxParallelProcess) {
                                const depthResults = await settleAllOrThrow(depthParallelProcess);
                                depthResults.forEach((result) => {
                                    pushAll(queries, result.queryItems);
                                    pushAll(explanations, result.explanations);
                                    pushAll(optionsForQueries, result.options);
                                    if (!responseStreamer) {
                                        pushAll(entries, result.entries);
                                    }
                                });
                                depthParallelProcess = [];
                            }
                        }
                    }

                    if (depthParallelProcess.length > 0) {
                        const depthResults = await settleAllOrThrow(depthParallelProcess);
                        depthResults.forEach((result) => {
                            pushAll(queries, result.queryItems);
                            pushAll(explanations, result.explanations);
                            pushAll(optionsForQueries, result.options);
                            if (!responseStreamer) {
                                pushAll(entries, result.entries);
                            }
                        });
                    }

                    if (explain) {
                        // Don't include same resourceType, when explain is passed
                        const resourceTypes = Object.keys(referenceExtractor.nestedResourceReferences);
                        resourcesTypeToExclude = resourcesTypeToExclude.concat(resourceTypes);
                    }

                    // For Next Level of clinical Resources
                    referenceExtractor = referenceExtractorForNextLevel;
                }
            }

            if (responseStreamer) {
                entries = [];
            } else {
                entries = await this.enrichmentManager.enrichBundleEntriesAsync({
                    entries,
                    parsedArgs,
                    enrichmentContext: {
                        userType: requestInfo.userType,
                        actor: requestInfo.actor,
                        viewControlExcludeMap: resourceToExcludeIdsMap,
                        patientScopeIds: await this.patientScopeManager.getPatientScopeIdsForRequestAsync({
                            base_version, requestInfo
                        })
                    }
                });
            }

            return new ProcessMultipleIdsAsyncResult({
                entries,
                queryItems: queries,
                options: optionsForQueries,
                explanations,
                additionalRewriteQueries,
                streamedResources
            })
        } catch (e) {
            if (e instanceof ClientDisconnectedError) {
                throw e;
            }
            logError(`Error in retrieveEverythingMulipleIdsAsync(): ${e.message}`, { error: e });
            throw new RethrownError({
                message: 'Error in retrieveEverythingMulipleIdsAsync(): ' +
                    `resourceType: ${resourceType} , ` + e.message,
                error: e,
                args: {
                    base_version,
                    requestInfo,
                    resourceType,
                    explain,
                    debug,
                    parsedArgs
                }
            });
        }
    }

    /**
     * fetch top level resource
     * @typedef FetchResourceByArgsAsyncParams
     * @property {string} base_version
     * @property {FhirRequestInfo} requestInfo
     * @property {string} resourceType
     * @property {boolean} [explain]
     * @property {boolean} [debug]
     * @property {ParsedArgs} parsedArgs
     * @property {BaseResponseStreamer|undefined} [responseStreamer]
     * @property {ResourceProccessedTracker|undefined} bundleEntryIdsProcessedTracker
     * @property {ResourceIdentifier[]} resourceIdentifiers
     * @property {EverythingRelatedResourceManager} everythingRelatedResourceManager
     * @property {boolean} applyPatientFilter
     * @property {NonClinicalReferencesExtractor | null} nonClinicalReferencesExtractor
     * @property {Boolean} useUuidProjection
     * @property {ResourceMapper} resourceMapper
     * @property {CachedFhirResponseStreamer|null} [cachedStreamer]
     * @property {string[]|undefined} [scopedPersonIds] - when the original request was Person $everything,
     *  the requested Person ids, used to restrict returned Person resources to only these ids
     * @property {boolean} [isPersonEverything] - true only for a genuine Person $everything request
     *  (not a Patient-endpoint request using a proxy id); gates PROA consented-data-access expansion
     * @property {{_uuid: string, resourceType: string}[]} [streamedResources] - accumulator for
     *  audit logging, pushed into directly at write time so it survives a throw from any level
     *  of this call chain
     * @property {{[resourceType: string]: string[]}} [viewControlExcludeMap] - ids the
     *  dataConnectionViewControl Consent hides, used to remove Composition sections that reference them
     *
     * @param {FetchResourceByArgsAsyncParams}
     * @return {Promise<ProcessMultipleIdsAsyncResult>}
     */
    async fetchResourceByArgsAsync({
        base_version,
        requestInfo,
        resourceType,
        explain,
        debug,
        parsedArgs,
        responseStreamer,
        bundleEntryIdsProcessedTracker,
        resourceIdentifiers,
        everythingRelatedResourceManager,
        nonClinicalReferencesExtractor,
        useUuidProjection = false,
        applyPatientFilter = true,
        resourceMapper = new ResourceMapper(),
        cachedStreamer = null,
        everythingChunkIndex,
        scopedPersonIds,
        isPersonEverything,
        streamedResources = [],
        viewControlExcludeMap = {}
    }) {

        /**
         * @type {BundleEntry[]}
         */
        let entries = [];
        /**
         * @type {QueryItem[]}
         */
        let queries = [];
        /**
         * @type {import('mongodb').FindOptions<import('mongodb').DefaultSchema>[]}
         */
        let optionsForQueries = [];
        /**
         * @type {import('mongodb').Document[]}
         */
        let explanations = [];

        let isQueryById = !!parsedArgs.get('id') || !!parsedArgs.get('_id');

        if (await this.scopesValidator.hasValidScopesAsync({ requestInfo, parsedArgs, resourceType, action: 'everything', accessRequested: 'r' })) {
            // get top level resource
            const {
                /** @type {import('mongodb').Document}**/
                query
            } = await this.searchManager.constructQueryAsync({
                user: requestInfo.user,
                scope: requestInfo.scope,
                isUser: requestInfo.isUser,
                userType: requestInfo.userType,
                resourceType,
                useAccessIndex: this.configManager.useAccessIndex,
                personIdFromJwtToken: requestInfo.personIdFromJwtToken,
                actor: requestInfo.actor,
                requestId: requestInfo.requestId,
                parsedArgs,
                operation: READ,
                accessRequested: 'r',
                addPersonOwnerToContext: requestInfo.isUser,
                applyPatientFilter,
                // PROA consented-data-access expansion is only for a genuine Person $everything
                // request -- it must not apply to Patient $everything, including proxy-patient
                // $everything (routed through this same Patient $everything path with a
                // Person-prefixed id). resourceType here is always 'Patient' regardless of which
                // of those three cases this is (see fhirOperationsManager.js), so isPersonEverything
                // is the only signal that actually distinguishes a genuine Person request from a
                // client-issued proxy-patient one -- unlike scopedPersonIds/useProxyPatientToPersonCache
                // below, which are (by design) identical for both.
                allowConsentedProaDataAccess: Boolean(isPersonEverything),
                useProxyPatientToPersonCache: Boolean(scopedPersonIds?.length),
                everythingChunkIndex
            });


            const options = {};
            let projection = {};
            if (useUuidProjection) {
                projection = deepcopy(this.uuidProjection);
                if (parsedArgs._since) {
                    projection.meta = {
                        lastUpdated: 1
                    }
                }
            }
            // also exclude _id so if there is a covering index the query can be satisfied from the covering index
            projection._id = 0;
            options.projection = projection;

            // this is required to be filled only once
            optionsForQueries.push(options);
            /**
             * @type {number}
             */
            const maxMongoTimeMS = this.configManager.mongoTimeout;

            const databaseQueryManager = this.databaseQueryFactory.createQuery({ resourceType, base_version });

            let cursor = await databaseQueryManager.findAsync({ query, options });
            cursor = cursor.maxTimeMS({ milliSecs: maxMongoTimeMS });

            if (
                isQueryById &&
                resourceType !== 'Practitioner' &&
                httpContext.get(HTTP_CONTEXT_KEYS.CONSENTED_PROA_DATA_ACCESSED)
            ) {
                // set index hint for non-clinical resources when consented proa data is accessed
                cursor = cursor.hint({ indexHint: 'uuid' });
            }

            const collectionName = cursor.getCollection();

            queries.push(
                new QueryItem({
                    query,
                    resourceType,
                    collectionName
                })
            );

            /**
             * @type {import('mongodb').Document[]}
             */
            const explanations1 = explain || debug ? await cursor.explainAsync() : [];
            if (explain) {
                // if explain is requested then just return one result
                cursor = cursor.limit(1);
            }

            explanations.push(...explanations1);

            const { bundleEntries } = await this.processCursorAsync({
                cursor,
                requestInfo,
                parentParsedArgs: parsedArgs,
                responseStreamer: responseStreamer,
                bundleEntryIdsProcessedTracker,
                resourceIdentifiers,
                nonClinicalReferencesExtractor,
                everythingRelatedResourceManager,
                useUuidProjection,
                resourceMapper,
                cachedStreamer,
                streamedResources,
                viewControlExcludeMap
            });

            pushAll(entries, bundleEntries);
        }

        return new ProcessMultipleIdsAsyncResult({
            entries,
            queryItems: queries,
            options: optionsForQueries,
            explanations,
            streamedResources
        })

    }

    /**
     * Gets related resources and adds them to containedEntries in parentEntities
     * @typedef retriveveRelatedResourcesParallelyAsyncParams
     * @property {FhirRequestInfo} requestInfo
     * @property {string} base_version
     * @property {string} parentResourceType
     * @property {EverythingRelatedResources[]} relatedResources
     * @property {boolean} [explain]
     * @property {boolean} [debug]
     * @property {ParsedArgs} parsedArgs
     * @property {ResponseStreamer} responseStreamer
     * @property {ResourceProccessedTracker} bundleEntryIdsProcessedTracker
     * @property {ResourceIdentifier[]} parentResourceIdentifiers
     * @property {ResourceProccessedTracker} parentResourcesProcessedTracker
     * @property {string[]} proxyPatientIds
     * @property {NonClinicalReferencesExtractor} nonClinicalReferencesExtractor
     * @property {EverythingRelatedResourceManager} everythingRelatedResourceManager
     * @property {Boolean} useUuidProjection
     * @property {{string: string[]}} resourceToExcludeIdsMap
     * @property {{_uuid: string, resourceType: string}[]} streamedResources
     * @property {ResourceMapper} resourceMapper
     * @property {CachedFhirResponseStreamer|null} [cachedStreamer]
     * @property {number|undefined} [everythingChunkIndex]
     * @property {Map<string, ResourceIdentifier>|null} [personResourceIdentifierMap] - when provided, Person resources found are added to it, keyed by _uuid
     * @property {ResourceIdentifier[]} [personResourceIdentifiers] - Person identifiers used to build the customQuery of related resources flagged with matchPerson
     * @property {string[]|undefined} [scopedPersonIds] - when the original request was Person $everything,
     *  the requested Person ids, used to restrict returned Person resources to only these ids
     * @property {boolean} [isPersonEverything] - true only for a genuine Person $everything request
     *  (not a Patient-endpoint request using a proxy id); gates PROA consented-data-access expansion
     *
     * @param {retriveveRelatedResourcesParallelyAsyncParams}
     * @returns {Promise<{entities: BundleEntry[], queryItems: QueryItem[], optionsForQueries: any[], additionalRewriteQueries: import('../../queryRewriters/rewriters/queryRewriter').AdditionalRewriteQuery[], streamedResources: {_uuid: string, resourceType: string}[]}>}
     */
    async retriveveRelatedResourcesParallelyAsync({
        requestInfo,
        base_version,
        parentResourceType,
        relatedResources,
        explain,
        debug,
        parsedArgs,
        responseStreamer,
        bundleEntryIdsProcessedTracker,
        parentResourceIdentifiers,
        parentResourcesProcessedTracker,
        proxyPatientIds = [],
        everythingRelatedResourceManager,
        nonClinicalReferencesExtractor,
        useUuidProjection = false,
        everythingChunkIndex,
        resourceToExcludeIdsMap,
        resourceMapper = new ResourceMapper(),
        cachedStreamer = null,
        personResourceIdentifierMap = null,
        personResourceIdentifiers = [],
        scopedPersonIds,
        isPersonEverything,
        streamedResources = []
    }
    ) {

        /**
         * @type {QueryItem[]}
         */
        const queryItems = []

        /**
         * @type {import('../../queryRewriters/rewriters/queryRewriter').AdditionalRewriteQuery[]}
         */
        const additionalRewriteQueries = [];

        /**
         * @type {import('mongodb').FindOptions<import('mongodb').DefaultSchema>[]}
         */
        let optionsForQueries = [];

        /**
         * @type {BundleEntry[]}
         */
        const bundleEntries = [];

        /**
         * @type {EverythingRelatedResources[]}
         */
        const relatedResourcesMap = relatedResources;
        /**
         * @type {Promise<{ bundleEntries: BundleEntry[] }>[]}
         */
        const parallelProcess = [];
        let parentResourceTypeAndIdList = parentResourceIdentifiers.map(r => `${r.resourceType}/${r._uuid}`);

        // for now this will always be true
        if (parentResourceType === 'Patient' && proxyPatientIds) {
            parentResourceTypeAndIdList = [...parentResourceTypeAndIdList, ...proxyPatientIds.map(id => PATIENT_REFERENCE_PREFIX + id)]
        }

        if (parentResourceTypeAndIdList.length === 0) {
            return {
                entities: bundleEntries,
                queryItems
            };
        }

        for (const relatedResource of relatedResourcesMap) {
            await this.assertClientConnectedAfterSettlingAsync({
                responseStreamer, pending: parallelProcess
            });
            const relatedResourceType = relatedResource.type;
            const filterTemplateParam = relatedResource.params;
            const filterTemplateCustomQuery = relatedResource.customQuery;

            if ((!filterTemplateParam && !filterTemplateCustomQuery) || !relatedResourceType) {
                continue;
            }

            if (!(await this.scopesValidator.hasValidScopesAsync({
                requestInfo,
                parsedArgs,
                resourceType: relatedResourceType,
                action: 'everything',
                accessRequested: 's'
            }))) {
                continue;
            }

            /**
             * @type {string}
             */
            let reverseFilterWithParentIds = '';

            /**
             * @type {string|null}
             */
            let parentLookupField = null;

            let commonArgs = {
                _includeHidden: parsedArgs._includeHidden
            };
            // lets the query rewriters explain the lookups they run (listed in _debug / _explain); both are
            // ignored when building the query and already cleared for non-admin callers
            if (parsedArgs._debug) {
                commonArgs._debug = parsedArgs._debug;
            }
            if (parsedArgs._explain) {
                commonArgs._explain = parsedArgs._explain;
            }

            if (resourceToExcludeIdsMap && resourceToExcludeIdsMap[relatedResourceType]?.length > 0) {
                commonArgs["id:not"] = resourceToExcludeIdsMap[relatedResourceType].join(',');
            }

            if (!filterTemplateCustomQuery) {
                reverseFilterWithParentIds = filterTemplateParam.replace(
                    '{ref}',
                    parentResourceTypeAndIdList.join(',')
                );
            }

            /**
             * @type {ParsedArgs}
             */
            const relatedResourceParsedArgs = this.parseQueryStringIntoArgs({
                resourceType: relatedResourceType,
                queryString: reverseFilterWithParentIds,
                commonArgs
            });

            /**
             * @type {boolean}
             */
            const useAccessIndex = this.configManager.useAccessIndex;

            /**
             * @type {{base_version, columns: Set, query: import('mongodb').Document}}
             */
            let {
                /** @type {import('mongodb').Document}**/
                query,
                additionalRewriteQueries: relatedRewriteQueries
            } = await this.searchManager.constructQueryAsync({
                user: requestInfo.user,
                scope: requestInfo.scope,
                isUser: requestInfo.isUser,
                userType: requestInfo.userType,
                resourceType: relatedResourceType,
                useAccessIndex,
                personIdFromJwtToken: requestInfo.personIdFromJwtToken,
                actor: requestInfo.actor,
                requestId: requestInfo.requestId,
                parsedArgs: relatedResourceParsedArgs,
                operation: READ,
                accessRequested: 's',
                applyPatientFilter:
                    requestInfo.isUser &&
                    this.relatedResourceNeedingPatientScopeFilter[parentResourceType].includes(relatedResourceType),
                // Same Person-only PROA boundary as fetchResourceByArgsAsync above -- isPersonEverything
                // reflects the originating request, not parentResourceType (which is always 'Patient'
                // here regardless of whether this traversal started from a genuine Person request, a
                // real Patient request, or a client-issued proxy-patient request).
                allowConsentedProaDataAccess: Boolean(isPersonEverything),
                useProxyPatientToPersonCache: Boolean(scopedPersonIds?.length),
                everythingChunkIndex
            });
            if (filterTemplateCustomQuery) {
                let customParentQuery = [];
                parentLookupField = filterTemplateCustomQuery.fieldForParentLookup;

                // Subscription resources link to the member via the Person _uuid stored under the
                // client_person_id system, so their customQuery is templated against the Persons
                // discovered during the clinical fetch rather than the base Patient identifiers.
                const customQueryIdentifiers = filterTemplateCustomQuery.matchPerson
                    ? personResourceIdentifiers
                    : parentResourceIdentifiers;

                // No Person discovered means no subscription can be attributed to this request.
                // Skip the resource type rather than falling through to an unrestricted query.
                if (filterTemplateCustomQuery.matchPerson && customQueryIdentifiers.length === 0) {
                    continue;
                }

                customQueryIdentifiers.forEach((customQueryIdentifier) => {
                    let identifierQuery = filterTemplateCustomQuery.query;
                    filterTemplateCustomQuery.requiredValues.forEach((requiredValue) => {
                        if (!customQueryIdentifier[requiredValue]) {
                            throw new Error(`${requiredValue} is not present in parent resource identifier`);
                        }
                        identifierQuery = identifierQuery.replace(
                            `{${requiredValue}}`, escapeForJsonTemplate(customQueryIdentifier[requiredValue])
                        );
                    })
                    customParentQuery.push(JSON.parse(identifierQuery));
                });

                if (filterTemplateCustomQuery.includeProxyPatient && proxyPatientIds.length > 0) {
                    proxyPatientIds.forEach((proxyPatientId) => {
                        let proxyPatientIdentifier = {
                            id: proxyPatientId,
                            resourceType: 'Patient'
                        }
                        if (isUuid(proxyPatientId)) {
                            proxyPatientIdentifier.idType = '_uuid';
                        }
                        else {
                            proxyPatientIdentifier.idType = '_sourceId';
                        }
                        let patientQuery = filterTemplateCustomQuery.proxyPatientQuery;
                        filterTemplateCustomQuery.proxyPatientRequiredValues.forEach((requiredValue) => {
                            if (!proxyPatientIdentifier[requiredValue]) {
                                throw new Error(`${requiredValue} is not present in proxy patient resource identifier`);
                            }
                            patientQuery = patientQuery.replace(
                                `{${requiredValue}}`, escapeForJsonTemplate(proxyPatientIdentifier[requiredValue])
                            );
                        });
                        customParentQuery.push(JSON.parse(patientQuery));
                    });
                }

                if (httpContext.get(HTTP_CONTEXT_KEYS.CONSENTED_PROA_DATA_ACCESSED) && query.$or?.length > 0 && query.$or.every(q => q.$and?.length > 0)) {
                    for (const orQuery of query.$or) {
                        if (customParentQuery.length == 1) {
                            orQuery.$and.push(customParentQuery[0]);
                        } else if (customParentQuery.length > 1) {
                            orQuery.$and.push({ $or: customParentQuery });
                        } else {
                            continue;
                        }
                    }
                } else {
                    if (customParentQuery.length == 1) {
                        query.$and = query.$and || [];
                        query.$and.push(customParentQuery[0]);
                    } else if (customParentQuery.length > 1) {
                        if (query.$or?.length > 0) {
                            // Never concat into an existing top-level $or (e.g. the access-index
                            // filter): the parent filter would become an alternative to it
                            // instead of a restriction.
                            query.$and = query.$and || [];
                            query.$and.push({ $or: customParentQuery });
                        } else {
                            query.$or = customParentQuery;
                        }
                    } else {
                        continue;
                    }
                }

                query = MongoQuerySimplifier.simplifyFilter({ filter: query });
            }

            // When the original request was Person $everything, restrict the returned Person
            // resources to only the ids explicitly requested (the reverse `link.target` search
            // above can otherwise surface other Person resources linked to the same patient(s)).
            if (relatedResourceType === 'Person' && scopedPersonIds?.length > 0) {
                query.$and = query.$and || [];
                query.$and.push(FilterById.getListFilter(scopedPersonIds));
                query = MongoQuerySimplifier.simplifyFilter({ filter: query });
            }

            if (!parentLookupField) {
                const searchParameterName = filterTemplateParam.split('=')[0];

                /**
                 * @type {string}
                 */
                parentLookupField = this.searchParametersManager.getFieldNameForSearchParameter(
                    relatedResourceType,
                    searchParameterName
                );

                if (!parentLookupField) {
                    throw new Error(
                        `${searchParameterName} is not a valid search parameter for resource ${relatedResourceType}`
                    );
                }
            }

            const options = {};
            let projection = {}
            if (useUuidProjection) {
                projection = deepcopy(this.uuidProjection);
                projection[parentLookupField] = 1;
                if (relatedResourceType === 'Group' && this.configManager.enableExtendedGroup) {
                    // an extended Group has no member[]; _extended is how its parent match and tag are resolved
                    projection[MONGO_GROUP_EXTENDED_FIELD] = 1;
                }
                if (parsedArgs._since) {
                    projection.meta = {
                        lastUpdated: 1
                    }
                }
            }

            // also exclude _id so if there is a covering index the query can be satisfied from the covering index
            projection._id = 0;
            options.projection = projection;

            optionsForQueries.push(options);

            /**
             * @type {number}
             */
            const maxMongoTimeMS = this.configManager.mongoTimeout;
            const databaseQueryManager = this.databaseQueryFactory.createQuery({
                resourceType: relatedResourceType,
                base_version
            });

            let cursor = await databaseQueryManager.findAsync({ query, options });
            cursor = cursor.maxTimeMS({ milliSecs: maxMongoTimeMS });

            if (httpContext.get(HTTP_CONTEXT_KEYS.CONSENTED_PROA_DATA_ACCESSED)) {
                // set index hint for patient filter
                if (relatedResource.indexHintName) {
                    cursor = cursor.hint({ indexHint: relatedResource.indexHintName });
                }
            }

            /**
             * @type {import('mongodb').Document[]}
             */
            const explanations = (explain || debug) ? await cursor.explainAsync() : [];
            if (explain) {
                // if explain is requested then don't return any results
                cursor = cursor.limit(1);
            }
            const collectionName = cursor.getCollection();

            const promiseResult = this.processCursorAsync({
                cursor,
                requestInfo,
                responseStreamer,
                parentParsedArgs: parsedArgs,
                bundleEntryIdsProcessedTracker,
                nonClinicalReferencesExtractor,
                parentResourcesProcessedTracker,
                parentLookupField,
                proxyPatientIds: proxyPatientIds || [],
                everythingRelatedResourceManager,
                parentResourceType,
                useUuidProjection,
                resourceMapper,
                cachedStreamer,
                personResourceIdentifierMap,
                personResourceIdentifiers,
                streamedResources,
                viewControlExcludeMap: resourceToExcludeIdsMap
            })

            parallelProcess.push(markHandled(promiseResult))

            queryItems.push(new QueryItem({
                query,
                resourceType: relatedResourceType,
                collectionName,
                explanations
            }))
            // lookups the rewriters ran to build this query (e.g. GroupMember) are listed with it in _debug / _explain
            pushAll(additionalRewriteQueries, relatedRewriteQueries);
        }

        const result = await settleAllOrThrow(parallelProcess);
        result.forEach(entry => {
            pushAll(bundleEntries, entry.bundleEntries);
        })


        return {
            entities: bundleEntries,
            queryItems,
            optionsForQueries,
            additionalRewriteQueries,
            streamedResources
        }
    }

    /**
     * Whether the roster of an extended Group (GroupMember_4_0_0) has any of the given parents as a
     * member. Stands in for the inline member[] check, which an extended Group cannot satisfy.
     * One indexed lookup per Group (groupUuid + member.entity._uuid), memoised for the caller's cursor.
     * @param {{
     *  base_version: string,
     *  groupUuid: string,
     *  parentReferences: string[],
     *  memberOfParentsByGroupUuid: Map<string, boolean>
     * }} options
     * @return {Promise<boolean>}
     */
    async isExtendedGroupMemberOfParentsAsync({
        base_version,
        groupUuid,
        parentReferences,
        memberOfParentsByGroupUuid
    }) {
        if (memberOfParentsByGroupUuid.has(groupUuid)) {
            return memberOfParentsByGroupUuid.get(groupUuid);
        }
        let isMember = false;
        if (parentReferences.length > 0) {
            const { groupUuids } = await this.mongoGroupMemberRepository.findGroupUuidsByMemberQueryAsync({
                base_version,
                query: { groupUuid, 'member.entity._uuid': { $in: parentReferences } },
                maxTimeMS: this.configManager.mongoTimeout
            });
            isMember = groupUuids.length > 0;
        }
        memberOfParentsByGroupUuid.set(groupUuid, isMember);
        return isMember;
    }

    /**
     * Fetches the data from cursor and streams it
     * @param {{
     *  cursor: import('../../dataLayer/databaseCursor').DatabaseCursor,
     *  requestInfo: FhirRequestInfo,
     *  responseStreamer: BaseResponseStreamer,
     *  parentParsedArgs: ParsedArgs,
     *  bundleEntryIdsProcessedTracker: ResourceProccessedTracker|undefined,
     *  resourceIdentifiers: ResourceIdentifier[] | null,
     *  nonClinicalReferencesExtractor: NonClinicalReferencesExtractor | null,
     *  parentResourcesProcessedTracker?: ResourceProccessedTracker,
     *  parentLookupField?: string,
     *  proxyPatientIds?: string[],
     *  parentResourceType?: string,
     *  everythingRelatedResourceManager: EverythingRelatedResourceManager,
     *  useUuidProjection: boolean,
     *  resourceMapper?: ResourceMapper,
     *  cachedStreamer?: CachedFhirResponseStreamer|null,
     *  personResourceIdentifierMap?: Map<string, ResourceIdentifier>|null,
     *  personResourceIdentifiers?: ResourceIdentifier[],
     *  streamedResources?: {_uuid: string, resourceType: string}[],
     *  viewControlExcludeMap?: {[resourceType: string]: string[]},
     * }} options
     * @return {Promise<{ bundleEntries: BundleEntry[], streamedResources: {_uuid: string, resourceType: string}[]}>}
     */
    async processCursorAsync(options) {
        try {
            return await this.iterateCursorAsync(options);
        } finally {
            // Release the server-side cursor (and its pooled connection) even when iteration stops
            // early, e.g. the client disconnected. close() is a no-op on an exhausted cursor.
            try {
                await options.cursor.close();
            } catch (e) {
                logError('Error closing $everything cursor', { error: e });
            }
        }
    }

    /**
     * Throws when the client has gone, so in-flight $everything work stops instead of running to completion
     * @param {{responseStreamer?: BaseResponseStreamer|null}} options
     * @throws {ClientDisconnectedError}
     */
    assertClientConnected({ responseStreamer }) {
        if (responseStreamer?.isClientGone()) {
            throw new ClientDisconnectedError();
        }
    }

    /**
     * Like assertClientConnected, but when the client is gone it first waits for fetches already started
     * to stop (each stops at its own next check), so none is left running, e.g. writing to the cache,
     * after the caller has cleaned up.
     * @param {{responseStreamer?: BaseResponseStreamer|null, pending: Promise[]}} options
     * @throws {ClientDisconnectedError}
     */
    async assertClientConnectedAfterSettlingAsync({ responseStreamer, pending }) {
        if (responseStreamer?.isClientGone()) {
            await Promise.allSettled(pending);
            throw new ClientDisconnectedError();
        }
    }

    /**
     * Iterates the cursor and streams its resources; see processCursorAsync
     * @param {Parameters<EverythingHelper['processCursorAsync']>[0]} options
     * @return {Promise<{ bundleEntries: BundleEntry[], streamedResources: {_uuid: string, resourceType: string}[]}>}
     */
    async iterateCursorAsync({
        cursor,
        requestInfo,
        responseStreamer,
        parentParsedArgs,
        bundleEntryIdsProcessedTracker,
        resourceIdentifiers,
        nonClinicalReferencesExtractor,
        parentResourcesProcessedTracker,
        parentLookupField,
        proxyPatientIds,
        parentResourceType,
        everythingRelatedResourceManager,
        useUuidProjection,
        resourceMapper = new ResourceMapper(),
        cachedStreamer = null,
        personResourceIdentifierMap = null,
        personResourceIdentifiers = [],
        streamedResources = [],
        viewControlExcludeMap = {}
    }) {
        /**
         * @type {BundleEntry[]}
         */
        const bundleEntries = [];
        /**
         * extended Group _uuid -> whether the roster has one of this request's parents
         * @type {Map<string, boolean>}
         */
        const memberOfParentsByGroupUuid = new Map();
        // the caller's patient ids when the token has a patient/ scope, else undefined
        const patientScopeIds = await this.patientScopeManager.getPatientScopeIdsForRequestAsync({
            base_version: parentParsedArgs.base_version, requestInfo
        });
        while (await cursor.hasNext()) {
            this.assertClientConnected({ responseStreamer });
            /**
             * element
             * @type {Resource|null}
             */
            let startResource = await cursor.next();
            if (startResource) {
                /**
                 * @type {BundleEntry}
                 */

                startResource = await this.databaseAttachmentManager.transformAttachments(
                    startResource, RETRIEVE
                );
                startResource = await this.base64DataManager.transformAsync(
                    startResource, BLOB_OP.RETRIEVE
                );
                let current_entity = {
                    id: startResource._sourceId,
                    resource: startResource
                };


                let sendResource = true;
                if (parentResourceType) {
                    assertIsValid(proxyPatientIds, 'proxyPatientIds should be present');
                    assertIsValid(parentLookupField, 'parentLookupField should be present');
                    assertIsValid(parentResourcesProcessedTracker, 'parentResourcesProcessedTracker should be present');
                    const properties = this.getPropertiesForEntity({
                        resource: startResource, property: parentLookupField
                    });

                    // the reference property can be a single item or an array. Remove the sourceAssigningAuthority
                    // from references before matching.
                    /**
                     * @type {string[]}
                     */
                    let references = properties
                        .flatMap(r => this.getReferencesFromPropertyValue({ propertyValue: r }))
                        .filter(r => r !== undefined).map(r => r.split('|')[0]);

                    // for handling case when searching using sourceid of proxy patient
                    /**
                     * @type {string[]}
                     */
                    let referenceWithSourceIds = []
                    if (proxyPatientIds) {
                        // supportLegacyId should be true for proxy patient
                        referenceWithSourceIds = properties
                            .flatMap(r => this.getReferencesFromPropertyValue({ propertyValue: r, supportLegacyId: true }))
                            .filter(r => r !== undefined).map(r => r.split('|')[0]);
                    }

                    /**
                     * @type {ResourceIdentifier[]}
                     */
                    let matchingParentReferences = [];

                    /**
                     * @type {Set<string>}
                     */
                    let parentReferenceKeys = parentResourcesProcessedTracker.uuidSet;

                    // Subscription resources carry the parent as a bare id inside extension/identifier
                    // rather than as a reference. They resolve by Person identity, so validate the
                    // client_person_id against the Persons this request discovered -- the accompanying
                    // source_patient_id may name a patient no longer linked to that Person.
                    if (
                        references.length == 0 &&
                        SUBSCRIPTION_RESOURCES_REFERENCE_FIELDS.includes(parentLookupField)
                    ) {
                        const keyMap = SUBSCRIPTION_RESOURCES_REFERENCE_KEY_MAP[parentLookupField];
                        properties.flat().forEach((r) => {
                            if (r[keyMap.key] === SUBSCRIPTION_RESOURCES_REFERENCE_SYSTEM.person) {
                                references.push(PERSON_REFERENCE_PREFIX + r[keyMap.value]);
                            }
                        });
                        parentReferenceKeys = new Set(
                            personResourceIdentifiers.map(
                                (personResourceIdentifier) =>
                                    `${personResourceIdentifier.resourceType}/${personResourceIdentifier._uuid}`
                            )
                        );
                    }

                    const referencesSet = new Set(references);
                    parentReferenceKeys.forEach(parentReference => {
                        if (referencesSet.has(parentReference)) {
                            matchingParentReferences.push(parentReference);
                        }
                    })

                    // if parent reference is present in child resource, then only send it in response
                    if (matchingParentReferences.length === 0) {
                        if (parentResourceType === 'Patient' && proxyPatientIds && proxyPatientIds.some(id => referenceWithSourceIds.includes(PATIENT_REFERENCE_PREFIX + id))) {
                            sendResource = true;
                        } else if (
                            this.configManager.enableExtendedGroup &&
                            startResource.resourceType === 'Group' &&
                            startResource[MONGO_GROUP_EXTENDED_FIELD] === true &&
                            await this.isExtendedGroupMemberOfParentsAsync({
                                base_version: parentParsedArgs.base_version,
                                groupUuid: startResource._uuid,
                                parentReferences: Array.from(parentReferenceKeys),
                                memberOfParentsByGroupUuid
                            })
                        ) {
                            // An extended Group's roster lives in GroupMember_4_0_0, not in member[], so the
                            // inline reference check above cannot match it; the roster lookup does.
                            sendResource = true;
                        } else {
                            sendResource = false;
                            const parentEntitiesString = Array.from(parentResourcesProcessedTracker.uuidSet).toString()
                            logError(
                                `No match found for parent entities ${parentEntitiesString} ` +
                                `using property ${parentLookupField} in ` +
                                'child entity ' +
                                `${current_entity.resourceType}/${current_entity._uuid}`, {}
                            );
                        }
                    }

                }

                if (sendResource) {
                    if (useUuidProjection) {
                        if (parentLookupField) {
                            // remove parent lookup field from result
                            let fieldTodelete = parentLookupField.split('.')[0];
                            delete current_entity.resource[fieldTodelete];
                        }
                        current_entity.id = current_entity.resource._uuid;
                        current_entity.resource.id = current_entity.resource._uuid;
                    }

                    const resourceIdentifier = new ResourceIdentifier(current_entity.resource);

                    // find references
                    if (nonClinicalReferencesExtractor) {
                        await nonClinicalReferencesExtractor.processResource(startResource);
                    }

                    // Collect Person identifiers so the subscription step can match on the Person
                    // _uuid (client_person_id). Kept OUTSIDE the bundleEntryIdsProcessedTracker guard:
                    // that tracker spans every id-chunk of the request while this map is per-chunk, so a
                    // Person first seen in an earlier chunk would never reach this chunk's subscription
                    // query -- which applies its own per-chunk view-control exclusions. The Map itself is
                    // the dedupe.
                    if (personResourceIdentifierMap && resourceIdentifier.resourceType === 'Person') {
                        personResourceIdentifierMap.set(resourceIdentifier._uuid, resourceIdentifier);
                    }

                    if (!bundleEntryIdsProcessedTracker.has(resourceIdentifier)) {
                        if (resourceIdentifiers) {
                            resourceIdentifiers.push(resourceIdentifier);
                        }
                        // check resource is allowed to be sent and either _since filter is not set or
                        // the last updated time of the resource is greater than the since filter
                        if (
                            everythingRelatedResourceManager.allowedToBeSent(resourceIdentifier.resourceType) &&
                            (!parentParsedArgs._since || current_entity.resource.meta.lastUpdated > parentParsedArgs._since)
                        ) {
                            if (useUuidProjection && parentParsedArgs._since) {
                                current_entity.resource.meta = null; // remove meta to avoid sending lastUpdated
                            }

                            const entryUuid = startResource._uuid;
                            const entryResourceType = startResource.resourceType;

                            // Apply resource mapper transformation
                            current_entity.resource = resourceMapper.map(current_entity.resource);

                            // if response streamer is present then write the entry to the response streamer
                            if (responseStreamer) {
                                if (cachedStreamer) {
                                    await cachedStreamer.writeBundleEntryToRedis({
                                        bundleEntry: current_entity
                                    });
                                }
                                [current_entity] = await this.enrichmentManager.enrichBundleEntriesAsync({
                                    entries: [current_entity],
                                    parsedArgs: parentParsedArgs,
                                    enrichmentContext: {
                                        userType: requestInfo.userType,
                                        actor: requestInfo.actor,
                                        viewControlExcludeMap,
                                        patientScopeIds
                                    }
                                });

                                await responseStreamer.writeBundleEntryAsync({
                                    bundleEntry: current_entity
                                });
                                // Track resource ID and type for audit logging
                                streamedResources.push({
                                    _uuid: entryUuid,
                                    resourceType: entryResourceType
                                });
                                // else push it to the bundle entries
                            } else {
                                bundleEntries.push(current_entity);
                            }
                        }
                        bundleEntryIdsProcessedTracker.add(resourceIdentifier);
                    }
                }
            }
        }

        return { bundleEntries, streamedResources }
    }

    /**
     * converts a query string into an args array
     * @param {string} resourceType
     * @param {string} queryString
     * @param {object} commonArgs
     * @return {ParsedArgs}
     */
    parseQueryStringIntoArgs({ resourceType, queryString, commonArgs = {} }) {
        const args = {};
        Object.assign(args, commonArgs, Object.fromEntries(new URLSearchParams(queryString)));
        args.base_version = VERSIONS['4_0_0'];
        return this.r4ArgsParser.parseArgs(
            {
                resourceType,
                args
            }
        );
    }

    /**
     * returns property values
     * @param {Resource} resource
     * @param {string} property Property to read
     * @param {string?} filterProperty Filter property (optional)
     * @param {string?} filterValue Filter value (optional)
     * @returns {Object[]}
     */
    getPropertiesForEntity({ resource, property, filterProperty, filterValue }) {
        const item = resource;
        if (property.includes('.')) { // this is a nested property so recurse down and find the value
            /**
             * @type {string[]}
             */
            const propertyComponents = property.split('.');
            /**
             * @type {Object[]}
             */
            let currentElements = [item];
            for (const propertyComponent of propertyComponents) {
                // find nested elements where the property is present and select the property
                currentElements = currentElements.filter(c => c[`${propertyComponent}`]).flatMap(c => c[`${propertyComponent}`]);
                if (currentElements.length === 0) {
                    return [];
                }
            }
            // if there is a filter then check that the last element has that value
            if (filterProperty) {
                currentElements = currentElements.filter(c => c[`${filterProperty}`] && c[`${filterProperty}`] === filterValue);
            }
            return currentElements;
        } else {
            return [item[`${property}`]];
        }
    }

    /**
     * retrieves references from the provided property.
     * Always returns an array of references whether the property value is an array or just an object
     * @param {Object || Object[]} propertyValue
     * @param {boolean} supportLegacyId By default false for everything
     * @return {string[]}
     */
    getReferencesFromPropertyValue({ propertyValue, supportLegacyId = false }) {
        if (this.configManager.supportLegacyIds && supportLegacyId) {
            // concat uuids and ids so we can search both in case some reference does not have
            // _sourceAssigningAuthority set correctly
            return Array.isArray(propertyValue)
                ? propertyValue.map(a => a._uuid).concat(propertyValue.map(a => a.reference))
                : [].concat([propertyValue._uuid]).concat([propertyValue.reference]);
        } else {
            return Array.isArray(propertyValue)
                ? propertyValue.map(a => a._uuid)
                : [].concat([propertyValue._uuid]);
        }
    }
}

module.exports = {
    EverythingHelper,
    escapeForJsonTemplate,
    getEverythingIdChunks,
    markHandled,
    pushAll,
    settleAllOrThrow
};
