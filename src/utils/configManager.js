const {isTrue, isTrueWithFallback} = require('./isTrue');
const { ConfigValueError } = require('./configValueError');
const {
    DEFAULT_CACHE_EXPIRY_TIME,
    DEFAULT_EVERYTHING_BATCH_SIZE,
    CONSENT_CATEGORY,
    DEFAULT_PAYLOAD_LIMIT
} = require('../constants');
const { DEFAULT_CLICKHOUSE } = require('../constants/groupConstants');
const { DEFAULT_ASSURANCE_MINIMUM_LEVEL } = require('./personLinkAssuranceLevel');
const { parseHistoryReplayConfig } = require('./historyReplayConfig');
const { logWarn } = require('../operations/common/logging');
const { getHeapStatistics } = require('v8');

const env = process.env;

/** Largest value each ATTACHMENT_SCAN_* number may take, so a typo cannot disable a limit. */
const ATTACHMENT_SCAN_UPPER_BOUNDS = Object.freeze({
    timeoutMs: 120000,
    maxBytes: 104857600,
    maxLeaves: 100,
    maxResourceBytes: 209715200,
    maxConcurrent: 64,
    maxConcurrentPerUser: 64,
    maxQueued: 1000,
    maxQueuedPerUser: 1000,
    breakerFailures: 1000,
    breakerOpenMs: 3600000
});

/**
 * Resource types never routed Kafka-first: a Group roster at a version is rebuilt from MongoDB
 * GroupMember history, so neither type can lose its MongoDB history write or read from ClickHouse yet.
 */
const HISTORY_KAFKA_UNSUPPORTED_RESOURCES = ['Group', 'GroupMember'];

const DEFAULT_COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES = 14 * 1024 * 1024;
// 16 MiB BSON limit minus room for the sidecar and the history wrapper
const MAX_COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES = 15 * 1024 * 1024;
const DEFAULT_COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES = 1024 * 1024 * 1024;
const DEFAULT_COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR = 4;
const MAX_COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR = 64;
const COMPOSITION_SECTION_HYDRATE_HEAP_SHARE = 0.25;
// the V8 heap limit of this process does not change after start, so the cap is computed once
const WORKER_HEAP_HYDRATE_CAP_BYTES = Math.floor(
    getHeapStatistics().heap_size_limit * COMPOSITION_SECTION_HYDRATE_HEAP_SHARE
);

class ConfigManager {
    /**
     * Helper method to parse comma-separated environment variables
     * Reduces duplication across configuration getters
     *
     * @param {string|undefined} envVar - Environment variable value
     * @param {Array} defaultValue - Default value if envVar is undefined
     * @returns {Array<string>} Parsed and trimmed array
     * @private
     */
    _parseCommaSeparatedList(envVar, defaultValue = []) {
        return (envVar && envVar.split(',').map(item => item.trim())) || defaultValue;
    }

    get customIndexesFilePath() {
        return env.CUSTOM_INDEXES_FILE_PATH || null;
    }

    get useAccessIndex() {
        return isTrue(env.USE_ACCESS_INDEX);
    }

    /**
     * @return {string[]|null}
     */
    get requiredFiltersForAuditEvent() {
        return (
            env.REQUIRED_AUDIT_EVENT_FILTERS && env.REQUIRED_AUDIT_EVENT_FILTERS.split(',')
                .map((col) => col.trim())
        ) || null;
    }

    /**
     * @description The max range period for which AuditEvent is to queried.
     * @return {number}
     */
    get auditEventMaxRangePeriod() {
        return env.AUDIT_EVENT_MAX_RANGE_PERIOD ? Number(env.AUDIT_EVENT_MAX_RANGE_PERIOD) : 30;
    }

    /**
     * whether to stream the response
     * @return {boolean}
     */
    get streamResponse() {
        return isTrue(env.STREAM_RESPONSE);
    }

    get doNotRequirePersonOrPatientIdForPatientScope() {
        return isTrue(env.DO_NOT_REQUIRE_PERSON_OR_PATIENT_FOR_PATIENT_SCOPE);
    }

    /**
     * whether to log each read by a patient-scoped token of a resource type that has no patient
     * or person filter. Changes no response; off by default.
     * @return {boolean}
     */
    get logPatientScopeNonPatientResourceReads() {
        return isTrue(env.LOG_PATIENT_SCOPE_NON_PATIENT_RESOURCE_READS);
    }

    /**
     * current environment value
     * @return {string|null}
     */
    get environmentValue() {
        return env.ENVIRONMENT || '';
    }

    /**
     * Whether K8sClient derives its namespace from environmentValue instead of
     * reading it from the kube config context. Defaults to true.
     * @return {boolean}
     */
    get useEnvironmentValueForK8sNamespace() {
        return isTrueWithFallback(env.USE_ENVIRONMENT_VALUE_FOR_K8S_NAMESPACE, true);
    }

    /**
     * current hostname value
     * @return {string|null}
     */
    get hostnameValue() {
        return env.HOSTNAME || '';
    }

    /**
     * docker image
     * @return {string|null}
     */
    get dockerImageValue() {
        return env.DOCKER_IMAGE || '';
    }

    /**
     * @param {string} resourceType
     * @returns {string[]}
     */
    accessTagsIndexed(resourceType) {
        let indexList = (
            env.ACCESS_TAGS_INDEXED && env.ACCESS_TAGS_INDEXED.split(',')
                .map((col) => col.trim())
        ) || [];

        switch (resourceType) {
            case 'Encounter':
                indexList = indexList.concat(
                    (
                        env.ACCESS_TAGS_INDEXED_ENCOUNTER && env.ACCESS_TAGS_INDEXED_ENCOUNTER.split(',')
                            .map((col) => col.trim())
                    ) || []
                );
                break;
            case 'ExplanationOfBenefit':
                indexList = indexList.concat(
                    (
                        env.ACCESS_TAGS_INDEXED_EXPLANATIONOFBENEFIT && env.ACCESS_TAGS_INDEXED_EXPLANATIONOFBENEFIT.split(',')
                            .map((col) => col.trim())
                    ) || []
                );
                break;
            case 'Location':
                indexList = indexList.concat(
                    (
                        env.ACCESS_TAGS_INDEXED_LOCATION && env.ACCESS_TAGS_INDEXED_LOCATION.split(',')
                            .map((col) => col.trim())
                    ) || []
                );
                break;
            case 'Organization':
                indexList = indexList.concat(
                    (
                        env.ACCESS_TAGS_INDEXED_ORGANIZATION && env.ACCESS_TAGS_INDEXED_ORGANIZATION.split(',')
                            .map((col) => col.trim())
                    ) || []
                );
                break;
            case 'Person':
                indexList = indexList.concat(
                    (
                        env.ACCESS_TAGS_INDEXED_PERSON && env.ACCESS_TAGS_INDEXED_PERSON.split(',')
                            .map((col) => col.trim())
                    ) || []
                );
                break;
            case 'Practitioner':
                indexList = indexList.concat(
                    (
                        env.ACCESS_TAGS_INDEXED_PRACTITIONER && env.ACCESS_TAGS_INDEXED_PRACTITIONER.split(',')
                            .map((col) => col.trim())
                    ) || []
                );
                break;
            case 'PractitionerRole':
                indexList = indexList.concat(
                    (
                        env.ACCESS_TAGS_INDEXED_PRACTITIONER_ROLE && env.ACCESS_TAGS_INDEXED_PRACTITIONER_ROLE.split(',')
                            .map((col) => col.trim())
                    ) || []
                );
                break;
        }
        return indexList;
    }

    /**
     * Whether Patient/Person/Practitioner search should route eligible queries through the
     * MongoDB Atlas Search index (`hybrid-full-text-search`) instead of the regex-based path.
     * Gated per resource type; default false everywhere. See
     * docs/adr/0003-atlas-search-for-patient-person-practitioner-lookup.md
     * @param {string} resourceType
     * @returns {boolean}
     */
    isAtlasSearchEnabled(resourceType) {
        switch (resourceType) {
            case 'Patient':
                return isTrue(env.ATLAS_SEARCH_ENABLED_PATIENT);
            case 'Person':
                return isTrue(env.ATLAS_SEARCH_ENABLED_PERSON);
            case 'Practitioner':
                return isTrue(env.ATLAS_SEARCH_ENABLED_PRACTITIONER);
            default:
                return false;
        }
    }

    /**
     * Whether the Atlas Search pipeline should sort natively inside the `$search` stage
     * (by relevance score, then `defaultSortId` as a tie-break) instead of appending a
     * separate `$sort` aggregation stage. Requires `defaultSortId` (`_uuid`) to be mapped as a
     * sortable (`token`-type) field in the `hybrid-full-text-search` index -- independent of,
     * and default-off separately from, `isAtlasSearchEnabled`, so the index change and this
     * code path can roll out to each environment on their own schedules. See
     * docs/adr/0003-atlas-search-for-patient-person-practitioner-lookup.md Decision Log #8.
     * @returns {boolean}
     */
    get isAtlasSearchNativeSortEnabled() {
        return isTrue(env.ATLAS_SEARCH_NATIVE_SORT_ENABLED);
    }

    /**
     * When true, a search page with fewer entries than the limit, and no more rows in storage,
     * has no next link, because the last row's id is not a cursor when results are sorted by
     * something else. Default false preserves the response shape from before this check was added
     * (the last short page keeps its next link), which clients that merge pages depend on.
     * @return {boolean}
     */
    get omitNextOnShortPage() {
        return isTrue(env.OMIT_NEXT_ON_SHORT_PAGE);
    }

    /**
     * username for kafka auth
     * @return {string|null}
     */
    get kafkaUserName() {
        return env.KAFKA_SASL_USERNAME || null;
    }

    /**
     * password for kafka auth
     * @return {string|null}
     */
    get kafkaPassword() {
        return env.KAFKA_SASL_PASSWORD || null;
    }

    /**
     * auth mechanism for kafka auth
     * @return {string|undefined}
     */
    get kafkaAuthMechanism() {
        return env.KAFKA_SASL_MECHANISM || 'aws';
    }

    /**
     * client id for kafka auth
     * @return {string|undefined}
     */
    get kafkaClientId() {
        return env.KAFKA_CLIENT_ID;
    }

    /**
     * get brokers for kafka
     * @return {string[]}
     */
    get kafkaBrokers() {
        return env.KAFKA_URLS ? env.KAFKA_URLS.split(',') : [];
    }

    /**
     * whether to use ssl for kafka
     * @return {boolean}
     */
    get kafkaUseSsl() {
        return isTrue(env.KAFKA_SSL);
    }

    /**
     * whether to use SASL for kafka
     * @return {boolean}
     */
    get kafkaUseSasl() {
        return isTrue(env.KAFKA_SASL);
    }

    /**
     * whether to send events to kafka
     * @return {boolean}
     */
    get kafkaEnableEvents() {
        return isTrue(env.ENABLE_EVENTS_KAFKA);
    }

    /**
     * whether to send bulk export events to kafka
     * @return {boolean}
     */
    get kafkaEnableExportEvents() {
        return isTrue(env.ENABLE_BULK_EXPORT_KAFKA_EVENTS);
    }

    /**
     *  whether to send fhir operation usage events to kafka
     */
    get kafkaEnableFhirOperationUsageEvents() {
        return isTrue(env.ENABLE_FHIR_OPERATION_USAGE_KAFKA_EVENTS);
    }

    /**
     *  whether to request composition regeneration on manual person patient link/unlink
     */
    get kafkaEnablePersonPatientManualLinkingEvents() {
        return isTrue(env.ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS);
    }

    /**
     * list of resources for which kafka events are enabled
     * @return {boolean}
     */
    get kafkaEnabledResources() {
        return (
            (
                env.KAFKA_ENABLED_RESOURCES && env.KAFKA_ENABLED_RESOURCES.split(',')
                    .map((col) => col.trim())
            ) || ['Consent', 'ExportStatus']
        );
    }

    get enablePatientDataChangeEvents() {
        return isTrue(env.ENABLE_PATIENT_DATA_CHANGE_EVENTS);
    }

    get enablePersonDataChangeEvents() {
        return isTrue(env.ENABLE_PERSON_DATA_CHANGE_EVENTS);
    }

    get patientDataChangeEventTopic() {
        return env.PATIENT_DATA_CHANGE_EVENT_TOPIC || 'fhir.patient_data.change.events';
    }

    get personDataChangeEventTopic() {
        return env.PERSON_DATA_CHANGE_EVENT_TOPIC || 'fhir.person_data.change.events';
    }

    /**
     * gets url to person matching service
     * @return {string|undefined}
     */
    get personMatchingServiceUrl() {
        return env.PERSON_MATCHING_SERVICE_URL;
    }

    /**
     * gets client id for person matching service OAuth
     * @return {string|undefined}
     */
    get personMatchingServiceClientId() {
        return env.PERSON_MATCHING_SERVICE_CLIENT_ID;
    }

    /**
     * gets client secret for person matching service OAuth
     * @return {string|undefined}
     */
    get personMatchingServiceClientSecret() {
        return env.PERSON_MATCHING_SERVICE_CLIENT_SECRET;
    }

    /**
     * gets token URL for person matching service OAuth
     * @return {string|undefined}
     */
    get personMatchingServiceTokenUrl() {
        return env.PERSON_MATCHING_SERVICE_TOKEN_URL;
    }

    /**
     * whether to create index when we create a collection
     * @returns {boolean}
     */
    get createIndexOnCollectionCreation() {
        return isTrue(env.CREATE_INDEX_ON_COLLECTION_CREATION);
    }

    /**
     * whether to handle concurrency
     * @return {boolean}
     */
    get handleConcurrency() {
        return !isTrue(env.SKIP_HANDLE_CONCURRENCY);
    }

    /**
     * number to times to retry an update
     * @returns {number}
     */
    get replaceRetries() {
        return env.REPLACE_RETRIES || 10;
    }

    /**
     * whether to return data as bundle
     * @return {boolean}
     */
    get enableReturnBundle() {
        return isTrue(env.RETURN_BUNDLE);
    }

    /**
     * The default sort id currently used
     */
    get defaultSortId() {
        return env.DEFAULT_SORT_ID || '_uuid';
    }

    /**
     * whether to support legacy id support in queries
     * @return {boolean}
     */
    get supportLegacyIds() {
        if (env.SUPPORT_LEGACY_IDS === null || env.SUPPORT_LEGACY_IDS === undefined) {
            return true;
        }
        return isTrue(env.SUPPORT_LEGACY_IDS);
    }

    /**
     * Whether meta.source tags are required
     * @return {boolean}
     */
    get requireMetaSourceTags() {
        if (env.REQUIRE_META_SOURCE_TAGS === null || env.REQUIRE_META_SOURCE_TAGS === undefined) {
            return true;
        }
        return isTrue(env.REQUIRE_META_SOURCE_TAGS);
    }

    /**
     * Specifies the number of ids to process in parallel in $graph.  If number of ids passed
     * is greater than this number than we fall back to processing in serial to save memory
     * @return {number}
     */
    get graphBatchSize() {
        return env.GRAPH_BATCH_SIZE || 10;
    }

    /**
     * Specifies the max numbers of parallel process at a time for fetching/streaming resources
     * @return {number}
     */
    get everythingMaxParallelProcess() {
        return parseInt(env.EVERYTHING_MAX_PARALLEL_PROCESS, 10) || 10;
    }

    /**
     * Specifies the number of ids to process in parallel in $everything.  If number of ids passed
     * is greater than this number than we fall back to processing in serial to save memory
     * @return {number}
     */
    get everythingBatchSize() {
        // EVERYTHING_BATCH_SZIE is a historical misspelling, kept as a fallback
        const configuredSize =
            parseInt(env.EVERYTHING_BATCH_SIZE, 10) || parseInt(env.EVERYTHING_BATCH_SZIE, 10);
        // zero, negative and non-numeric values cannot be used to split ids into batches
        return configuredSize > 0 ? configuredSize : DEFAULT_EVERYTHING_BATCH_SIZE;
    }

    /**
     * returns enabled gridFs resources list
     * @returns {string[]}
     */
    get enabledGridFsResources() {
        const gridFsResources = env.GRIDFS_RESOURCES ? env.GRIDFS_RESOURCES.split(',') : [];
        // restrict gridFs resources to DocumentReference
        if (
            gridFsResources.length > 1 ||
            (gridFsResources.length === 1 && gridFsResources[0] !== 'DocumentReference')
        ) {
            throw new Error('Only DocumentReference is supported as a GridFS resource');
        }
        return gridFsResources;
    }

    /**
     * Specifies whether to Consent based data access enabled.
     * @return {boolean}
     */
    get enableConsentedProaDataAccess() {
        return isTrue(env.ENABLE_CONSENTED_PROA_DATA_ACCESS);
    }

    /**
     * Specifies allowed connection types for consent data sharing.
     * @return {string[]}
     */
    /**
     * `<ResourceType>:<operation>` pairs a delegated Organization actor may call; `*` matches any
     * resource type. Can only narrow DELEGATED_ACCESS.ALLOWED_OPERATIONS, never widen it.
     * @return {Set<string>}
     */
    get delegatedOrganizationActorAllowedOperations() {
        return new Set(
            this._parseCommaSeparatedList(env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS, ['Person:everything'])
                .filter(Boolean)
        );
    }

    get getConsentConnectionTypesList() {
        return env.CONSENT_CONNECTION_TYPES_LIST ? env.CONSENT_CONNECTION_TYPES_LIST.split(',') : ['proa'];
    }

    /**
     * Specifies "provision.class.code" for the Data sharing Consent
     * @return {string[]}
     */
    get getDataSharingConsentCodes() {
        return env.DATA_SHARING_CONSENT_CODES ? env.DATA_SHARING_CONSENT_CODES.split(',') : ['dataSharing'];
    }

    /**
     * Specifies maximum buffer when streaming data
     * https://nodejs.org/docs/latest-v18.x/api/stream.html#buffering
     * @returns {number}
     */
    get streamingHighWaterMark() {
        return env.STREAMING_HIGH_WATER_MARK || 100;
    }

    /**
     * whether to log inside our streaming.  Very verbose so don't set in production
     * @returns {boolean}
     */
    get logStreamSteps() {
        return isTrue(env.LOG_STREAM_STEPS);
    }

    /**
     * url to fhir validation service e.g., http://localhost:8080/fhir/
     * @returns {string|undefined}
     */
    get fhirValidationUrl() {
        return env.FHIR_VALIDATION_URL;
    }

    /**
     * Batch size for parallel fetching/updating profiles in HAPI Fhir
     */
    get batchSizeForRemoteFhir() {
        return Number(env.REMOTE_FHIR_REQUEST_BATCH_SIZE) || 10;
    }

    /**
     * returns the size of payload that should be acceptable
     * @returns {string}
     */
    get payloadLimit() {
        return env.PAYLOAD_LIMIT || DEFAULT_PAYLOAD_LIMIT;
    }

    /**
     * returns the request timeout in ms
     * @returns {number}
     */
    get requestTimeoutMs() {
        return (parseInt(env.EXTERNAL_REQUEST_TIMEOUT_SEC) || 30) * 1000;
    }

    /**
     * number of reverse proxy hops to trust for express's 'trust proxy' setting
     * @returns {number}
     */
    get trustProxyHopCount() {
        const value = env.TRUST_PROXY_HOP_COUNT?.trim();
        const hopCount = Number(value);
        return value && Number.isInteger(hopCount) && hopCount >= 0
            ? hopCount
            : 20;
    }

    /**
     * whether to enable stats endpoint
     * @returns {boolean}
     */
    get enableStatsEndpoint() {
        if (env.ENABLE_STATS_ENDPOINT === null || env.ENABLE_STATS_ENDPOINT === undefined) {
            return false;
        }

        return isTrue(env.ENABLE_STATS_ENDPOINT);
    }

    /**
     * whether to enable graphql playground
     * @returns {boolean}
     */
    get enableGraphQLPlayground() {
        if (env.ENABLE_GRAPHQL_PLAYGROUND === null || env.ENABLE_GRAPHQL_PLAYGROUND === undefined) {
            return true;
        }
        return isTrue(env.ENABLE_GRAPHQL_PLAYGROUND);
    }

    /**
     * whether to enable graphqlv2
     * @returns {boolean}
     */
    get enableGraphQLV2() {
        if (env.ENABLE_GRAPHQLV2 === null || env.ENABLE_GRAPHQLV2 === undefined) {
            return false;
        }
        return isTrue(env.ENABLE_GRAPHQLV2);
    }

    /**
     * whether to enable graphqlv2 playground
     * @returns {boolean}
     */
    get enableGraphQLV2Playground() {
        if (env.ENABLE_GRAPHQLV2_PLAYGROUND === null || env.ENABLE_GRAPHQLV2_PLAYGROUND === undefined) {
            return false;
        }
        return isTrue(env.ENABLE_GRAPHQLV2_PLAYGROUND);
    }

    /**
     * whether to enable the /mcp (Model Context Protocol) endpoint
     * @returns {boolean}
     */
    get enableMcp() {
        if (env.ENABLE_MCP === null || env.ENABLE_MCP === undefined) {
            return false;
        }
        return isTrue(env.ENABLE_MCP);
    }

    /**
     * returns the batch size used in dataloader to fetch resources
     * @returns {number}
     */
    get graphQLFetchResourceBatchSize() {
        return parseInt(env.GRAPHQL_FETCH_RESOURCE_BATCH_SIZE) || 50;
    }

    /**
     * whether to read audit event data from archive
     * @returns {boolean}
     */
    get enableAuditEventArchiveRead() {
        if (env.AUDIT_EVENT_ONLINE_ARCHIVE_ENABLE_READ === null || env.AUDIT_EVENT_ONLINE_ARCHIVE_ENABLE_READ === undefined) {
            return false;
        }
        return isTrue(env.AUDIT_EVENT_ONLINE_ARCHIVE_ENABLE_READ);
    }

    /**
     * True only when every field needed to reach the fhir-notes-vector-store cluster and its
     * Atlas Search index is present, AND the ENABLE_FULL_TEXT_SEARCH flag is explicitly on. The
     * flag is separate from connection config so an operator can deploy the connection ahead of a
     * rollout and flip this one flag to enable/disable, or use it as an emergency kill switch
     * without touching connection env vars (mirrors enableAuditEventArchiveRead's pattern above).
     * `_content` search and derived-text enrichment/reverse-lookup are all gated on this.
     *
     * `../config` is required lazily here (rather than at module scope) so that merely importing
     * `ConfigManager` doesn't pull in `config.js`'s unconditional `require('@sentry/node')` for
     * every consumer - that transitive weight surprised at least one existing unit test that
     * mocks `fs` and broke when Sentry's own `require('node:fs')` picked up the same mock.
     * @returns {boolean}
     */
    get fhirNotesFullTextSearchConfigured() {
        if (!isTrue(env.ENABLE_FULL_TEXT_SEARCH)) {
            return false;
        }
        const { fhirNotesMongoConfig } = require('../config');
        return Boolean(
            fhirNotesMongoConfig.connection &&
            fhirNotesMongoConfig.db_name &&
            fhirNotesMongoConfig.collection_name &&
            fhirNotesMongoConfig.index_name
        );
    }

    get fhirNotesMongoCollectionName() {
        const { fhirNotesMongoConfig } = require('../config');
        return fhirNotesMongoConfig.collection_name;
    }

    get fhirNotesTextSearchIndexName() {
        const { fhirNotesMongoConfig } = require('../config');
        return fhirNotesMongoConfig.index_name;
    }

    /**
     * whether to write access logs to MongoDB
     * @return {boolean}
     */
    get enableAccessLogsMongoDB() {
        if (env.ENABLE_ACCESS_LOGS_MONGODB === null || env.ENABLE_ACCESS_LOGS_MONGODB === undefined) {
            return true;
        }
        return isTrue(env.ENABLE_ACCESS_LOGS_MONGODB);
    }

    get enableAccessLogs() {
        return this.enableAccessLogsMongoDB || this.enableAccessLogsClickHouse;
    }

    /**
     * whether audit event logging is enabled
     * @return {boolean}
     */
    get enableAccessAuditEvent() {
        if (env.ENABLE_ACCESS_AUDIT_EVENT === null || env.ENABLE_ACCESS_AUDIT_EVENT === undefined) {
            return true;
        }
        return isTrue(env.ENABLE_ACCESS_AUDIT_EVENT);
    }

    /**
     * whether to write access logs to ClickHouse
     * @return {boolean}
     */
    get enableAccessLogsClickHouse() {
        return isTrue(env.ENABLE_ACCESS_LOGS_CLICKHOUSE) && this.enableClickHouse;
    }

    /**
     * returns the maximum number of IDs to include in each audit event
     * @returns {number}
     */
    get maxIdsPerAuditEvent() {
        return env.AUDIT_MAX_NUMBER_OF_IDS ? parseInt(env.AUDIT_MAX_NUMBER_OF_IDS) : 1000;
    }

    /**
     * maximum serialized size (in bytes) allowed for a single inbound AuditEvent.
     * Oversized AuditEvents are rejected to bound document size and avoid
     * write-path memory pressure. Defaults to 16 MiB when
     * AUDIT_EVENT_MAX_SIZE_BYTES is not set.
     * @returns {number}
     */
    get auditEventMaxSizeBytes() {
        return env.AUDIT_EVENT_MAX_SIZE_BYTES
            ? parseInt(env.AUDIT_EVENT_MAX_SIZE_BYTES)
            : 16 * 1024 * 1024;
    }

    /**
     * returns the UUID of the organization used for AuditEvent.source.observer
     * @returns {string}
     */
    get auditEventObserverOrganizationId() {
        return env.AUDIT_EVENT_OBSERVER_ORGANIZATION_ID || "ecce70a8-f5ff-5562-b28f-dbbc0f543661";
    }

    /**
     * whether to rewrite patient references to proxy-patient reference
     */
    get rewritePatientReference() {
        if (env.REWRITE_PATIENT_REFERENCE === null || env.REWRITE_PATIENT_REFERENCE === undefined) {
            return true;
        }
        return isTrue(env.REWRITE_PATIENT_REFERENCE);
    }

    /**
     * returns number of resources to process in parallel
     * @returns {number}
     */
    get mergeParallelChunkSize() {
        return parseInt(env.MERGE_PARALLEL_CHUNK_SIZE) || 50;
    }

    /**
     * returns cron expression for postRequest processes
     * @returns {string}
     */
    get postRequestFlushTime() {
        // default cron expression is to run the function every 10 sec
        return env.POST_REQUEST_FLUSH_TIME || '*/10 * * * * *';
    }

    /**
     * returns the buffer size for post request processes
     * @returns {number}
     */
    get postRequestBatchSize() {
        return parseInt(env.POST_REQUEST_BATCH_SIZE) || 50;
    }

    /**
     * S3 bucket name to export data to S3
     */
    get bulkExportS3BucketName() {
        return env.BULK_EXPORT_S3_BUCKET_NAME;
    }

    /**
     * Region for AWS services to use
     */
    get awsRegion() {
        return env.AWS_REGION || 'us-east-1';
    }

    /**
     * the timeout to set for mongo operations
     * @return {number}
     */
    get mongoTimeout() {
        return env.MONGO_TIMEOUT ? parseInt(env.MONGO_TIMEOUT) : 2 * 60 * 1000;
    }

    /**
     * the timeout to set for mongo operations
     * @return {number}
     */
    get mongoStreamingTimeout() {
        return env.MONGO_STREAMING_TIMEOUT ? parseInt(env.MONGO_STREAMING_TIMEOUT) : 60 * 60 * 1000;
    }

    /**
     * Safety cap on the total number of ids a chained search parameter (e.g.
     * patient.identifier=X) may accumulate across all pages of its sub-search before being
     * OR'd into the outer query's $in. Without this, a criterion that's too broad (matches a
     * large share of a resource type) would build an unbounded $in -- a performance/DoS risk,
     * and functionally close to "no restriction" even when it isn't literally unfiltered.
     * Default of 10000 is 10x the per-page cap (DB_SEARCH_LIMIT_FOR_IDS) -- generous for
     * legitimate chains while still bounding pathological ones.
     * @return {number}
     */
    get chainedSearchMaxResolvedIds() {
        return env.CHAINED_SEARCH_MAX_RESOLVED_IDS ? parseInt(env.CHAINED_SEARCH_MAX_RESOLVED_IDS) : 10000;
    }

    /**
     * the size limit for request body in access log
     * @return {number}
     */
    get accessLogRequestBodyLimit() {
        return env.ACCESS_LOG_REQUEST_BODY_SIZE_LIMIT
            ? parseInt(env.ACCESS_LOG_REQUEST_BODY_SIZE_LIMIT)
            : 7 * 1024 * 1024; // 7 MB
    }

    /**
     * the size limit for result in access log
     * @return {number}
     */
    get accessLogResultLimit() {
        return env.ACCESS_LOG_RESULT_SIZE_LIMIT
            ? parseInt(env.ACCESS_LOG_RESULT_SIZE_LIMIT)
            : 7 * 1024 * 1024; // 7 MB
    }

    /**
     * Gets the number of requests allowed per pod.
     * @returns {number} The number of requests allowed per pod.
     */
    get noOfRequestsPerPod() {
        return env.NO_OF_REQUESTS_PER_POD ? parseInt(env.NO_OF_REQUESTS_PER_POD) : 1000;
    }

    /**
     * whether to enable Vulcan IG queries
     * @return {boolean}
     */
    get enableVulcanIgQuery() {
        return isTrue(env.ENABLE_VULCAN_IG_QUERY);
    }

    /**
     * whether to enable MongoDB projections in GraphQL
     * @returns {boolean}
     */
    get enableMongoProjectionsInGraphQL() {
        if (env.ENABLE_MONGO_PROJECTIONS_IN_GRAPHQL === null || env.ENABLE_MONGO_PROJECTIONS_IN_GRAPHQL === undefined) {
            return true;
        }
        return isTrue(env.ENABLE_MONGO_PROJECTIONS_IN_GRAPHQL);
    }

    /**
     * whether to enable MongoDB projections in GraphQL V2
     * @returns {boolean}
     */
    get enableMongoProjectionsInGraphQLv2() {
        if (env.ENABLE_MONGO_PROJECTIONS_IN_GRAPHQLV2 === null || env.ENABLE_MONGO_PROJECTIONS_IN_GRAPHQLV2 === undefined) {
            return true;
        }
        return isTrue(env.ENABLE_MONGO_PROJECTIONS_IN_GRAPHQLV2);
    }

    /**
     * Cloud storage batch download size
     * @returns {number}
     */
    get cloudStorageBatchDownloadSize() {
        return env.CLOUD_STORAGE_BATCH_DOWNLOAD_SIZE ? parseInt(env.CLOUD_STORAGE_BATCH_DOWNLOAD_SIZE) : 100
    }

    /**
     * returns list of history resources that are stored in cloud storage
     * @return {string[]}
     */
    get cloudStorageHistoryResources() {
        return (
            (env.CLOUD_STORAGE_HISTORY_RESOURCES &&
                env.CLOUD_STORAGE_HISTORY_RESOURCES.split(',').map((col) => col.trim())) || ['Binary']
        );
    }

    /**
     * returns list of history resource's fields which are to be kept in MongoDB
     * @return {string[]}
     */
    get historyResourceMongodbFields() {
        return (
            (env.HISTORY_RESOURCE_MONGODB_FIELDS &&
                env.HISTORY_RESOURCE_MONGODB_FIELDS.split(',').map((col) => col.trim())) || [
                'id',
                'resource._uuid',
                'resource._sourceId',
                'resource.meta',
                '_recorded'
            ]
        );
    }

    /**
     * returns list of resources for which Coding element's id needs to be updated in pre save.
     * Adding 'Resource' to list enables it for all resources
     * @return {string[]}
     */
    get preSaveCodingIdUpdateResources() {
        return (
            (env.PRE_SAVE_CODING_ID_UPDATE_RESOURCES &&
                env.PRE_SAVE_CODING_ID_UPDATE_RESOURCES.split(',').map((col) => col.trim())) ||
            []
        );
    }

    /**
     * Resource types that receive the unclassified sensitivity tag on write.
     * Empty Set disables the feature.
     * @returns {Set<string>}
     */
    get resourceTypesForUnclassifiedTagging() {
        return new Set(this._parseCommaSeparatedList(env.UNCLASSIFIED_TAGGING_RESOURCES, []));
    }

    /**
     * Cloud storage client for history resources
     * @returns {string}
     */
    get historyResourceCloudStorageClient() {
        return env.HISTORY_RESOURCE_CLOUD_STORAGE_CLIENT;
    }

    /**
     * Cloud storage bucket name for history resources
     * @returns {string}
     */
    get historyResourceBucketName() {
        return env.HISTORY_RESOURCE_BUCKET_NAME;
    }

    /**
     * Cloud storage client max retry attempt count
     * @returns {number}
     */
    get cloudStorageClientMaxRetry() {
        return env.CLOUD_STORAGE_CLIENT_MAX_RETRY ? parseInt(env.CLOUD_STORAGE_CLIENT_MAX_RETRY) : 3;
    }

    /**
     * Cloud storage client limit for receiving response
     * @returns {number}
     */
    get cloudStorageClientRequestTimeout() {
        return env.CLOUD_STORAGE_CLIENT_REQUEST_TIMEOUT ? parseInt(env.CLOUD_STORAGE_CLIENT_REQUEST_TIMEOUT) : 10 * 1000; // 10 sec
    }

    /**
     * Cloud storage client limit for establishing connection
     * @returns {number}
     */
    get cloudStorageClientConnectionTimeout() {
        return env.CLOUD_STORAGE_CLIENT_CONNECTION_TIMEOUT ? parseInt(env.CLOUD_STORAGE_CLIENT_CONNECTION_TIMEOUT) : 5 * 1000; // 5 sec
    }

    /**
     * Whether to offload `Binary.data` (and other base64 fields listed in
     * src/dataLayer/base64DataResources.json) above the threshold to cloud storage on write.
     * @returns {boolean}
     */
    get enableBase64FieldCloudStorage() {
        return isTrue(env.BASE64_FIELD_CLOUD_STORAGE_ENABLED);
    }

    /**
     * Raw value of the flag that moves DocumentReference attachment `data` from GridFS to
     * cloud storage. Use `enableBase64FieldCloudStorageForDocumentReference` to decide behavior.
     * @returns {boolean}
     */
    get base64FieldCloudStorageDocumentReferenceFlag() {
        return isTrue(env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED);
    }

    /**
     * Whether DocumentReference attachment `data` is written and read through Base64DataManager
     * instead of GridFS. Needs `enableBase64FieldCloudStorage` as well: without it
     * Base64DataManager does nothing, so DocumentReference stays on GridFS.
     * @returns {boolean}
     */
    get enableBase64FieldCloudStorageForDocumentReference() {
        return this.enableBase64FieldCloudStorage && this.base64FieldCloudStorageDocumentReferenceFlag;
    }

    /**
     * Cloud storage client implementation for live base64 payloads
     * (e.g. CLOUD_STORAGE_CLIENTS.S3_CLIENT).
     * The history-side client reuses the existing `historyResourceCloudStorageClient`.
     * @returns {string|undefined}
     */
    get base64FieldCloudStorageClient() {
        return env.BASE64_FIELD_CLOUD_STORAGE_CLIENT;
    }

    /**
     * Bucket holding current (live) FHIR resource payloads externalized to cloud storage.
     * Keyed by `{ResourceType}_4_0_0/{_uuid}[/<nested-path-with-indices>]`.
     * The parallel `historyResourceBucketName` holds historical versions; the
     * `Binary_4_0_0/...` key prefix used here does not collide with the
     * `Binary_4_0_0_History/...` prefix used by the whole-history migration script.
     * @returns {string|undefined}
     */
    get resourceBucketName() {
        return env.RESOURCE_BUCKET_NAME;
    }

    /**
     * Size threshold (in KB) above which a base64 payload is offloaded to cloud storage.
     * Sized from the base64 string's byte length — that's the actual MongoDB cost.
     * @returns {number}
     */
    get base64FieldDataThresholdKB() {
        return env.BASE64_FIELD_DATA_THRESHOLD_KB
            ? parseInt(env.BASE64_FIELD_DATA_THRESHOLD_KB)
            : 64;
    }

    /**
     * Whether new `Composition.section` offloads to cloud storage are allowed. It gates only new
     * offloads: reads and writes of a Composition that is already offloaded stay active when off.
     * Needs `enableBase64FieldCloudStorage` as well (same clients and buckets).
     * @returns {boolean}
     */
    get enableCompositionSectionOffload() {
        return this.enableBase64FieldCloudStorage && this.compositionSectionOffloadRequested;
    }

    /**
     * Whether the operator set `COMPOSITION_SECTION_OFFLOAD_ENABLED`, whether or not it can take effect.
     * @returns {boolean}
     */
    get compositionSectionOffloadRequested() {
        return isTrue(env.COMPOSITION_SECTION_OFFLOAD_ENABLED);
    }

    /**
     * BSON size of `Composition.section` at which it is moved to cloud storage. The default leaves
     * about 2 MiB of the 16 MiB MongoDB limit for the rest of the document, the sidecar and the history
     * wrapper. Fails fast on an invalid value instead of falling back to the default.
     * @returns {number}
     */
    get compositionSectionOffloadThresholdBytes() {
        return this._parseBoundedNumber({
            name: 'COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES',
            defaultValue: DEFAULT_COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES,
            min: 1,
            max: MAX_COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES
        });
    }

    /**
     * Per-request hydrate budget in estimated heap bytes (see `compositionSectionHydrateHeapFactor`).
     * The effective budget is the smaller of this value and 25% of the worker V8 heap limit.
     * @returns {number}
     */
    get compositionSectionHydrateBudgetBytes() {
        const configured = this._parseBoundedNumber({
            name: 'COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES',
            defaultValue: DEFAULT_COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES,
            min: 1
        });
        return Math.min(configured, WORKER_HEAP_HYDRATE_CAP_BYTES);
    }

    /**
     * How many heap bytes one stored byte of a hydrated section is assumed to cost: the S3 buffer, the
     * decoded string, the parsed object graph and the serialized response can all be alive at once.
     * @returns {number}
     */
    get compositionSectionHydrateHeapFactor() {
        return this._parseBoundedNumber({
            name: 'COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR',
            defaultValue: DEFAULT_COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR,
            min: 1,
            max: MAX_COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR,
            allowFraction: true
        });
    }

    /**
     * Throws if any Composition section offload setting is invalid, so a bad value stops the process
     * at startup instead of silently changing behavior. A flag that is on while base64 cloud storage
     * is off is a warning, not an error: the server keeps storing the section inline, which is the
     * safe behavior, and the flag can be set ahead of the storage flag during a staged rollout.
     * @returns {void}
     */
    assertCompositionSectionOffloadConfig() {
        // reading each getter validates it
        void this.compositionSectionOffloadThresholdBytes;
        void this.compositionSectionHydrateBudgetBytes;
        void this.compositionSectionHydrateHeapFactor;
        if (this.compositionSectionOffloadRequested && !this.enableBase64FieldCloudStorage) {
            logWarn(
                'COMPOSITION_SECTION_OFFLOAD_ENABLED is ignored because BASE64_FIELD_CLOUD_STORAGE_ENABLED ' +
                'is off; Composition.section is not offloaded',
                { source: 'ConfigManager' }
            );
        }
    }

    /**
     * Parses a positive number environment variable (an integer unless `allowFraction`). Unset or
     * empty returns the default; anything else that is not in range throws a `ConfigValueError`.
     * @param {Object} params
     * @param {string} params.name
     * @param {number} params.defaultValue
     * @param {number} params.min
     * @param {number} [params.max]
     * @param {boolean} [params.allowFraction] accept a decimal such as 2.5
     * @returns {number}
     * @private
     */
    _parseBoundedNumber({ name, defaultValue, min, max = Number.MAX_SAFE_INTEGER, allowFraction = false }) {
        const raw = env[name];
        if (raw === undefined || raw === null || String(raw).trim() === '') {
            return defaultValue;
        }
        const text = String(raw).trim();
        const value = Number(text);
        const shapeOk = allowFraction ? /^\d+(\.\d+)?$/.test(text) : /^\d+$/.test(text);
        const sizeOk = allowFraction ? Number.isFinite(value) : Number.isSafeInteger(value);
        if (!shapeOk || !sizeOk || value < min || value > max) {
            throw new ConfigValueError({
                name, expected: allowFraction ? 'a number' : 'an integer', min, max: max === Number.MAX_SAFE_INTEGER ? undefined : max
            });
        }
        return value;
    }

    /**
     * Limit for number of History resources to Cloud storage in a cron job
     * @returns {number}
     */
    get historyResourceCronJobMigrationLimit() {
        return env.HISTORY_CRON_JOB_MIGRATION_LIMIT ? parseInt(env.HISTORY_CRON_JOB_MIGRATION_LIMIT) : 100000;
    }

    get enableHistoryToCloudStorageMigration() {
        if (env.ENABLE_HISTORY_TO_CLOUD_STORAGE_MIGRATION === null || env.ENABLE_HISTORY_TO_CLOUD_STORAGE_MIGRATION === undefined) {
            return true;
        }
        return isTrue(env.ENABLE_HISTORY_TO_CLOUD_STORAGE_MIGRATION);
    }

    /**
     * Number of elements in a batch of MongoDB IN query
     * @returns {boolean}
     */
    get mongoInQueryIdBatchSize() {
        return env.MONGO_IN_QUERY_BATCH_SIZE ? parseInt(env.MONGO_IN_QUERY_BATCH_SIZE) : 100;
    }

    /**
     * List of clients with data connection view control enabled
     * @returns {string[]}
     */
    get clientsWithDataConnectionViewControl() {
        return (
            (env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL &&
                env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL.split(',').map((col) => col.trim())) || []
        );
    }

    /**
     * return AUTH_JWKS_URL
     * @returns {string}
     */
    get authJwksUrl() {
        return env.AUTH_JWKS_URL || '';
    }

    /**
     * Return EXTERNAL_REQUEST_TIMEOUT_SEC
     * @returns {number}
     */
    get externalRequestTimeoutSec() {
        return env.EXTERNAL_REQUEST_TIMEOUT_SEC ? parseInt(env.EXTERNAL_REQUEST_TIMEOUT_SEC) : 30;
    }

    /**
     * return EXTERNAL_AUTH_JWKS_URLS
     * @returns {string[]}
     */
    get externalAuthJwksUrls() {
        return env.EXTERNAL_AUTH_JWKS_URLS ? env.EXTERNAL_AUTH_JWKS_URLS.split(',') : [];
    }

    /**
     * return EXTERNAL_AUTH_WELL_KNOWN_URLS
     * @returns {string[]}
     */
    get externalAuthWellKnownUrls() {
        return env.EXTERNAL_AUTH_WELL_KNOWN_URLS ? env.EXTERNAL_AUTH_WELL_KNOWN_URLS.split(',') : [];
    }

    /**
     * return AUTH_CUSTOM_SCOPE
     * @returns {string[]}
     */
    get authCustomScope() {
        return env.AUTH_CUSTOM_SCOPE ? env.AUTH_CUSTOM_SCOPE.split(',') : [];
    }

    /**
     * return AUTH_CUSTOM_GROUP
     * @returns {string[]}
     */
    get authCustomGroup() {
        return env.AUTH_CUSTOM_GROUP ? env.AUTH_CUSTOM_GROUP.split(',') : [];
    }

    /**
     * return AUTH_CUSTOM_USERNAME
     * @returns {string[]}
     */
    get authCustomUserName() {
        return env.AUTH_CUSTOM_USERNAME ? env.AUTH_CUSTOM_USERNAME.split(',') : [];
    }

    /**
     * return AUTH_CUSTOM_SUBJECT
     * @returns {string[]}
     */
    get authCustomSubject() {
        return env.AUTH_CUSTOM_SUBJECT ? env.AUTH_CUSTOM_SUBJECT.split(',') : [];
    }

    /**
     * return AUTH_CUSTOM_CLIENT_ID
     * @returns {string[]}
     */
    get authCustomClientId() {
        return env.AUTH_CUSTOM_CLIENT_ID ? env.AUTH_CUSTOM_CLIENT_ID.split(',') : [];
    }

    /**
     * return AUTH_IGNORE_SCOPE_PREFIX
     * @returns {string[]}
     */
    get authRemoveScopePrefixes() {
        return env.AUTH_REMOVE_SCOPE_PREFIX ? env.AUTH_REMOVE_SCOPE_PREFIX.split(',') : [];
    }

    /**
     * returns issuer for which client id claim needs to be verified
     * @returns {string}
     */
    get authCidCheckIssuer() {
        return env.AUTH_CID_CHECK_ISSUER || '';
    }

    /**
     * return client ids to check against issuer
     * @returns {string[]}
     */
    get authCidCheckClientIds() {
        return env.AUTH_CID_CHECK_CLIENT_IDS ? env.AUTH_CID_CHECK_CLIENT_IDS.split(',') : [];
    }

    /**
     * Allowlisted audience (aud) claim values parsed from AUTH_AUDIENCE_WHITELIST env var.
     * When empty, the audience claim is not checked (backwards-compatible default).
     * @returns {string[]}
     */
    get authAudienceWhitelist() {
        return this._parseCommaSeparatedList(env.AUTH_AUDIENCE_WHITELIST, []);
    }

    /**
     * Issuers (iss claim) allowed to carry an all-tenant access scope (`access/*.*`, `access/*.read`, ...),
     * parsed from AUTH_ALL_TENANT_ACCESS_ALLOWED_ISSUERS. When this and the client list are both
     * empty the restriction is off; when either is set, a token with such a scope must match one of them.
     * Values are compared by exact string match. An issuer on this list may hold the scope for any client.
     * @returns {string[]}
     */
    get authAllTenantAccessAllowedIssuers() {
        return this._parseCommaSeparatedList(env.AUTH_ALL_TENANT_ACCESS_ALLOWED_ISSUERS, []).filter(Boolean);
    }

    /**
     * Clients allowed to carry an all-tenant access scope, parsed from
     * AUTH_ALL_TENANT_ACCESS_ALLOWED_CLIENTS as comma-separated `issuer|clientId` pairs. A client id
     * only counts together with the issuer that issued the token, because client ids are only unique
     * within one issuer. The client id is the `client_id` claim, or the first claim named in
     * AUTH_CUSTOM_CLIENT_ID (not `cid`). A malformed entry (no `|`, or an empty side) throws, so a typo
     * cannot silently turn the restriction off.
     * @returns {string[]} entries in `issuer|clientId` form
     */
    get authAllTenantAccessAllowedClients() {
        const entries = this._parseCommaSeparatedList(env.AUTH_ALL_TENANT_ACCESS_ALLOWED_CLIENTS, []).filter(Boolean);
        for (const entry of entries) {
            const separatorAt = entry.indexOf('|');
            if (separatorAt <= 0 || separatorAt === entry.length - 1) {
                throw new Error('AUTH_ALL_TENANT_ACCESS_ALLOWED_CLIENTS entries must be issuer|clientId pairs');
            }
        }
        return entries;
    }

    /**
     * Allowlisted issuer (iss) claim values parsed from AUTH_ISSUER_WHITELIST env var.
     * When empty, the issuer claim is not checked (backwards-compatible default), so trust is by
     * signing key only. When set, a token whose iss is not listed is rejected even if its
     * signature verifies against a trusted key. Values are compared to iss by exact string match, so
     * they must match the token's iss byte for byte (including any trailing slash).
     * @returns {string[]}
     */
    get authIssuerWhitelist() {
        // drop empty entries so a blank value or trailing comma cannot enable a list that matches nothing
        return this._parseCommaSeparatedList(env.AUTH_ISSUER_WHITELIST, []).filter(Boolean);
    }

    /**
     * Denylisted audience (aud) claim values parsed from AUTH_AUDIENCE_BLACKLIST env var.
     * When empty, no audience is denied (backwards-compatible default).
     * @returns {string[]}
     */
    get authAudienceBlacklist() {
        return this._parseCommaSeparatedList(env.AUTH_AUDIENCE_BLACKLIST, []);
    }

    /**
     * Allowlisted purposeOfUse codes parsed from CMS_ALLOWED_PURPOSE_OF_USE env var.
     * @returns {Set<string>}
     */
    get cmsAllowedPurposeOfUse() {
        return new Set(
            this._parseCommaSeparatedList(env.CMS_ALLOWED_PURPOSE_OF_USE)
        );
    }

    /**
     * return CACHE_EXPIRY_TIME
     * @returns {number}
     */
    get cacheExpiryTime() {
        return env.CACHE_EXPIRY_TIME ? parseInt(env.CACHE_EXPIRY_TIME) : DEFAULT_CACHE_EXPIRY_TIME; // 1 hour
    }

    /**
     * returns the server time zone
     * @returns {string}
     */
    get serverTimeZone() {
        return env.SERVER_TIME_ZONE || 'America/New_York';
    }

    /**
     * returns the organization name used in summary generator
     * @returns {string}
     */
    get summaryGeneratorOrganizationName() {
        return env.SUMMARY_GENERATOR_ORGANIZATION_NAME || 'b.well Connected Health';
    }

    /**
     * returns the organization id used in summary generator
     * @returns {string}
     */
    get summaryGeneratorOrganizationId() {
        return env.SUMMARY_GENERATOR_ORGANIZATION_ID || 'bwell';
    }

    /**
     * returns the base url used in summary generator
     * @returns {string}
     */
    get summaryGeneratorOrganizationBaseUrl() {
        return env.SUMMARY_GENERATOR_ORGANIZATION_BASE_URL || 'https://bwell.com/summary';
    }

    /**
     * whether to write to redis cache for every thing operation
     * @return {boolean}
     */
    get writeToCacheForEverythingOperation() {
        return isTrue(process.env.ENABLE_REDIS) && isTrue(process.env.ENABLE_REDIS_CACHE_WRITE_FOR_EVERYTHING_OPERATION);
    }

    /**
     * whether to read from redis cache for every thing operation
     * @return {boolean}
     */
    get readFromCacheForEverythingOperation() {
        return isTrue(process.env.ENABLE_REDIS) && isTrue(process.env.ENABLE_REDIS_CACHE_READ_FOR_EVERYTHING_OPERATION);
    }

    /**
     *  returns ttl seconds for everything cache
     * @return {number}
     */
    get everythingCacheTtlSeconds() {
        return parseInt(process.env.EVERYTHING_CACHE_TTL_SECONDS) || 300;
    }

    /**
     * whether to write to redis cache for summary operation
     * @return {boolean}
     */
    get writeToCacheForSummaryOperation() {
        return isTrue(process.env.ENABLE_REDIS) && isTrue(process.env.ENABLE_REDIS_CACHE_WRITE_FOR_SUMMARY_OPERATION);
    }

    /**
     * whether to read from redis cache for summary operation
     * @return {boolean}
     */
    get readFromCacheForSummaryOperation() {
        return isTrue(process.env.ENABLE_REDIS) && isTrue(process.env.ENABLE_REDIS_CACHE_READ_FOR_SUMMARY_OPERATION);
    }

    /**
     *  returns ttl seconds for summary cache
     * @return {number}
     */
    get summaryCacheTtlSeconds() {
        return parseInt(process.env.SUMMARY_CACHE_TTL_SECONDS) || 300;
    }

    // ========== ClickHouse Configuration ==========

    /**
     * whether ClickHouse is enabled
     * @return {boolean}
     */
    get enableClickHouse() {
        return isTrue(env.ENABLE_CLICKHOUSE);
    }

    /**
     * ClickHouse host
     * @return {string}
     */
    get clickHouseHost() {
        // Use 127.0.0.1 instead of localhost to avoid IPv6 issues
        return env.CLICKHOUSE_HOST || DEFAULT_CLICKHOUSE.HOST;
    }

    /**
     * ClickHouse port
     * @return {number}
     */
    get clickHousePort() {
        return parseInt(env.CLICKHOUSE_PORT || String(DEFAULT_CLICKHOUSE.PORT), 10);
    }

    /**
     * ClickHouse database name
     * @return {string}
     */
    get clickHouseDatabase() {
        return env.CLICKHOUSE_DATABASE || DEFAULT_CLICKHOUSE.DATABASE;
    }

    /**
     * ClickHouse username
     * @return {string}
     */
    get clickHouseUsername() {
        return env.CLICKHOUSE_USERNAME || DEFAULT_CLICKHOUSE.USERNAME;
    }

    /**
     * ClickHouse password
     * @return {string}
     */
    get clickHousePassword() {
        return env.CLICKHOUSE_PASSWORD || DEFAULT_CLICKHOUSE.PASSWORD;
    }

    /**
     * Resources using MongoDB + ClickHouse dual-write storage
     *
     * Dual-write storage architecture:
     * - MongoDB: Resource metadata (id, name, type, meta, etc.)
     * - ClickHouse: Event-sourced fields (e.g., Group.member as MEMBER_ADDED/REMOVED events)
     *
     * Configuration:
     * MONGO_WITH_CLICKHOUSE_RESOURCES=Group,ResourceType2
     *
     * @return {string[]} Resource types using MongoDB + ClickHouse storage
     *
     * @example
     * // Group uses MongoDB + ClickHouse storage
     * MONGO_WITH_CLICKHOUSE_RESOURCES=Group
     * // Result: Group metadata in MongoDB, member events in ClickHouse
     */
    get mongoWithClickHouseResources() {
        return this._parseCommaSeparatedList(env.MONGO_WITH_CLICKHOUSE_RESOURCES, []);
    }

    /**
     * Resources using ClickHouse-only storage (no MongoDB)
     *
     * ClickHouse-only architecture:
     * - All data stored in ClickHouse tables
     * - Typically append-only logs, audit trails, time-series data
     * - No MongoDB fallback
     *
     * Configuration:
     * CLICKHOUSE_ONLY_RESOURCES=AuditEvent,Metric
     *
     * @return {string[]} Resource types using ClickHouse-only storage
     *
     * @example
     * // AuditEvent stored only in ClickHouse
     * CLICKHOUSE_ONLY_RESOURCES=AuditEvent
     * // Result: All AuditEvent data in ClickHouse (append-only audit log)
     */
    get clickHouseOnlyResources() {
        return this._parseCommaSeparatedList(env.CLICKHOUSE_ONLY_RESOURCES, []);
    }

    /**
     * Whether AuditEvent writes are routed through the KAFKA_CLICKPIPE strategy
     * (async produce to Kafka -> ClickPipes -> ClickHouse) instead of a
     * synchronous direct ClickHouse insert.
     *
     * Default false. AuditEvent is only routed to the Kafka path when it also has
     * a ClickHouse schema registered (see clickHouseOnlyResources) and the V2 Kafka
     * cluster is enabled (ENABLE_EVENTS_KAFKA_V2, i.e. configManager.kafkaV2EnableEvents)
     * — this is the separate MSK cluster that ClickPipes reads from, NOT the legacy
     * ENABLE_EVENTS_KAFKA flag. A disabled V2 client (DummyKafkaClientV2) would silently
     * drop audits. Rollback = set this flag false (reverts to SYNC_DIRECT).
     *
     * Configuration:
     * ENABLE_AUDIT_EVENT_CLICKPIPE=1
     *
     * @return {boolean}
     */
    get enableAuditEventClickPipe() {
        return isTrue(env.ENABLE_AUDIT_EVENT_CLICKPIPE);
    }

    /**
     * Max AuditEvent messages per Kafka produce call on the ClickPipe path.
     * Configuration: AUDIT_EVENT_CLICKPIPE_BATCH_SIZE (default 50)
     * @return {number}
     */
    get auditEventClickPipeBatchSize() {
        return env.AUDIT_EVENT_CLICKPIPE_BATCH_SIZE
            ? parseInt(env.AUDIT_EVENT_CLICKPIPE_BATCH_SIZE)
            : 50;
    }

    /**
     * Kafka compression for messages produced to the V2 cluster (AuditEvent ClickPipe path and
     * history): none | gzip | zstd.
     * Configuration: KAFKA_PRODUCER_COMPRESSION (default zstd)
     * @return {string}
     */
    get kafkaProducerCompression() {
        return env.KAFKA_PRODUCER_COMPRESSION || 'zstd';
    }

    /**
     * Topic that history events are produced to.
     * Configuration: RESOURCE_HISTORY_KAFKA_TOPIC (default fhir_server.resource-history.events)
     * @return {string}
     */
    get resourceHistoryKafkaTopic() {
        return env.RESOURCE_HISTORY_KAFKA_TOPIC || 'fhir_server.resource-history.events';
    }

    /**
     * Resource types whose history is Kafka-first. For a listed type the history record is produced to
     * Kafka instead of being written to MongoDB (a record whose produce fails is still written to
     * MongoDB), and `_history`, vread and search by version id are served from ClickHouse. Add a type
     * only after ClickHouse holds its complete history, because reads switch as soon as it is listed.
     * Empty (default) leaves every type on MongoDB. Requires the V2 Kafka cluster (ENABLE_EVENTS_KAFKA_V2).
     * Group and GroupMember are ignored here: a Group roster at a version is rebuilt from MongoDB
     * GroupMember history, so both stay on MongoDB.
     * Configuration: RESOURCE_HISTORY_KAFKA_RESOURCES=Observation,Condition
     * @return {string[]}
     */
    get resourceHistoryKafkaResources() {
        return this._parseCommaSeparatedList(env.RESOURCE_HISTORY_KAFKA_RESOURCES, [])
            .filter(Boolean)
            .filter((resourceType) => !HISTORY_KAFKA_UNSUPPORTED_RESOURCES.includes(resourceType));
    }

    /**
     * Largest `_count` a ClickHouse `_history` read honours.
     * Configuration: RESOURCE_HISTORY_CLICKHOUSE_MAX_PAGE_SIZE (default 100). Anything that is not a
     * positive integer falls back to the default.
     * @return {number}
     */
    get resourceHistoryClickHouseMaxPageSize() {
        const value = parseInt(env.RESOURCE_HISTORY_CLICKHOUSE_MAX_PAGE_SIZE, 10);
        return Number.isInteger(value) && value > 0 ? value : 100;
    }

    /**
     * Settings of the job that replays MongoDB fallback history documents to Kafka, from one variable of
     * comma-separated key=value pairs. Unset (default) means the job does nothing. Invalid input throws.
     * Configuration: RESOURCE_HISTORY_REPLAY_CONFIG=enabled=true,lookbackDays=7,batchSize=100
     * @return {{enabled: boolean, lookbackDays: number, batchSize: number, maxDocsPerRun: number,
     *     maxRunSeconds: number, flushWaitSeconds: number}}
     */
    get resourceHistoryReplayConfig() {
        return parseHistoryReplayConfig(env.RESOURCE_HISTORY_REPLAY_CONFIG);
    }

    /**
     * Max history messages per Kafka produce call.
     * Configuration: RESOURCE_HISTORY_KAFKA_BATCH_SIZE (default 50). Anything that is not a positive
     * integer falls back to the default, so a bad value can never stall or empty the flush.
     * @return {number}
     */
    get resourceHistoryKafkaBatchSize() {
        const value = parseInt(env.RESOURCE_HISTORY_KAFKA_BATCH_SIZE, 10);
        return Number.isInteger(value) && value > 0 ? value : 50;
    }

    /**
     * Max uncompressed bytes of history messages per Kafka produce call. A produce call is also closed by
     * RESOURCE_HISTORY_KAFKA_BATCH_SIZE, whichever limit is reached first. A single message larger than
     * this is still sent, alone. The consumer (ClickPipes) stops reading a partition when one batch
     * decompresses past its limit, so batches are bounded by size, not only by message count.
     * Configuration: RESOURCE_HISTORY_KAFKA_BATCH_MAX_BYTES (default 4194304, 4 MiB). Anything that is
     * not a positive integer falls back to the default.
     * @return {number}
     */
    get resourceHistoryKafkaBatchMaxBytes() {
        const value = parseInt(env.RESOURCE_HISTORY_KAFKA_BATCH_MAX_BYTES, 10);
        return Number.isInteger(value) && value > 0 ? value : 4 * 1024 * 1024;
    }

    /**
     * Per-attempt timeout, in ms, for one Kafka produce call on the V2 cluster (AuditEvent ClickPipe path
     * and history). A timed-out send is not retried, because it may still deliver.
     * Configuration: KAFKA_PRODUCER_TIMEOUT_MS (default 10000). Anything that is not a positive
     * integer falls back to the default.
     * @return {number}
     */
    get kafkaProducerTimeoutMs() {
        const value = parseInt(env.KAFKA_PRODUCER_TIMEOUT_MS, 10);
        return Number.isInteger(value) && value > 0 ? value : 10000;
    }

    /**
     * Maximum number of members allowed in Group.member for a PUT. Not used by the extended Group
     * checks, which use groupMemberPromotionLimit for both promotion and rejection.
     * @returns {number}
     */
    get groupMemberLimit() {
        return parseInt(env.MAX_GROUP_MEMBERS_PER_PUT || '50000', 10);
    }

    /**
     * Maximum number of members an embedded Group's member[] may hold when ENABLE_EXTENDED_GROUP
     * is on. Above it, a PATCH promotes the Group to MongoDB-native extended member storage
     * (promoteExistingGroupIfNeeded), and a POST, PUT or $merge is rejected with too-costly,
     * pointing to PATCH (getGroupMemberLimitError) -- see src/utils/groupPromotion.js. A Group with
     * a member that has no entity.reference is exempt: it stays embedded past the limit, and the
     * write is logged, up to groupNonPromotableMemberLimit.
     * Default: 50000.
     * @returns {number}
     */
    get groupMemberPromotionLimit() {
        return parseInt(env.GROUP_MEMBER_PROMOTION_LIMIT || '50000', 10);
    }

    /**
     * Maximum number of members a Group may hold while it stays embedded past
     * groupMemberPromotionLimit because a member has no entity.reference, so it cannot be promoted.
     * Above it, a POST, PUT, $merge or PATCH is rejected with too-costly
     * (getGroupMemberLimitError). It does not apply to a Group whose members all have an
     * entity.reference, which is promoted or rejected at groupMemberPromotionLimit, nor when
     * ENABLE_EXTENDED_GROUP is off. A value at or below groupMemberPromotionLimit leaves such a
     * Group no room past that limit.
     * Default: 50000.
     * @returns {number}
     */
    get groupNonPromotableMemberLimit() {
        return parseInt(env.GROUP_NON_PROMOTABLE_MEMBER_LIMIT || '50000', 10);
    }

    /**
     * Maximum number of entries a write may send for one Group member. Merging a member's entries
     * costs more per entry as the merged entry grows, so a write that sends more is rejected with
     * 400 before its entries are merged. Entries the Group already stores are not counted.
     * Default: 100.
     * @returns {number}
     */
    get groupMemberMaxEntriesPerMember() {
        return parseInt(env.GROUP_MEMBER_MAX_ENTRIES_PER_MEMBER || '100', 10);
    }

    /**
     * Attachment malware scanning: off, shadow (scan in the background, never reject) or
     * enforce (reject anything the scanner does not clear). ATTACHMENT_SCAN_MODE, default off.
     * @returns {'off'|'shadow'|'enforce'}
     */
    get attachmentScanMode() {
        // an invalid value is returned as is; attachmentScanConfig rejects it by name
        return (env.ATTACHMENT_SCAN_MODE || 'off').trim().toLowerCase();
    }

    /**
     * Whose writes are scanned: patient (patient-token writes) or all. ATTACHMENT_SCAN_SCOPE, default patient.
     * @returns {'patient'|'all'}
     */
    get attachmentScanScope() {
        return (env.ATTACHMENT_SCAN_SCOPE || 'patient').trim().toLowerCase();
    }

    /**
     * Base URL of document-scanner. ATTACHMENT_SCAN_URL.
     * @returns {string|undefined}
     */
    get attachmentScanUrl() {
        return env.ATTACHMENT_SCAN_URL ? env.ATTACHMENT_SCAN_URL.trim() : undefined;
    }

    /** @returns {number} ATTACHMENT_SCAN_TIMEOUT_MS, default 25000 */
    get attachmentScanTimeoutMs() {
        return this._attachmentScanNumber('ATTACHMENT_SCAN_TIMEOUT_MS', 25000);
    }

    /** @returns {number} ATTACHMENT_SCAN_MAX_BYTES (decoded, per attachment), default 25 MiB */
    get attachmentScanMaxBytes() {
        return this._attachmentScanNumber('ATTACHMENT_SCAN_MAX_BYTES', 26214400);
    }

    /** @returns {number} ATTACHMENT_SCAN_MAX_LEAVES (attachments per resource), default 20 */
    get attachmentScanMaxLeaves() {
        return this._attachmentScanNumber('ATTACHMENT_SCAN_MAX_LEAVES', 20);
    }

    /** @returns {number} ATTACHMENT_SCAN_MAX_RESOURCE_BYTES (decoded, per resource), default 50 MiB */
    get attachmentScanMaxResourceBytes() {
        return this._attachmentScanNumber('ATTACHMENT_SCAN_MAX_RESOURCE_BYTES', 52428800);
    }

    /** @returns {number} ATTACHMENT_SCAN_MAX_CONCURRENT (scans in flight per process), default 4 */
    get attachmentScanMaxConcurrent() {
        return this._attachmentScanNumber('ATTACHMENT_SCAN_MAX_CONCURRENT', 4);
    }

    /** @returns {number} ATTACHMENT_SCAN_MAX_CONCURRENT_PER_USER (scans in flight per user per process), default 2 */
    get attachmentScanMaxConcurrentPerUser() {
        return this._attachmentScanNumber('ATTACHMENT_SCAN_MAX_CONCURRENT_PER_USER', 2);
    }

    /** @returns {number} ATTACHMENT_SCAN_MAX_QUEUED (scans that may wait for a slot per process), default 100 */
    get attachmentScanMaxQueued() {
        return this._attachmentScanNumber('ATTACHMENT_SCAN_MAX_QUEUED', 100);
    }

    /** @returns {number} ATTACHMENT_SCAN_MAX_QUEUED_PER_USER (scans one user may have waiting per process), default 20 */
    get attachmentScanMaxQueuedPerUser() {
        return this._attachmentScanNumber('ATTACHMENT_SCAN_MAX_QUEUED_PER_USER', 20);
    }

    /** @returns {number} ATTACHMENT_SCAN_BREAKER_FAILURES, default 5 */
    get attachmentScanBreakerFailures() {
        return this._attachmentScanNumber('ATTACHMENT_SCAN_BREAKER_FAILURES', 5);
    }

    /** @returns {number} ATTACHMENT_SCAN_BREAKER_OPEN_MS, default 30000 */
    get attachmentScanBreakerOpenMs() {
        return this._attachmentScanNumber('ATTACHMENT_SCAN_BREAKER_OPEN_MS', 30000);
    }

    /**
     * Reads a positive integer from the environment, or returns NaN for an invalid value so
     * attachmentScanConfig can name the variable.
     * @param {string} name
     * @param {number} fallback
     * @returns {number}
     */
    _attachmentScanNumber(name, fallback) {
        const raw = env[name];
        if (raw === undefined || raw === '') {
            return fallback;
        }
        return /^[1-9][0-9]*$/.test(String(raw).trim()) ? parseInt(raw, 10) : Number.NaN;
    }

    /**
     * All attachment scan settings, validated. Throws an Error that names the offending
     * variable (never its value) when a setting is invalid, or when the mode is not off and the
     * scanner URL is missing, not a URL, or not https (http is allowed only for localhost and
     * loopback addresses).
     * @returns {Readonly<{mode: string, scope: string, url: string|undefined, timeoutMs: number,
     *     maxBytes: number, maxLeaves: number, maxResourceBytes: number, maxConcurrent: number,
     *     maxConcurrentPerUser: number, maxQueued: number, maxQueuedPerUser: number,
     *     breakerFailures: number, breakerOpenMs: number}>}
     */
    get attachmentScanConfig() {
        const mode = this.attachmentScanMode;
        if (!['off', 'shadow', 'enforce'].includes(mode)) {
            throw new Error('ATTACHMENT_SCAN_MODE must be off, shadow or enforce');
        }
        const scope = this.attachmentScanScope;
        if (!['patient', 'all'].includes(scope)) {
            throw new Error('ATTACHMENT_SCAN_SCOPE must be patient or all');
        }
        const numbers = {
            timeoutMs: ['ATTACHMENT_SCAN_TIMEOUT_MS', this.attachmentScanTimeoutMs],
            maxBytes: ['ATTACHMENT_SCAN_MAX_BYTES', this.attachmentScanMaxBytes],
            maxLeaves: ['ATTACHMENT_SCAN_MAX_LEAVES', this.attachmentScanMaxLeaves],
            maxResourceBytes: ['ATTACHMENT_SCAN_MAX_RESOURCE_BYTES', this.attachmentScanMaxResourceBytes],
            maxConcurrent: ['ATTACHMENT_SCAN_MAX_CONCURRENT', this.attachmentScanMaxConcurrent],
            maxConcurrentPerUser: [
                'ATTACHMENT_SCAN_MAX_CONCURRENT_PER_USER', this.attachmentScanMaxConcurrentPerUser
            ],
            maxQueued: ['ATTACHMENT_SCAN_MAX_QUEUED', this.attachmentScanMaxQueued],
            maxQueuedPerUser: ['ATTACHMENT_SCAN_MAX_QUEUED_PER_USER', this.attachmentScanMaxQueuedPerUser],
            breakerFailures: ['ATTACHMENT_SCAN_BREAKER_FAILURES', this.attachmentScanBreakerFailures],
            breakerOpenMs: ['ATTACHMENT_SCAN_BREAKER_OPEN_MS', this.attachmentScanBreakerOpenMs]
        };
        const values = {};
        for (const [key, [name, value]] of Object.entries(numbers)) {
            if (!Number.isInteger(value) || value <= 0) {
                throw new Error(`${name} must be a positive integer`);
            }
            if (value > ATTACHMENT_SCAN_UPPER_BOUNDS[key]) {
                throw new Error(`${name} must not be more than ${ATTACHMENT_SCAN_UPPER_BOUNDS[key]}`);
            }
            values[key] = value;
        }
        let url;
        if (mode !== 'off') {
            url = this._validatedAttachmentScanUrl();
        }
        return Object.freeze({ mode, scope, url, ...values });
    }

    /**
     * @returns {string} the scanner URL without a trailing slash
     */
    _validatedAttachmentScanUrl() {
        const raw = this.attachmentScanUrl;
        let parsed;
        try {
            parsed = new URL(raw);
        } catch {
            throw new Error('ATTACHMENT_SCAN_URL must be set to the document scanner URL');
        }
        if (parsed.username || parsed.password || parsed.search || parsed.hash) {
            throw new Error('ATTACHMENT_SCAN_URL must not contain credentials, a query or a fragment');
        }
        const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
        const allowed = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback);
        if (!allowed) {
            throw new Error('ATTACHMENT_SCAN_URL must use https (http only for localhost)');
        }
        return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
    }

    /**
     * Maximum number of JSON Patch operations allowed per PATCH request for Group.member
     * Default: 10000 (empirically determined based on performance testing)
     * Can be overridden via GROUP_PATCH_OPERATIONS_LIMIT environment variable
     * @returns {number}
     */
    get groupPatchOperationsLimit() {
        return parseInt(env.GROUP_PATCH_OPERATIONS_LIMIT || '10000', 10);
    }

    /**
     * Maximum GroupMember rows GraphQL Group.member reads for an extended Group: the page size when
     * _count is omitted and the cap on _count. A request reads at most one such page. Embedded
     * Groups are not limited by it.
     * Default: 50000. Can be overridden via GRAPHQL_GROUP_MEMBER_MAX_COUNT environment variable
     * @returns {number}
     */
    get graphqlGroupMemberMaxCount() {
        return parseInt(env.GRAPHQL_GROUP_MEMBER_MAX_COUNT || '50000', 10);
    }

    /**
     * Enables the MongoDB-native large-Group member storage: the GroupMember_4_0_0 /
     * GroupMember_4_0_0_History collections, the `_extended` branch of
     * GroupMemberPatchStrategy.determineGroupMemberType, and the checks in
     * src/utils/groupPromotion.js: once member[] is over groupMemberPromotionLimit,
     * getGroupMemberLimitError rejects a POST/PUT/$merge and promoteExistingGroupIfNeeded promotes
     * the Group to this storage on a PATCH, unless a member has no entity.reference.
     * Default: false -- when disabled, a Group already marked
     * `_extended: true` still has its member changes rejected on PUT/$merge (see
     * getExtendedGroupMemberWriteError) rather than silently falling back to the embedded regime
     * (which would risk writing member[] inline on a Group whose roster already lives in
     * GroupMember_4_0_0), but no further Group can be promoted into this storage while the flag
     * is off. Independent of enableClickHouse -- a Group is tracked by at most one of the two
     * external-storage mechanisms, never both.
     * @returns {boolean}
     */
    get enableExtendedGroup() {
        return isTrue(env.ENABLE_EXTENDED_GROUP);
    }

    /**
     * Number of GroupMember rows tombstoned and hard-deleted per RemoveHelper.deleteManyAsync call
     * when an extended Group is deleted. Bounds per-call memory and the size of the $in list;
     * batches run one after another.
     * A value that is not a whole number of at least 1 falls back to the default: a limit of 0
     * means "no limit" to MongoDB, which would load the whole roster in one pass.
     * Default: 1000
     * @returns {number}
     */
    get groupMemberCascadeDeleteBatchSize() {
        const batchSize = parseInt(env.GROUP_MEMBER_CASCADE_DELETE_BATCH_SIZE, 10);
        return Number.isInteger(batchSize) && batchSize >= 1 ? batchSize : 1000;
    }

    /**
     * ClickHouse request timeout in milliseconds
     * Default: 180000ms (3 minutes) for large batch inserts
     * @returns {number}
     */
    get clickHouseRequestTimeout() {
        return parseInt(env.CLICKHOUSE_REQUEST_TIMEOUT || String(DEFAULT_CLICKHOUSE.REQUEST_TIMEOUT_MS), 10);
    }

    /**
     * ClickHouse maximum number of connections in pool
     * @returns {number}
     */
    get clickHouseMaxConnections() {
        return parseInt(env.CLICKHOUSE_MAX_CONNECTIONS || String(DEFAULT_CLICKHOUSE.MAX_CONNECTIONS), 10);
    }

    /**
     * ClickHouse idle socket TTL in milliseconds.
     * Keep-alive sockets idle longer than this are discarded before reuse instead
     * of being handed to a new request, preventing reuse of a socket the server
     * has already closed (a primary cause of intermittent ECONNRESET/EPIPE under
     * sustained load). Must stay below the ClickHouse server keep_alive_timeout
     * (3s pre-23.11, 10s after). Passed as keep_alive.idle_socket_ttl.
     * Default: 2500ms.
     * @returns {number}
     */
    get clickHouseIdleSocketTtl() {
        return parseInt(env.CLICKHOUSE_IDLE_SOCKET_TTL_MS || String(DEFAULT_CLICKHOUSE.IDLE_SOCKET_TTL_MS), 10);
    }

    /**
     * Whether ClickHouse should send progress in HTTP headers during long-running
     * operations. This keeps the underlying socket alive (periodic header writes)
     * so long queries/inserts are not torn down mid-flight, avoiding "socket was
     * closed or ended before the response was fully read" / ECONNRESET warnings.
     * Default: false (opt-in) because the server default progress interval (100ms)
     * can overflow Node's 16KB header limit on long queries.
     * Set CLICKHOUSE_SEND_PROGRESS_IN_HTTP_HEADERS=true to enable.
     * @returns {boolean}
     */
    get clickHouseSendProgressInHttpHeaders() {
        return isTrue(env.CLICKHOUSE_SEND_PROGRESS_IN_HTTP_HEADERS);
    }

    /**
     * http_headers_progress_interval_ms applied when progress headers are enabled.
     * Keep >= 10000 to avoid HPE_HEADER_OVERFLOW. Default: 30000ms.
     * @returns {number}
     */
    get clickHouseHttpHeadersProgressIntervalMs() {
        return Math.max(
            10000,
            parseInt(
                env.CLICKHOUSE_HTTP_HEADERS_PROGRESS_INTERVAL_MS ||
                    String(DEFAULT_CLICKHOUSE.HTTP_HEADERS_PROGRESS_INTERVAL_MS),
                10
            )
        );
    }

    get accessHistoryBatchSize() {
        return parseInt(env.ACCESS_HISTORY_BATCH_SIZE || '10000', 10);
    }

    get accessHistoryMaxParallelProcess() {
        return parseInt(env.ACCESS_HISTORY_MAX_PARALLEL_PROCESS || '10', 10);
    }

    get enableDelegatedAccessDetection() {
        return isTrue(env.ENABLE_DELEGATED_ACCESS_DETECTION);
    }

    /**
     * Reads the per-resource permission entries and the permitted sensitive categories of a
     * delegated actor's data-sharing Consent into its filtering rules. Default off: the rules
     * carry only what they carry today.
     * @return {boolean}
     */
    get enableDelegatedConsentResourcePermissions() {
        return isTrue(env.ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS);
    }

    /**
     * Lets a RelatedPerson delegated token create, update, patch and merge resources, bounded by
     * the delegate's scopes and the grantor's data-sharing Consent. Ignored (false) while
     * ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS is off, because there would be no per-resource
     * Consent rules to check against. Default off: delegated tokens stay read-only.
     * @return {boolean}
     */
    get enableDelegatedAccessWrites() {
        return isTrue(env.ENABLE_DELEGATED_ACCESS_WRITES) && this.enableDelegatedConsentResourcePermissions;
    }

    /**
     * Applies the read permissions of the grantor's data-sharing Consent to what a RelatedPerson
     * delegated token may read. Ignored (false) while
     * ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS is off. Default off.
     * @return {boolean}
     */
    get enableDelegatedReadConsentResourcePermissions() {
        return (
            isTrue(env.ENABLE_DELEGATED_READ_CONSENT_RESOURCE_PERMISSIONS) &&
            this.enableDelegatedConsentResourcePermissions
        );
    }

    /**
     * The names of the delegated flags that are turned on in the environment but ignored because
     * ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS is off. Empty when that flag is on.
     * @return {string[]}
     */
    get delegatedFlagsIgnoredWithoutConsentResourcePermissions() {
        if (this.enableDelegatedConsentResourcePermissions) {
            return [];
        }
        return ['ENABLE_DELEGATED_ACCESS_WRITES', 'ENABLE_DELEGATED_READ_CONSENT_RESOURCE_PERMISSIONS'].filter(
            (name) => isTrue(env[name])
        );
    }

    /**
     * A RelatedPerson delegated token is evaluated on its SMART v2 letter scopes only. Needs
     * ENABLE_SMART_V2_CRUDS_SCOPES on too: with that flag off the letters do not parse, so the
     * delegate is denied. Default off.
     * @return {boolean}
     */
    get enableDelegatedV2ScopesOnly() {
        return isTrue(env.ENABLE_DELEGATED_V2_SCOPES_ONLY);
    }

    /**
     * Kill switch for SMART v2 fine-grained (`.cruds`) scope suffix grammar. Default off: a
     * scope token with a v2 suffix (e.g. `user/Patient.rs`, `access/tenantA.c`) parses as
     * invalid until this is enabled, exactly matching this server's original behavior of
     * only recognizing the legacy `read`/`write`/`*` suffixes. Recognizing v2 grammar is a
     * one-way loosening of what scope strings are honored (see docs/specs/
     * smart-v2-scope-granularity.md, "Open items") -- turn on only once every
     * phase of that design has shipped and live IdP client scope configurations have been
     * audited for strings that would newly parse as valid v2 grammar.
     */
    get enableSmartV2CrudsScopes() {
        return isTrue(env.ENABLE_SMART_V2_CRUDS_SCOPES);
    }

    /**
     * Minimum FHIR R4 `identity-assuranceLevel` (`level1`-`level4`) a `Person.link` must carry
     * to be considered trustworthy enough to follow during Person.link traversal
     * (personToPatientIdsExpander.js). Used by both the dry-run logging
     * (logPersonLinkAssuranceBelowMinimum) and the enforcement gate
     * (enforcePersonLinkAssuranceMinimum) below.
     * @return {string}
     */
    get personLinkAssuranceMinimumLevel() {
        return env.PERSON_LINK_ASSURANCE_MINIMUM_LEVEL || DEFAULT_ASSURANCE_MINIMUM_LEVEL;
    }

    /**
     * When true, logs a warning every time a `Person.link` below
     * personLinkAssuranceMinimumLevel is followed during traversal, without changing traversal
     * behavior. Meant to be observed in a real environment (to see whether real Person.link data
     * is populated meaningfully enough) before enforcePersonLinkAssuranceMinimum is ever
     * considered. Defaults to false.
     * @return {boolean}
     */
    get logPersonLinkAssuranceBelowMinimum() {
        return isTrue(env.LOG_PERSON_LINK_ASSURANCE_BELOW_MINIMUM);
    }

    /**
     * When true, excludes a `Person.link` below personLinkAssuranceMinimumLevel from being
     * followed during traversal (personToPatientIdsExpander.js), instead of merely logging it.
     *
     * Do NOT enable this in any real environment without first running with
     * logPersonLinkAssuranceBelowMinimum=true there long enough to confirm real Person.link data
     * actually clears the configured minimum -- enabling this blind risks silently dropping
     * legitimate links (e.g. the intentional cross-tenant Main-Person-to-Client-Person linking
     * this data model relies on) if real assurance data turns out to be sparse or absent.
     * Defaults to false, in code, regardless of environment configuration.
     * @return {boolean}
     */
    get enforcePersonLinkAssuranceMinimum() {
        return isTrue(env.ENFORCE_PERSON_LINK_ASSURANCE_MINIMUM);
    }

    /**
     * When true, a patient token can add or remove, in a resource's patient field, only references
     * to patients it can access. When false, such a write is only logged.
     * @return {boolean}
     */
    get enforcePatientScopeAllPatientReferences() {
        return isTrue(env.ENFORCE_PATIENT_SCOPE_ALL_PATIENT_REFERENCES);
    }

    /**
     * When true, a patient token cannot create a Person. When false, such a write is only logged.
     * @return {boolean}
     */
    get blockPatientScopePersonCreate() {
        return isTrue(env.BLOCK_PATIENT_SCOPE_PERSON_CREATE);
    }

    /**
     * When true, no token can add a proxy patient link to a Person. When false, such a write is
     * only logged.
     * @return {boolean}
     */
    get blockProxyPatientPersonLink() {
        return isTrue(env.BLOCK_PROXY_PATIENT_PERSON_LINK);
    }

    get dataSharingAccessCodes() {
        return this._parseCommaSeparatedList(
            env.DATA_SHARING_ACCESS_CONSENT_CODES,
            [CONSENT_CATEGORY.DATA_SHARING_ACCESS.CODE]
        );
    }

    /**
     * Allowed S3 buckets for bulk import
     * @return {string[]}
     */
    get bulkImportAllowedS3Buckets() {
        return this._parseCommaSeparatedList(env.BULK_IMPORT_ALLOWED_S3_BUCKETS, []);
    }

    /**
     * Maximum number of files per bulk import request
     * @return {number}
     */
    get bulkImportMaxFilesPerRequest() {
        const parsed = parseInt(env.BULK_IMPORT_MAX_FILES_PER_REQUEST, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 100;
    }

    /**
     * Kafka topic for bulk import byte-range messages
     * @return {string}
     */
    get kafkaBulkImportEventTopic() {
        return env.KAFKA_BULK_IMPORT_EVENT_TOPIC || 'fhir_server.bulk_import.events';
    }

    /**
     * Kafka consumer group ID for bulk import consumers
     * @return {string}
     */
    get bulkImportConsumerGroupId() {
        return env.BULK_IMPORT_CONSUMER_GROUP_ID || 'fhir-bulk-import-consumer';
    }

    /**
     * Byte-range marker size in MB for bulk import file splitting
     * @return {number}
     */
    get bulkImportRangeSizeMb() {
        const parsed = parseInt(env.BULK_IMPORT_RANGE_SIZE_MB, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 100;
    }

    /**
     * How long an async-job entrypoint waits for its consumers to join their groups before
     * giving up and exiting. Must exceed the consumer rebalance timeout (60s default), or a
     * replica starting during another member's rebalance crash-loops and forces more rebalances,
     * and must stay well under the startup probe window (150s) so boot still fits in it.
     * @return {number}
     */
    get asyncJobConsumerJoinTimeoutMs() {
        const raw = env.ASYNC_JOB_CONSUMER_JOIN_TIMEOUT_MS;
        // Digits only ('120s' must not parse as 120 ms), above the rebalance timeout, and within
        // the largest delay setTimeout honors (anything larger fires after 1 ms, so every replica
        // would give up on the join immediately).
        const parsed = /^\d+$/.test(raw ?? '') ? Number(raw) : NaN;
        return parsed > 60000 && parsed <= 2147483647 ? parsed : 90000;
    }

    /**
     * Maximum concurrent S3 HEAD requests when the orchestrator validates a bulk import's inputs
     * @return {number}
     */
    get bulkImportHeadS3Concurrency() {
        const parsed = parseInt(env.BULK_IMPORT_HEAD_S3_CONCURRENCY, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 8;
    }

    /**
     * Minimum file size in MB for bulk import
     * @return {number}
     */
    get bulkImportMinFileSizeMb() {
        const parsed = parseInt(env.BULK_IMPORT_MIN_FILE_SIZE_MB, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 50;
    }

    /**
     * Maximum file size in GB for bulk import
     * @return {number}
     */
    get bulkImportMaxFileSizeGb() {
        const parsed = parseInt(env.BULK_IMPORT_MAX_FILE_SIZE_GB, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
    }

    /**
     * Maximum line size in MB for bulk import NDJSON files
     * @return {number}
     */
    get bulkImportMaxLineSizeMb() {
        const parsed = parseInt(env.BULK_IMPORT_MAX_LINE_SIZE_MB, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 16;
    }

    /**
     * Number of resources to buffer before flushing a Mongo bulk write during bulk import
     * @return {number}
     */
    get bulkImportBatchSize() {
        const parsed = parseInt(env.BULK_IMPORT_BATCH_SIZE, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 100;
    }

    /**
     * Delay in milliseconds between bulk import batch flushes, to pace MongoDB write load
     * @return {number}
     */
    get bulkImportBatchDelayMs() {
        const parsed = parseInt(env.BULK_IMPORT_BATCH_DELAY_MS, 10);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    }

    /**
     * Kafka topic for bulk import task-created notifications
     * @return {string}
     */
    get kafkaBulkImportTaskCreatedTopic() {
        return env.KAFKA_BULK_IMPORT_TASK_CREATED_TOPIC || 'fhir_server.bulk_import.requested';
    }

    /**
     * Kafka consumer group ID for the import orchestrator
     * @return {string}
     */
    get bulkImportOrchestratorGroupId() {
        return env.BULK_IMPORT_ORCHESTRATOR_GROUP_ID || 'fhir-bulk-import-orchestrator';
    }

    get bulkImportRangeProgressGroupId() {
        return env.BULK_IMPORT_RANGE_PROGRESS_GROUP_ID || 'fhir-bulk-import-range-progress';
    }

    /**
     * Kafka topic for worker->orchestrator range-progress reports (ImportRangeStarted/
     * ImportRangeCompleted/ImportRangeFailed). The orchestrator is the only process that ever
     * writes to the Task resource once it exists -- workers only emit onto this topic, never
     * touch the Task themselves -- so a redelivered or reordered report is always resolved by
     * a single consumer instead of racing another writer.
     * @return {string}
     */
    get kafkaBulkImportRangeProgressTopic() {
        return env.KAFKA_BULK_IMPORT_RANGE_PROGRESS_TOPIC || 'fhir_server.bulk_import.processing.events';
    }

    // ── Kafka v2 (new MSK cluster) ──────────────────────────────────────────

    /**
     * @return {boolean}
     */
    get kafkaV2EnableEvents() {
        return isTrue(env.ENABLE_EVENTS_KAFKA_V2);
    }

    /**
     * @return {string}
     */
    get kafkaV2ClientId() {
        return env.KAFKA_V2_CLIENT_ID || 'fhir-server';
    }

    /**
     * @return {string[]}
     */
    get kafkaV2Brokers() {
        return env.KAFKA_V2_URLS ? env.KAFKA_V2_URLS.split(',') : [];
    }

    /**
     * Whether the V2 producer asks the broker to auto-create a missing topic when it fetches topic
     * metadata (kafkajs `allowAutoTopicCreation`). MSK IAM authorizes that request as
     * `kafka-cluster:CreateTopic`, so a role that may only write to a topic must run with this off.
     * Defaults to on (the kafkajs default) when unset or empty. Any other value is read like the other
     * boolean flags: only '1' or 'true' keep it on, so set KAFKA_V2_ALLOW_AUTO_TOPIC_CREATION=0 to turn it off.
     * @return {boolean}
     */
    get kafkaV2AllowAutoTopicCreation() {
        const value = env.KAFKA_V2_ALLOW_AUTO_TOPIC_CREATION;
        return isTrueWithFallback(value === '' ? undefined : value, true);
    }

    /**
     * kafkajs per-broker connection timeout for the V2 producer/consumer, in ms. Separate from
     * `kafkaProducerTimeoutMs` (the per-send timeout) because a connect (TLS, SASL/IAM, metadata) is
     * slower than a produce.
     * @return {number}
     */
    get kafkaV2ConnectTimeoutMs() {
        const value = parseInt(env.KAFKA_V2_CONNECT_TIMEOUT_MS, 10);
        return Number.isInteger(value) && value > 0 ? value : 30000;
    }

    /**
     * @return {boolean}
     */
    get kafkaV2UseSsl() {
        return isTrue(env.KAFKA_V2_SSL);
    }

    /**
     * @return {boolean}
     */
    get kafkaV2UseSasl() {
        return isTrue(env.KAFKA_V2_SASL);
    }

    /**
     * Auth type: 'iam' for MSK IAM, 'scram' for SASL/SCRAM, or empty for no auth
     * @return {string}
     */
    get kafkaV2AuthType() {
        return env.KAFKA_V2_AUTH_TYPE || '';
    }

    /**
     * @return {string}
     */
    get kafkaV2AuthMechanism() {
        return env.KAFKA_V2_SASL_MECHANISM || 'scram-sha-512';
    }

    /**
     * @return {string|null}
     */
    get kafkaV2UserName() {
        return env.KAFKA_V2_SASL_USERNAME || null;
    }

    /**
     * @return {string|null}
     */
    get kafkaV2Password() {
        return env.KAFKA_V2_SASL_PASSWORD || null;
    }

    /**
     * @return {string}
     */
    get kafkaV2AwsRegion() {
        return env.KAFKA_V2_AWS_REGION || 'us-east-1';
    }

    /**
     * resource types for which a merge that changes only the top-level `date` is treated as no
     * change (no new version, history row or event). Comma-separated; defaults to Composition when
     * the variable is unset, and a set-but-empty value turns the rule off.
     * @return {string[]}
     */
    get mergeIgnoreDateOnlyChangeResourceTypes() {
        const configured = env.MERGE_IGNORE_DATE_ONLY_CHANGE_RESOURCE_TYPES;
        return configured === undefined ? ['Composition'] : this._parseCommaSeparatedList(configured);
    }

    /**
     * returns list of external services where restriction needs to be applied to request
     * @return {Object.<string, string | null>}
     */
    get externalServicesWithRestrictions() {
        const servicesList = this._parseCommaSeparatedList(env.EXTERNAL_SERVICES_WITH_REQ_LIMIT);
        const servicesConfig = {};
        servicesList.forEach((service) => {
            let [serviceName, serviceUrlPrefix] = service.split('|').map((part) => part.trim());
            if (serviceUrlPrefix && serviceUrlPrefix.endsWith('/')) {
                serviceUrlPrefix = serviceUrlPrefix.slice(0, -1);
            }
            servicesConfig[serviceName.toLowerCase()] = serviceUrlPrefix || null;
        });
        return servicesConfig;
    }

}

module.exports = {
    ConfigManager
};
