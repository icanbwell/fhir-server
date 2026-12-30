'use strict';

/**
 * Custom OpenTelemetry instruments for fhir-server domain signals.
 *
 * # Why ambient module instead of constructor injection
 *
 * The OTel meter is process-wide ambient by construction. Pretending it's a
 * domain dependency that flows through DI cascades a constructor parameter
 * across every consumer (and every test that builds those consumers). Three
 * review rounds of a strict-DI version produced repeated breakage in unrelated
 * test files (constructor cascade) and scattered emission across 13 sites,
 * each independently responsible for partitioning correctly. We chose ambient
 * + boundary emission instead.
 *
 * Emission lives at a small set of domain-boundary choke points (six call
 * lines across four files: merge.js mergeAsync + executeMerge, resourceValidator.js,
 * everythingHelper.js, kafkaClient.js). Each call site has the function-return
 * scope containing all data needed — no scatter, no synchronization burden.
 *
 * BAI-229 extends the same pattern to bulk $import: three more choke points
 * (BulkImportHandler.handleTaskCreatedAsync + headS3FilesAsync,
 * BulkImportHandler.handleImportRangeRequestedAsync, S3NdjsonReader.readNdjsonAsync).
 * `recordImportResourceOutcomes` reuses `tallyMergeOutcomes` unchanged — a bulk-import
 * byte range produces the same `MergeResultEntry[]` shape a merge does, so the
 * per-resource-type tally logic (and its disjointness guarantee) applies as-is.
 *
 * # Why finally for emission, not by construction
 *
 * Some boundaries (mergeAsync, executeMerge) have a try/catch that rethrows or
 * an AbortError fallthrough that returns without rethrow. Emission must fire
 * on every exit path including abort and rethrow, so emission goes in `finally`,
 * not at the success-return point. The "regression-revert smoke" test in the
 * acceptance criteria flips finally to a success-return-only emission and
 * confirms an integration test fails — that is how we know the finally is
 * load-bearing.
 *
 * # Test seam: spy on the OTel instrument, never on the recording wrapper
 *
 * `metrics.mergeOutcomeCounter` etc. are property-on-the-module-object, so
 * `jest.spyOn(metrics, 'mergeOutcomeCounter.add')` works (use the OTel
 * instrument's own `.add` / `.record`). Spying on `metrics.recordMergeOutcomes`
 * gives FALSE GREENS when the production code does
 * `const { recordMergeOutcomes } = require('./metrics')` — the destructured
 * binding captures the original function before the spy replaces the property.
 * Pure-logic helpers (`tallyMergeOutcomes`, `worstSeverity`) are tested by
 * direct call, no spy.
 *
 * # PHI label discipline
 *
 * Label vocabularies are bounded sets defined as frozen constants. Never label
 * by id, _uuid, sourceAssigningAuthority, free-text fields, or anything
 * patient-identifying. Adding a label is additive only — never remove or
 * rename existing labels (per AGENTS.md schema evolution rule).
 *
 * See: docs/adr/0002-custom-opentelemetry-meters-via-dependency-injection.md
 */

const { metrics: otelMetrics } = require('@opentelemetry/api');
const { fhirSchemaValidator } = require('./fhirSchemaValidator');
const { DELEGATED_ACCESS_REASON } = require('./delegatedAccessDecision');
const {
    CLUSTER_CONNECTION_DROP_REASON,
    CLUSTER_HAND_OFF_RETRY_REASON
} = require('./cluster/clusterDispatchConstants');

const LABEL = Object.freeze({
    OUTCOME: 'outcome',
    RESOURCE_TYPE: 'resource_type',
    VALIDATION_STAGE: 'validation_stage',
    SEVERITY: 'severity',
    DIRECTION: 'direction',
    OPERATION: 'operation',
    TOPIC: 'topic',
    ERROR_CODE: 'error_code',
    SUBSYSTEM: 'subsystem',
    PATH: 'path',
    POOL: 'pool',
    REASON: 'reason',
    STAGE: 'stage',
    WORKER_SLOT: 'worker_slot',
    STATISTIC: 'statistic',
    STATUS: 'status',
    GROUP_ID: 'group_id',
    SUBJECT: 'subject',
    DECISION: 'decision'
});

const PRIMARY_EVENT_LOOP_DELAY_STATISTIC = Object.freeze({
    P99: 'p99',
    MAX: 'max'
});

const OUTCOME = Object.freeze({
    CREATED: 'created',
    UPDATED: 'updated',
    ERROR: 'error'
});

const HISTORY_STUB_OUTCOME = Object.freeze({
    FOUND: 'found',
    MISSING: 'missing',
    ERROR: 'error'
});

const VALIDATION_STAGE = Object.freeze({
    SCHEMA: 'schema',
    META: 'meta',
    REFERENCE: 'reference'
});

const DIRECTION = Object.freeze({
    INBOUND: 'inbound',
    OUTBOUND: 'outbound'
});

const OPERATION = Object.freeze({
    MERGE: 'merge',
    NDJSON: 'ndjson',
    EVERYTHING: 'everything'
});

const SUBSYSTEM = Object.freeze({
    KAFKA: 'kafka'
});

// The MongoDB driver's ConnectionCheckOutFailedEvent.reason values (mongodb 7.3.0,
// cmap/connection_pool.js). Bounded here rather than passed through, so a future driver
// version introducing a new reason string cannot silently widen label cardinality --
// anything unrecognized collapses to UNKNOWN.
const POOL_CHECKOUT_FAILURE_REASON = Object.freeze({
    TIMEOUT: 'timeout',
    POOL_CLOSED: 'poolClosed',
    CONNECTION_ERROR: 'connectionError'
});

// Distinguishes save-time validation (POST/PUT/$merge) from validate-time
// validation ($validate). Same instrument, different label values.
const PATH = Object.freeze({
    SAVE: 'save',
    VALIDATE: 'validate'
});

// What happened to one ImportRangeRequested message. published is counted by the
// orchestrator at split time; the rest by the worker. published minus (completed + failed)
// is the live backlog; the skipped_* values are redeliveries, i.e. wasted work.
const IMPORT_RANGE_OUTCOME = Object.freeze({
    PUBLISHED: 'published',
    STARTED: 'started',
    COMPLETED: 'completed',
    FAILED: 'failed',
    SKIPPED_DUPLICATE: 'skipped_duplicate',
    SKIPPED_TASK_FINISHED: 'skipped_task_finished',
    TASK_NOT_FOUND: 'task_not_found'
});

// Terminal Task statuses the orchestrator can write.
const IMPORT_TASK_STATUS = Object.freeze({
    COMPLETED: 'completed',
    FAILED: 'failed'
});

// What a write did with a Group member entry it did not store as sent.
const GROUP_MEMBER_MERGE_OUTCOME = Object.freeze({
    // merged into the first entry of the same member (embedded Group)
    MERGED_AWAY: 'merged_away',
    // not merged because its entity.reference is not a relative Type/id reference
    LEFT_AS_IS: 'left_as_is',
    // an add equal to the stored member, so nothing was written (extended Group)
    NO_CHANGE: 'no_change',
    // sent for a member over the per-member entry limit, so the write was rejected
    REJECTED: 'rejected'
});

// What a remove-by-entity PATCH op did on an embedded Group.
const GROUP_MEMBER_REMOVE_BY_ENTITY_OUTCOME = Object.freeze({
    // an entry the op removed
    REMOVED: 'removed',
    // an op that matched no entry
    NOT_FOUND: 'not_found'
});

// What the data view control lookup did for one subject in one request. hidden: the Consent hides
// at least one resource. no_consent: an enrolled owner with nothing hidden. not_enrolled: the
// owner is not in clientsWithDataConnectionViewControl, so no Consent was searched. no_person:
// the user is linked to no visible Person. fail_closed: the lookup failed and the request failed
// with it, rather than returning unfiltered data.
const VIEW_CONTROL_OUTCOME = Object.freeze({
    HIDDEN: 'hidden',
    NO_CONSENT: 'no_consent',
    NOT_ENROLLED: 'not_enrolled',
    NO_PERSON: 'no_person',
    FAIL_CLOSED: 'fail_closed'
});

// Whose Consent is applied: the user in the token, or the URL Person of a service token's
// `_applyDataViewControl` opt-in.
const VIEW_CONTROL_SUBJECT = Object.freeze({
    USER: 'user',
    OPT_IN: 'opt_in'
});

// Why a fail_closed lookup failed; anything else collapses to `error`.
const VIEW_CONTROL_FAIL_REASON = Object.freeze({
    NOT_FOUND: 'not_found',
    FORBIDDEN: 'forbidden',
    BAD_REQUEST: 'bad_request',
    ERROR: 'error'
});

// The user write the data view control refused because it targeted a resource the Consent hides.
const VIEW_CONTROL_WRITE_OPERATION = Object.freeze({
    PATCH: 'patch',
    UPDATE: 'update',
    MERGE: 'merge'
});

// Where a Consent-save cache invalidation failed after its retries.
const CACHE_INVALIDATION_FAILURE = Object.freeze({
    INCREMENT: 'increment',
    LINKED_PATIENT_LOOKUP: 'linked_patient_lookup'
});

// The outcome of one delegated access check. The reason label is DELEGATED_ACCESS_REASON, or
// NONE for an allow.
const DELEGATED_ACCESS_DECISION = Object.freeze({
    ALLOW: 'allow',
    REFUSE: 'refuse'
});

const DELEGATED_ACCESS_OPERATION = Object.freeze({
    READ: 'read',
    WRITE: 'write'
});

const DELEGATED_ACCESS_NO_REASON = 'none';

const UNKNOWN = 'unknown';

const SEVERITY_RANK = { error: 3, warning: 2, information: 1 };

/**
 * Worst severity present in an OperationOutcome's issues; null if none.
 * `operationOutcome.issue` is normally an array, but `validateResourceFromServerAsync`
 * sometimes assigns a single `OperationOutcomeIssue` to it — accept both shapes.
 *
 * @param {OperationOutcome|null|undefined} operationOutcome
 * @returns {string|null}
 */
function worstSeverity (operationOutcome) {
    if (!operationOutcome) {
        return null;
    }
    const issues = Array.isArray(operationOutcome.issue)
        ? operationOutcome.issue
        : (operationOutcome.issue ? [operationOutcome.issue] : []);
    let worst = null;
    let worstRank = 0;
    for (const issue of issues) {
        const sev = issue && issue.severity;
        const rank = SEVERITY_RANK[sev] || 0;
        if (rank > worstRank) {
            worst = sev;
            worstRank = rank;
        }
    }
    return worst;
}

/**
 * Pure-logic tally of MergeResultEntry list by (outcome, resource_type).
 * Returns Map<"outcome|resource_type", count>.
 *
 * Outcome derivation:
 *   created       => OUTCOME.CREATED
 *   updated       => OUTCOME.UPDATED
 *   issue present => OUTCOME.ERROR
 *   otherwise     => skipped (placeholder unchanged entry; no signal)
 *
 * Skip guard: when a Bundle resource fails 400-level validation,
 * `BundleResourceValidator` returns the OperationOutcome itself as a
 * preCheckErrors entry. Tallying that would mislabel `OperationOutcome` as a
 * resource_type and double-count the bundle's intended payload. We skip any
 * entry whose `resourceType === 'OperationOutcome'`.
 *
 * @param {Array<{created?: boolean, updated?: boolean, issue?: any, resourceType?: string}>} entries
 * @returns {Map<string, number>}
 */
function tallyMergeOutcomes (entries) {
    const tallies = new Map();
    if (!entries || entries.length === 0) {
        return tallies;
    }
    for (const entry of entries) {
        if (!entry) {
            continue;
        }
        if (entry.resourceType === 'OperationOutcome') {
            continue;
        }
        let outcome;
        if (entry.created) {
            outcome = OUTCOME.CREATED;
        } else if (entry.updated) {
            outcome = OUTCOME.UPDATED;
        } else if (entry.issue) {
            outcome = OUTCOME.ERROR;
        } else {
            continue;
        }
        const resourceType = entry.resourceType || UNKNOWN;
        const key = `${outcome}|${resourceType}`;
        tallies.set(key, (tallies.get(key) || 0) + 1);
    }
    return tallies;
}

const meter = otelMetrics.getMeter('fhir-server');

const mergeOutcomeCounter = meter.createCounter('fhir_merge_outcome_total', {
    description: 'Per-resource merge persistence outcomes (created/updated/error). Not patient-match confirmation.'
});

const validationFailureCounter = meter.createCounter('fhir_validation_failure_total', {
    description: 'FHIR validation failures by resource_type, validation_stage, path (save|validate), and worst severity present. Increments once per resource with any error-severity issue, not per issue.'
});

const bundleSizeHistogram = meter.createHistogram('fhir_bundle_size_entries', {
    description: 'Bundle entry counts by direction (inbound/outbound) and operation (merge/ndjson/everything).',
    unit: '1',
    advice: {
        explicitBucketBoundaries: [1, 10, 50, 100, 500, 1000, 5000, 10000, 50000]
    }
});

const everythingEmptyCounter = meter.createCounter('fhir_everything_empty_total', {
    description: 'Successful $everything responses returning a zero-entry bundle. Read-correctness signal: a 200 with an empty bundle is the consumer getting nothing while HTTP and latency look green.'
});

const everythingClientDisconnectCounter = meter.createCounter('fhir_everything_client_disconnect_total', {
    description: '$everything requests stopped early because the client disconnected. Aborted requests never reach the bundle-size histogram, so this is their volume signal.'
});

const kafkaRetryExhaustedCounter = meter.createCounter('fhir_kafka_retry_exhausted_total', {
    description: 'Kafka producer retry-loop exhaustion. Increments only when the retry loop runs out without success.'
});

const historyKafkaProducedCounter = meter.createCounter('fhir_history_kafka_produced_total', {
    description: 'History events successfully produced to Kafka, by resource_type.'
});

const historyKafkaFailedCounter = meter.createCounter('fhir_history_kafka_produce_failed_total', {
    description: 'History events that could not be produced to Kafka after retries, by resource_type. The MongoDB history write is unaffected.'
});

const historyKafkaProduceDurationHistogram = meter.createHistogram('fhir_history_kafka_produce_duration_seconds', {
    description: 'Wall-clock duration of one history Kafka produce call (including retries), by resource_type.',
    unit: 's'
});

const historyClickHouseReadsCounter = meter.createCounter('fhir_history_clickhouse_reads_total', {
    description: 'ClickHouse-backed _history reads, by resource_type and outcome (success/error).'
});

const historyClickHouseReadDurationHistogram = meter.createHistogram('fhir_history_clickhouse_read_duration_seconds', {
    description: 'Wall-clock duration of one ClickHouse _history query, by resource_type.',
    unit: 's'
});

const historyClickHouseReadRowsHistogram = meter.createHistogram('fhir_history_clickhouse_read_rows', {
    description: 'History rows returned by one ClickHouse _history query, by resource_type.'
});

const historyStubDownloadsCounter = meter.createCounter('fhir_history_stub_downloads_total', {
    description: 'History cloud-storage stubs requested from the history bucket on a ClickHouse _history read, by resource_type and outcome (found/missing/error).'
});

const historyStubDownloadDurationHistogram = meter.createHistogram('fhir_history_stub_download_duration_seconds', {
    description: 'Wall-clock duration of one history-bucket stub download on a ClickHouse _history read, by resource_type.',
    unit: 's'
});

const compositionSectionSearchWarningCounter = meter.createCounter('composition_section_search_warning_total', {
    description: 'Composition searches on section or entry that returned the offload warning entry (offloaded sections cannot match).'
});

const resourceOffloadCounter = meter.createCounter('resource_offload_total', {
    description: 'Offload decisions for a resource leaf stored outside MongoDB, by resource_type and outcome (offloaded, unchanged, inline).'
});

const resourceOffloadBytesHistogram = meter.createHistogram('resource_offload_bytes', {
    description: 'Bytes uploaded to cloud storage for one offloaded leaf, by resource_type.',
    unit: 'By',
    advice: {
        explicitBucketBoundaries: [1000, 10000, 100000, 1000000, 5000000, 10000000, 50000000, 100000000]
    }
});

const resourceOffloadBsonBytesHistogram = meter.createHistogram('resource_offload_bson_bytes', {
    description: 'BSON size of a leaf at the offload gate, by resource_type and outcome.',
    unit: 'By',
    advice: {
        explicitBucketBoundaries: [1000, 10000, 100000, 1000000, 4000000, 8000000, 16000000, 50000000]
    }
});

const resourceHydrateDurationHistogram = meter.createHistogram('resource_hydrate_duration_seconds', {
    description: 'Duration of one hydrate stage (s3_fetch, parse, enrich), by resource_type and stage.',
    unit: 's'
});

const resourceHydrateMissingCounter = meter.createCounter('resource_hydrate_missing_total', {
    description: 'Externalized leaves whose cloud storage object was missing on read, by resource_type. Any value is data loss.'
});

const resourceHydrateFailedCounter = meter.createCounter('resource_hydrate_failed_total', {
    description: 'Externalized leaves that could not be downloaded from cloud storage, by resource_type.'
});

const resourceHydrateBudgetExceededCounter = meter.createCounter('resource_hydrate_budget_exceeded_total', {
    description: 'Reads rejected because hydrating would exceed the per-request memory budget, by resource_type.'
});

const resourceOffloadInlineShadowCounter = meter.createCounter('resource_offload_inline_shadow_total', {
    description: 'Documents holding an inline value beside an externalized pointer, by resource_type.'
});

const historyMongoFallbackCounter = meter.createCounter('fhir_history_mongo_fallback_total', {
    description: 'History documents written to MongoDB because the Kafka produce failed while the MongoDB history write is disabled, by resource_type and reason.'
});

const historyMongoFallbackFailedCounter = meter.createCounter('fhir_history_mongo_fallback_failed_total', {
    description: 'History documents that could not be written to Kafka or to the MongoDB fallback, so history is lost, by resource_type and reason.'
});

const importOperationsTriggeredCounter = meter.createCounter('fhir_import_operations_triggered_total', {
    description: 'Bulk $import operations triggered — one per TaskCreated event the orchestrator begins processing (Task found, before S3 validation).'
});

const importResourcesProcessedCounter = meter.createCounter('fhir_import_resources_processed_total', {
    description: 'Bulk-imported resources successfully written, by resource_type and outcome (created/updated).'
});

const importResourcesFailedCounter = meter.createCounter('fhir_import_resources_failed_total', {
    description: 'Bulk-imported resources that failed to write, by resource_type.'
});

const importRangeDurationHistogram = meter.createHistogram('fhir_import_range_duration_seconds', {
    description: 'Wall-clock duration of processing a single bulk-import byte range (ImportRangeRequested), success or failure.',
    unit: 's'
});

const importS3ReadThroughputHistogram = meter.createHistogram('fhir_import_s3_read_throughput_bytes_per_second', {
    description: 'Effective S3 read throughput for a bulk-import byte range: bytes read divided by read duration. Recorded even on partial/aborted reads.',
    unit: 'By/s',
    // Default OTel bucket boundaries top out around 10000 -- far too small for throughput
    // measured in bytes/sec (real imports run in the hundreds of KB/s to tens of MB/s), which
    // clamps every observation into the overflow bucket and makes quantile queries meaningless.
    advice: {
        explicitBucketBoundaries: [1000, 10000, 100000, 500000, 1000000, 5000000, 10000000, 50000000]
    }
});

const importFileSizeHistogram = meter.createHistogram('fhir_import_file_size_bytes', {
    description: 'Size (bytes) of each S3 input file validated for bulk import.',
    unit: 'By',
    // Same overflow-bucket problem as the throughput histogram above -- file sizes run into the
    // tens/hundreds of MB, well past the default boundaries' ~10000 ceiling.
    advice: {
        explicitBucketBoundaries: [1000, 10000, 100000, 1000000, 5000000, 10000000, 50000000, 100000000, 500000000]
    }
});

const importRangesCounter = meter.createCounter('fhir_import_ranges_total', {
    description: 'Bulk-import byte ranges by outcome (published|started|completed|failed|skipped_duplicate|skipped_task_finished|task_not_found). published - (completed + failed) is the backlog; skipped_* are redeliveries.'
});

const importTasksCounter = meter.createCounter('fhir_import_tasks_total', {
    description: 'Bulk $import Tasks that reached a terminal status (completed|failed), counted when the orchestrator writes that status.'
});

const importTaskDurationHistogram = meter.createHistogram('fhir_import_task_duration_seconds', {
    description: 'Wall-clock time from Task.authoredOn to the orchestrator writing a terminal status, by status.',
    unit: 's',
    // Imports run for minutes to days, far past the default ~10s ceiling.
    advice: {
        explicitBucketBoundaries: [60, 300, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800]
    }
});

const kafkaConsumerGroupJoinsCounter = meter.createCounter('fhir_kafka_consumer_group_joins_total', {
    description: 'Consumer GROUP_JOIN events by group_id. One per consumer start is normal; a steady rate is rebalance or eviction churn (kafkajs rejoins after UNKNOWN_MEMBER_ID without emitting REBALANCING, so this is the only count that sees evictions).'
});

const groupMemberMergeEntriesCounter = meter.createCounter('fhir_group_member_merge_entries_total', {
    description: 'Group member entries a write did not store as sent, by outcome: merged_away (merged into the first entry of the same member), left_as_is (not merged, entity.reference is not a relative Type/id reference; counted only when the same write merged other entries), no_change (an extended Group add equal to the stored member, so nothing was written) and rejected (sent for a member over the per-member entry limit, so the write was rejected).'
});

const groupMemberRemoveByEntityCounter = meter.createCounter('fhir_group_member_remove_by_entity_total', {
    description: 'Group member remove-by-entity PATCH ops on embedded Groups, by outcome: removed (entries a remove-by-entity removed) and not_found (remove-by-entity ops that matched no entry).'
});

const mongoCheckoutTimeoutSelfExitCounter = meter.createCounter('fhir_mongo_checkout_timeout_self_exit_total', {
    description: 'Workers that shut themselves down after repeated MongoDB checkout timeouts on one pool, by pool. Each is a wedged pool that the cluster primary (or Kubernetes, in single-process mode) replaced with a fresh process.'
});

const mongoPoolCheckoutDurationHistogram = meter.createHistogram('fhir_mongo_pool_checkout_duration_seconds', {
    description: 'Time a request waited to check a connection out of a MongoDB pool, by pool. Recorded for successful and failed checkouts alike. This wait is invisible to the OTel mongodb instrumentation, which spans only the wire command -- a starved pool shows up there as a fast query preceded by nothing.',
    unit: 's',
    // A healthy checkout is sub-millisecond, so the low buckets are tight. The high buckets
    // exist because real incidents land there: a staging $merge burst produced a 13s pool
    // wait, and a checkout that hits waitQueueTimeoutMS would land at that timeout's value.
    advice: {
        explicitBucketBoundaries: [0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30]
    }
});

const attachmentScanCounter = meter.createCounter('fhir_attachment_scan_total', {
    description: 'Attachment malware scans by outcome (clean|infected|unsupported|unavailable|timeout|too_large|invalid|skipped|dropped|not_applicable|error), mode (shadow|enforce), resource type and, for unavailable/timeout/error, a reason (saturated|breaker_open|budget_exhausted|connection|timeout|unexpected_status|unusable_body|unknown_verdict|unexpected_error|collect_failed|no_token).'
});

const attachmentScanDurationHistogram = meter.createHistogram('fhir_attachment_scan_duration_seconds', {
    description: 'Time to scan the attachments of one resource, by outcome.',
    unit: 's',
    // a scan takes 1 to 3 s and the budget is 25 s, so the boundaries are dense across that range
    advice: { explicitBucketBoundaries: [0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 15, 25, 30, 60, 120] }
});

const attachmentScanBytesHistogram = meter.createHistogram('fhir_attachment_scan_bytes', {
    description: 'Decoded bytes sent to the attachment scanner per resource.',
    unit: 'By',
    // 1 KiB to 200 MiB, with the 11.25 MB upload cap and the 25 MiB attachment cap in the range
    advice: { explicitBucketBoundaries: [1024, 10240, 102400, 1048576, 5242880, 11796480, 26214400, 52428800, 104857600, 209715200] }
});

const attachmentScanRejectedCounter = meter.createCounter('fhir_attachment_scan_rejected_total', {
    description: 'Writes rejected in enforce mode because an attachment was not cleared, by reason code.'
});

const attachmentScanShadowWouldRejectCounter = meter.createCounter('fhir_attachment_scan_shadow_would_reject_total', {
    description: 'Shadow-mode scans whose outcome would have rejected the write in enforce mode, by outcome.'
});

const attachmentScanModeUpDownCounter = meter.createUpDownCounter('fhir_attachment_scan_mode_info', {
    description: 'Processes by effective attachment scanning mode and scope, counted once at startup, so a deployment left at off shows up.'
});

const attachmentScanBearingWriteCounter = meter.createCounter('fhir_attachment_scan_bearing_write_total', {
    description: 'Writes of a scanned resource type that carry inline attachment bytes, by mode and resource type; the rate the scan has to keep up with.'
});

const attachmentScanStageDurationHistogram = meter.createHistogram('fhir_attachment_scan_stage_duration_seconds', {
    description: 'Time spent in one stage of an attachment scan (collect|decode|scan).',
    unit: 's',
    advice: { explicitBucketBoundaries: [0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 25, 60] }
});

const attachmentScannerResponseCounter = meter.createCounter('fhir_attachment_scanner_response_total', {
    description: 'document-scanner responses by HTTP status, so a scanner that rejects member tokens (401|403) is told apart from an outage.'
});

const attachmentScanBreakerTransitionCounter = meter.createCounter('fhir_attachment_scan_breaker_transition_total', {
    description: 'Attachment scanner circuit breaker transitions by new state (open|closed); half-open is time-based and not a transition.'
});

const mongoPoolCheckoutFailedCounter = meter.createCounter('fhir_mongo_pool_checkout_failed_total', {
    description: 'MongoDB connection checkout failures by pool and reason (timeout|poolClosed|connectionError|unknown).'
});

const mongoPoolClearedCounter = meter.createCounter('fhir_mongo_pool_cleared_total', {
    description: 'MongoDB connection pool clears by pool. The driver clears a pool when it marks a server Unknown, so this rising alongside latency means SDAM churn rather than slow queries.'
});

const mongoPoolConnectionCreatedCounter = meter.createCounter('fhir_mongo_pool_connection_created_total', {
    description: 'MongoDB connections created by pool. On a warm pool this should sit near zero; a sustained rate means churn, which puts the SCRAM auth handshake on the request hot path.'
});

// The two occupancy instruments below are UpDownCounters rather than observable gauges.
// Two MongoClients can share a pool label (audit and its archive read-only client both use
// AUDIT_EVENT_MONGO_DB_NAME), and an observable gauge would need a registry to sum them --
// two callbacks observing the same attributes collapse to last-value-wins. An UpDownCounter
// sums deltas from every client natively, matches the add() style of every other instrument
// here, and holds no callbacks to unregister when a client closes. mongoPoolMonitor.js only
// emits a delta when its per-client state actually changes, which is what keeps the sum
// from drifting negative.
const mongoPoolConnectionsInUseUpDownCounter = meter.createUpDownCounter('fhir_mongo_pool_connections_in_use', {
    description: 'MongoDB connections currently checked out, by pool, summed across the server pools of that client. Read it alongside fhir_mongo_pool_wait_queue_size: sustained queueing means requests are waiting for a connection. Read it per process_pid, because each cluster worker has its own pool. A worker that exits keeps its last value until its series goes stale, so aggregate over a recent window (max by process_pid), not an unbounded sum.'
});

const mongoPoolWaitQueueSizeUpDownCounter = meter.createUpDownCounter('fhir_mongo_pool_wait_queue_size', {
    description: 'Requests currently waiting to check a connection out of a MongoDB pool, by pool. Any sustained non-zero value means requests are queued behind fhir_mongo_pool_connections_in_use before their query starts. Derived from checkout started/finished events, so alert on it staying above 0 for a sustained period, not on a single sample.'
});

// Recorded by every process that serves HTTP (each cluster worker, or the single process), in
// every CLUSTER_SCHEDULING mode. No label of its own: the resource's process_pid, with the pod,
// tells the workers apart.
const httpServerInFlightRequestsUpDownCounter = meter.createUpDownCounter('fhir_http_server_in_flight_requests', {
    description: 'HTTP requests this process is handling right now, from the request starting to its response closing (including a client that went away first). Read it by k8s_pod_name and process_pid to see how load spreads across the workers of a pod. A worker that exits keeps its last value until its series goes stale, so aggregate over a recent window (max by k8s_pod_name, process_pid), not an unbounded sum.'
});

const viewControlOutcomeCounter = meter.createCounter('fhir_view_control_outcome_total', {
    description: 'Data view control lookups, once per subject per request, by outcome (hidden|no_consent|not_enrolled|no_person|fail_closed), subject (user|opt_in) and, for fail_closed, reason. hidden / (hidden + no_consent) is how often the block changes a response; fail_closed is a read refused because the Consent could not be checked; opt_in is service-token use of _applyDataViewControl.'
});

const delegatedAccessDecisionCounter = meter.createCounter('fhir_delegated_access_decision_total', {
    description: 'Delegated (RelatedPerson) access decisions by decision (allow/refuse), reason (none for an allow), resource_type and operation (read/write).'
});

// The five cluster instruments below are recorded by the cluster primary only, when it hands
// connections to workers itself (CLUSTER_SCHEDULING=least_busy). They carry no worker label:
// worker ids grow with every re-fork, so they would be an unbounded label.
const clusterConnectionsDispatchedCounter = meter.createCounter('fhir_cluster_connections_dispatched_total', {
    description: 'Socket hand-offs from the cluster primary to a worker; a retried connection counts once per hand-off. When most requests arrive on their own connection this tracks the pod request rate; callers that reuse connections (cluster-local service calls) make it lower than http_server_request_duration_seconds_count.'
});

const clusterConnectionsDroppedCounter = meter.createCounter('fhir_cluster_connections_dropped_total', {
    description: 'Connections the cluster primary closed without serving, by reason (no_worker: every worker is starting, draining or gone; send_failed: the hand-off to the chosen worker failed; worker_exited: the worker exited before taking a connection sent to it). send_failed and worker_exited count only failures no other worker could take; a connection already written to a worker that died counts in fhir_cluster_connections_unconfirmed_total instead. The primary listens only once a worker is ready, so none are expected at pod start (a pod that is not listening yet counts nothing here); any drop means the pod is refusing traffic, for example while every worker restarts.'
});

const clusterConnectionsRetriedCounter = meter.createCounter('fhir_cluster_connections_retried_total', {
    description: 'Connections the cluster primary handed to another worker after a hand-off failed, by reason (send_failed or worker_exited, as in fhir_cluster_connections_dropped_total). docs/adr/0008-least-busy-connection-dispatch-in-cluster-primary.md explains why a retried request is never seen twice.'
});

const clusterConnectionsUnconfirmedCounter = meter.createCounter('fhir_cluster_connections_unconfirmed_total', {
    description: 'Connections the cluster primary had written to a worker that exited before its load reports showed it received them. They may be lost, and are not retried. A crash is the usual cause; a worker that exits cleanly right after taking connections can also add a few. See docs/adr/0008-least-busy-connection-dispatch-in-cluster-primary.md.'
});

const clusterDispatchWorkerScoreHistogram = meter.createHistogram('fhir_cluster_dispatch_worker_score', {
    description: 'Load score of the worker the cluster primary picked for each connection: in-flight requests, plus connections sent but not yet taken, plus blocked time (overdue load report / CLUSTER_BLOCKED_MS_PER_REQUEST), plus recent server errors. This is the least loaded worker, so a rising value means every worker in the pod is busy.',
    unit: '1',
    advice: {
        explicitBucketBoundaries: [0, 1, 2, 4, 8, 16, 32, 64]
    }
});

// Observed by the cluster primary in least_busy mode at each export (see observeClusterPrimary).
const clusterAvailableWorkersGauge = meter.createObservableGauge('fhir_cluster_available_workers', {
    description: 'Workers the cluster primary can send connections to right now: started (sent a load report) and not draining. Below the pod worker count outside start-up and shutdown means workers are restarting.',
    unit: '1'
});

// worker_slot is bounded by the worker count: a replacement worker takes the slot of the one it
// replaces. The primary logs each worker's slot and pid when it forks the worker.
const clusterWorkerScoreGauge = meter.createObservableGauge('fhir_cluster_worker_score', {
    description: 'Load score of each worker the cluster primary can send connections to, by worker_slot (0 to the worker count - 1; a replacement worker takes the slot of the one it replaces), at export time. The spread between the workers of a pod shows how evenly load is shared; read it by k8s_pod_name, worker_slot.',
    unit: '1'
});

// statistic is one of PRIMARY_EVENT_LOOP_DELAY_STATISTIC.
const clusterPrimaryEventLoopDelayGauge = meter.createObservableGauge('fhir_cluster_primary_event_loop_delay_seconds', {
    description: 'Event-loop delay of the cluster primary since the previous export, by statistic (p99|max). The primary hands every connection of the pod to a worker, so a sustained delay here delays every new connection.',
    unit: 's'
});

const viewControlWriteBlockedCounter = meter.createCounter('fhir_view_control_write_blocked_total', {
    description: 'User writes refused with a 404 because the target resource is hidden by the data view control Consent, by operation (patch|update|merge). A PATCH that drops a hidden duplicate and still writes the visible one is counted too. A request whose Consent lookup failed is not counted here: it is counted as fail_closed in fhir_view_control_outcome_total.'
});

const everythingCacheInvalidationFailedCounter = meter.createCounter('fhir_everything_cache_invalidation_failed_total', {
    description: 'Failed attempts to bump an $everything cache generation after a Consent save, after retries, by reason (increment|linked_patient_lookup). Each one leaves a window, up to the cache TTL, in which a cached $everything can still hold what the Consent now hides.'
});

const graphqlErrorsCounter = meter.createCounter('fhir_graphql_errors_total', {
    description: 'GraphQL errors by endpoint, operation_type, code (extensions.code) and root_field. One per error in a response, so a response with several failing fields counts each. Alert on code INTERNAL_SERVER_ERROR and DOWNSTREAM_*.'
});

const graphqlPartialResponsesCounter = meter.createCounter('fhir_graphql_partial_responses_total', {
    description: 'GraphQL responses that carry both data and errors, by endpoint and operation_type. The client gets a 200 with some fields null.'
});

/**
 * Splits a `tallyMergeOutcomes` composite key ("outcome|resourceType") back into its parts.
 * Shared by recordMergeOutcomes and recordImportResourceOutcomes so the key format has one
 * decoder, not two copies that could drift.
 * @param {string} key
 * @returns {{outcome: string, resourceType: string}}
 */
function decodeOutcomeTallyKey (key) {
    const sep = key.indexOf('|');
    return { outcome: key.substring(0, sep), resourceType: key.substring(sep + 1) };
}

/**
 * Memoized Set of every FHIR R4 resourceType this server knows about (same source
 * fhirSchemaValidator uses to validate saves -- see resourceValidator.js), lazily built on
 * first use rather than at module load so a test that mocks @opentelemetry/api but never
 * touches import metrics doesn't pay for it.
 * @returns {Set<string>}
 */
let validResourceTypesSet = null;
function getValidResourceTypesSet () {
    if (!validResourceTypesSet) {
        validResourceTypesSet = new Set(fhirSchemaValidator.getAllResourceTypes());
    }
    return validResourceTypesSet;
}

/**
 * Tally `entries` and emit fhir_merge_outcome_total once per (outcome,
 * resource_type) tuple.
 *
 * Caller contract: pass the entries representing a single emission window.
 * For non-streaming merge, that's the complete `mergeResults` list at function
 * exit. For streaming merge, the streaming transform pushes pre-check errors
 * and bulk-write outcomes onto a single `finalMergeResults` list disjoint by
 * UUID; emission happens once at pipeline finally. One tally per window
 * yields exactly one increment per resource.
 *
 * @param {Array<{created?: boolean, updated?: boolean, issue?: any, resourceType?: string}>} entries
 */
function recordMergeOutcomes (entries) {
    const tallies = tallyMergeOutcomes(entries);
    for (const [key, count] of tallies) {
        const { outcome, resourceType } = decodeOutcomeTallyKey(key);
        mergeOutcomeCounter.add(count, {
            [LABEL.OUTCOME]: outcome,
            [LABEL.RESOURCE_TYPE]: resourceType
        });
    }
}

/**
 * Emit fhir_validation_failure_total once if `operationOutcome` has any
 * error-severity issue. No-op otherwise.
 *
 * @param {OperationOutcome|null|undefined} operationOutcome
 * @param {string} resourceType
 * @param {string} validationStage  one of VALIDATION_STAGE.*
 * @param {string} validationPath   one of PATH.* — defaults to SAVE
 */
function recordValidationFailure (operationOutcome, resourceType, validationStage, validationPath) {
    const severity = worstSeverity(operationOutcome);
    if (severity !== 'error') {
        return;
    }
    validationFailureCounter.add(1, {
        [LABEL.RESOURCE_TYPE]: resourceType || UNKNOWN,
        [LABEL.VALIDATION_STAGE]: validationStage,
        [LABEL.SEVERITY]: severity,
        [LABEL.PATH]: validationPath || PATH.SAVE
    });
}

/**
 * Emit fhir_bundle_size_entries with direction=inbound for a merge boundary.
 * Always fires — inside try/finally on the calling boundary so abort/rethrow
 * paths still emit.
 *
 * @param {string} operation  one of OPERATION.* (typically MERGE or NDJSON)
 * @param {number} entryCount
 */
function recordInboundBundleSize (operation, entryCount) {
    bundleSizeHistogram.record(entryCount, {
        [LABEL.DIRECTION]: DIRECTION.INBOUND,
        [LABEL.OPERATION]: operation || UNKNOWN
    });
}

/**
 * Count a $everything request stopped early because the client disconnected.
 * @param {string} resourceType
 */
function recordEverythingClientDisconnect (resourceType) {
    everythingClientDisconnectCounter.add(1, {
        [LABEL.RESOURCE_TYPE]: resourceType || UNKNOWN
    });
}

/**
 * Emit fhir_bundle_size_entries with direction=outbound and (when entryCount===0)
 * fhir_everything_empty_total. One call covers both streaming and non-streaming
 * $everything modes — the caller resolves entry count based on
 * `responseStreamer ? streamedResources.length : (bundle.entry?.length ?? 0)`.
 *
 * @param {string} resourceType
 * @param {number} entryCount
 */
function recordOutboundEverything (resourceType, entryCount) {
    bundleSizeHistogram.record(entryCount, {
        [LABEL.DIRECTION]: DIRECTION.OUTBOUND,
        [LABEL.OPERATION]: OPERATION.EVERYTHING,
        [LABEL.RESOURCE_TYPE]: resourceType || UNKNOWN
    });
    if (entryCount === 0) {
        everythingEmptyCounter.add(1, {
            [LABEL.RESOURCE_TYPE]: resourceType || UNKNOWN
        });
    }
}

/**
 * Emit fhir_kafka_retry_exhausted_total when a Kafka producer retry loop
 * completes without success.
 *
 * @param {string} topic
 * @param {string|number|null|undefined} errorCode
 */
function recordKafkaRetryExhausted (topic, errorCode) {
    kafkaRetryExhaustedCounter.add(1, {
        [LABEL.TOPIC]: topic || UNKNOWN,
        [LABEL.ERROR_CODE]: errorCode != null ? String(errorCode) : UNKNOWN,
        [LABEL.SUBSYSTEM]: SUBSYSTEM.KAFKA
    });
}

/**
 * Count one Composition search that returned the offload warning entry.
 */
function recordCompositionSectionSearchWarning () {
    compositionSectionSearchWarningCounter.add(1);
}

/**
 * Count one offload decision and record the leaf sizes. Labels carry the resource type and outcome only.
 * @param {string} resourceType
 * @param {'offloaded'|'unchanged'|'inline'} outcome
 * @param {{bsonBytes?: number, storedBytes?: number}} [sizes]
 */
function recordResourceOffload (resourceType, outcome, { bsonBytes, storedBytes } = {}) {
    const attrs = { [LABEL.RESOURCE_TYPE]: resourceType };
    resourceOffloadCounter.add(1, { ...attrs, [LABEL.OUTCOME]: outcome });
    if (bsonBytes !== undefined) {
        resourceOffloadBsonBytesHistogram.record(bsonBytes, { ...attrs, [LABEL.OUTCOME]: outcome });
    }
    if (storedBytes !== undefined) {
        resourceOffloadBytesHistogram.record(storedBytes, attrs);
    }
}

/**
 * Record the duration of one hydrate stage.
 * @param {string} resourceType
 * @param {'s3_fetch'|'parse'|'enrich'} stage
 * @param {number} seconds
 */
function recordResourceHydrateDuration (resourceType, stage, seconds) {
    resourceHydrateDurationHistogram.record(seconds, {
        [LABEL.RESOURCE_TYPE]: resourceType, [LABEL.STAGE]: stage
    });
}

/**
 * Count a hydrate problem.
 * @param {'missing'|'failed'|'budget_exceeded'|'inline_shadow'} kind
 * @param {string} resourceType
 */
function recordResourceHydrateProblem (kind, resourceType) {
    const counters = {
        missing: resourceHydrateMissingCounter,
        failed: resourceHydrateFailedCounter,
        budget_exceeded: resourceHydrateBudgetExceededCounter,
        inline_shadow: resourceOffloadInlineShadowCounter
    };
    counters[kind].add(1, { [LABEL.RESOURCE_TYPE]: resourceType });
}

/**
 * Count history documents written to MongoDB because the Kafka produce failed.
 * @param {string} resourceType
 * @param {number} count documents written to MongoDB
 * @param {string} reason why the produce did not succeed
 */
function recordHistoryMongoFallback (resourceType, count, reason) {
    historyMongoFallbackCounter.add(count, {
        [LABEL.RESOURCE_TYPE]: resourceType || UNKNOWN,
        [LABEL.REASON]: reason || UNKNOWN
    });
}

/**
 * Count history documents lost because the Kafka produce failed and the MongoDB fallback write failed too.
 * @param {string} resourceType
 * @param {number} count documents that were not written to MongoDB
 * @param {string} reason why the fallback write failed
 */
function recordHistoryMongoFallbackFailed (resourceType, count, reason) {
    historyMongoFallbackFailedCounter.add(count, {
        [LABEL.RESOURCE_TYPE]: resourceType || UNKNOWN,
        [LABEL.REASON]: reason || UNKNOWN
    });
}

/**
 * Emit history Kafka produce metrics for one produce call (a chunk of messages).
 * @param {string} resourceType
 * @param {number} count messages in the call
 * @param {boolean} success
 * @param {number} durationSeconds
 */
function recordHistoryKafkaProduce (resourceType, count, success, durationSeconds) {
    const labels = { [LABEL.RESOURCE_TYPE]: resourceType || UNKNOWN };
    (success ? historyKafkaProducedCounter : historyKafkaFailedCounter).add(count, labels);
    historyKafkaProduceDurationHistogram.record(durationSeconds, labels);
}

/**
 * Record one ClickHouse-backed _history query.
 * @param {string} resourceType
 * @param {boolean} success
 * @param {number} rows rows returned (0 on failure)
 * @param {number} durationSeconds
 */
function recordHistoryClickHouseRead (resourceType, success, rows, durationSeconds) {
    const labels = { [LABEL.RESOURCE_TYPE]: resourceType || UNKNOWN };
    historyClickHouseReadsCounter.add(1, { ...labels, [LABEL.OUTCOME]: success ? 'success' : OUTCOME.ERROR });
    historyClickHouseReadDurationHistogram.record(durationSeconds, labels);
    if (success) {
        historyClickHouseReadRowsHistogram.record(rows, labels);
    }
}

/**
 * Record one download of history cloud-storage stubs for a ClickHouse _history read.
 * @param {string} resourceType
 * @param {number} requested stubs requested
 * @param {number} found stubs the bucket returned a body for
 * @param {number} durationSeconds
 */
function recordHistoryStubDownload (resourceType, requested, found, durationSeconds) {
    const labels = { [LABEL.RESOURCE_TYPE]: resourceType || UNKNOWN };
    historyStubDownloadsCounter.add(found, {
        ...labels, [LABEL.OUTCOME]: HISTORY_STUB_OUTCOME.FOUND
    });
    historyStubDownloadsCounter.add(requested - found, {
        ...labels, [LABEL.OUTCOME]: HISTORY_STUB_OUTCOME.MISSING
    });
    historyStubDownloadDurationHistogram.record(durationSeconds, labels);
}

/**
 * Record a download of history cloud-storage stubs for a ClickHouse _history read that threw: every
 * stub requested counts as `error`.
 * @param {string} resourceType
 * @param {number} requested stubs requested
 * @param {number} durationSeconds
 */
function recordHistoryStubDownloadError (resourceType, requested, durationSeconds) {
    const labels = { [LABEL.RESOURCE_TYPE]: resourceType || UNKNOWN };
    historyStubDownloadsCounter.add(requested, {
        ...labels, [LABEL.OUTCOME]: HISTORY_STUB_OUTCOME.ERROR
    });
    historyStubDownloadDurationHistogram.record(durationSeconds, labels);
}

/**
 * Emit fhir_import_operations_triggered_total once per TaskCreated event the
 * orchestrator begins processing.
 */
function recordImportOperationTriggered () {
    importOperationsTriggeredCounter.add(1);
}

/**
 * Tally a bulk-import byte range's `MergeResultEntry[]` (identical shape to a merge's
 * mergeResults) and emit fhir_import_resources_processed_total (created/updated) or
 * fhir_import_resources_failed_total (error), once per (outcome, resource_type) tuple.
 * Reuses `tallyMergeOutcomes` unchanged -- see module docstring.
 * @param {Array<{created?: boolean, updated?: boolean, issue?: any, resourceType?: string}>} entries
 */
function recordImportResourceOutcomes (entries) {
    const tallies = tallyMergeOutcomes(entries);
    const validResourceTypes = getValidResourceTypesSet();
    for (const [key, count] of tallies) {
        const { outcome, resourceType: rawResourceType } = decodeOutcomeTallyKey(key);
        // Unlike merge's resourceType (already routed through a real endpoint), a bulk-import
        // NDJSON line's resourceType can reach here straight from unvalidated input -- e.g.
        // handler.js's resourceError catch records a MergeResultEntry for a bad/unsupported
        // resourceType that failed before FhirResourceWriteSerializer could validate it. Bound
        // it to the known FHIR resourceType vocabulary before it becomes a label: an unbounded
        // string here would let a single malicious/malformed upload explode this instrument's
        // cardinality, and risks free-text/PHI-shaped input leaking into a metric label -- both
        // forbidden by the PHI label discipline in this module's docstring.
        const resourceType = validResourceTypes.has(rawResourceType) ? rawResourceType : UNKNOWN;
        if (outcome === OUTCOME.ERROR) {
            importResourcesFailedCounter.add(count, {
                [LABEL.RESOURCE_TYPE]: resourceType
            });
        } else {
            importResourcesProcessedCounter.add(count, {
                [LABEL.OUTCOME]: outcome,
                [LABEL.RESOURCE_TYPE]: resourceType
            });
        }
    }
}

/**
 * Emit fhir_import_range_duration_seconds for a single bulk-import byte range.
 * @param {number} durationSeconds
 */
function recordImportRangeDuration (durationSeconds) {
    importRangeDurationHistogram.record(durationSeconds);
}

/**
 * Emit fhir_import_s3_read_throughput_bytes_per_second for a single bulk-import S3 read.
 * No-op when durationSeconds is not positive (e.g. failure before any time elapsed) to
 * avoid a divide-by-zero / Infinity data point.
 * @param {number} bytesRead
 * @param {number} durationSeconds
 */
function recordImportS3ReadThroughput (bytesRead, durationSeconds) {
    if (!(durationSeconds > 0)) {
        return;
    }
    importS3ReadThroughputHistogram.record(bytesRead / durationSeconds);
}

/**
 * Emit fhir_import_file_size_bytes for a single S3 input file validated for bulk import.
 * @param {number} fileSizeBytes
 */
function recordImportFileSize (fileSizeBytes) {
    importFileSizeHistogram.record(fileSizeBytes);
}

/**
 * Emit fhir_import_ranges_total. An outcome outside IMPORT_RANGE_OUTCOME collapses to
 * UNKNOWN so a typo cannot widen label cardinality.
 * @param {string} outcome - one of IMPORT_RANGE_OUTCOME
 * @param {number} [count]
 */
function recordImportRanges (outcome, count = 1) {
    if (!(count > 0)) {
        return;
    }
    const isKnown = Object.values(IMPORT_RANGE_OUTCOME).includes(outcome);
    importRangesCounter.add(count, { [LABEL.OUTCOME]: isKnown ? outcome : UNKNOWN });
}

/**
 * Emit fhir_import_tasks_total and, when the duration is known, fhir_import_task_duration_seconds.
 * @param {string} status - one of IMPORT_TASK_STATUS
 * @param {number} [durationSeconds] - omitted or non-finite when Task.authoredOn is missing
 */
function recordImportTaskFinished (status, durationSeconds) {
    const isKnown = Object.values(IMPORT_TASK_STATUS).includes(status);
    const label = { [LABEL.STATUS]: isKnown ? status : UNKNOWN };
    importTasksCounter.add(1, label);
    if (Number.isFinite(durationSeconds) && durationSeconds >= 0) {
        importTaskDurationHistogram.record(durationSeconds, label);
    }
}

/**
 * Emit fhir_kafka_consumer_group_joins_total.
 * @param {string} groupId
 */
function recordKafkaConsumerGroupJoin (groupId) {
    kafkaConsumerGroupJoinsCounter.add(1, { [LABEL.GROUP_ID]: groupId || UNKNOWN });
}

/**
 * Emit fhir_group_member_merge_entries_total. An outcome outside GROUP_MEMBER_MERGE_OUTCOME
 * collapses to UNKNOWN so a typo cannot widen label cardinality.
 * @param {string} outcome - one of GROUP_MEMBER_MERGE_OUTCOME
 * @param {number} [count]
 */
function recordGroupMemberMergeEntries (outcome, count = 1) {
    if (!(count > 0)) {
        return;
    }
    const isKnown = Object.values(GROUP_MEMBER_MERGE_OUTCOME).includes(outcome);
    groupMemberMergeEntriesCounter.add(count, { [LABEL.OUTCOME]: isKnown ? outcome : UNKNOWN });
}

/**
 * Emit fhir_group_member_remove_by_entity_total. An outcome outside
 * GROUP_MEMBER_REMOVE_BY_ENTITY_OUTCOME collapses to UNKNOWN so a typo cannot widen label
 * cardinality.
 * @param {string} outcome - one of GROUP_MEMBER_REMOVE_BY_ENTITY_OUTCOME
 * @param {number} [count]
 */
function recordGroupMemberRemoveByEntity (outcome, count = 1) {
    if (!(count > 0)) {
        return;
    }
    const isKnown = Object.values(GROUP_MEMBER_REMOVE_BY_ENTITY_OUTCOME).includes(outcome);
    groupMemberRemoveByEntityCounter.add(count, { [LABEL.OUTCOME]: isKnown ? outcome : UNKNOWN });
}

/**
 * Emit fhir_mongo_checkout_timeout_self_exit_total.
 * @param {string} pool
 */
function recordMongoCheckoutTimeoutSelfExit (pool) {
    mongoCheckoutTimeoutSelfExitCounter.add(1, { [LABEL.POOL]: pool || UNKNOWN });
}

/**
 * Emit fhir_mongo_pool_checkout_duration_seconds. The driver reports the wait in
 * milliseconds; the instrument is in seconds to match the other duration histograms here.
 * @param {string} pool
 * @param {number} durationMS
 */
function recordMongoPoolCheckoutDuration (pool, durationMS) {
    if (typeof durationMS !== 'number' || !Number.isFinite(durationMS)) {
        return;
    }
    mongoPoolCheckoutDurationHistogram.record(durationMS / 1000, {
        [LABEL.POOL]: pool || UNKNOWN
    });
}

/**
 * Emit fhir_mongo_pool_checkout_failed_total, collapsing any reason outside the driver's
 * known set to UNKNOWN so label cardinality stays bounded.
 * @param {string} pool
 * @param {string} reason
 */
function recordMongoPoolCheckoutFailed (pool, reason) {
    const isKnownReason = Object.values(POOL_CHECKOUT_FAILURE_REASON).includes(reason);
    mongoPoolCheckoutFailedCounter.add(1, {
        [LABEL.POOL]: pool || UNKNOWN,
        [LABEL.REASON]: isKnownReason ? reason : UNKNOWN
    });
}

/**
 * Emit fhir_mongo_pool_cleared_total.
 * @param {string} pool
 */
function recordMongoPoolCleared (pool) {
    mongoPoolClearedCounter.add(1, { [LABEL.POOL]: pool || UNKNOWN });
}

/**
 * Emit fhir_mongo_pool_connection_created_total.
 * @param {string} pool
 */
function recordMongoPoolConnectionCreated (pool) {
    mongoPoolConnectionCreatedCounter.add(1, { [LABEL.POOL]: pool || UNKNOWN });
}

/**
 * Apply a change to fhir_http_server_in_flight_requests.
 * @param {number} delta +1 when a request starts, -1 when its response closes
 */
function recordHttpServerInFlightRequestsChange (delta) {
    httpServerInFlightRequestsUpDownCounter.add(delta);
}

/**
 * Apply a change to fhir_mongo_pool_connections_in_use. The caller owns the occupancy
 * state and passes only real changes, so a zero or non-finite delta is dropped here.
 * @param {string} pool
 * @param {number} delta
 */
function recordMongoPoolConnectionsInUseChange (pool, delta) {
    if (!Number.isFinite(delta) || delta === 0) {
        return;
    }
    mongoPoolConnectionsInUseUpDownCounter.add(delta, { [LABEL.POOL]: pool || UNKNOWN });
}

/**
 * Apply a change to fhir_mongo_pool_wait_queue_size. Same contract as
 * recordMongoPoolConnectionsInUseChange.
 * @param {string} pool
 * @param {number} delta
 */
function recordMongoPoolWaitQueueSizeChange (pool, delta) {
    if (!Number.isFinite(delta) || delta === 0) {
        return;
    }
    mongoPoolWaitQueueSizeUpDownCounter.add(delta, { [LABEL.POOL]: pool || UNKNOWN });
}

/**
 * Emit fhir_delegated_access_decision_total. Decision, reason and operation are bounded: a value
 * outside its vocabulary collapses to UNKNOWN. An allow has no reason, so it is labelled `none`.
 * @param {string} decision one of DELEGATED_ACCESS_DECISION
 * @param {string|null} reason one of DELEGATED_ACCESS_REASON, null for an allow
 * @param {string|undefined} resourceType a FHIR R4 resource type; anything else is labelled unknown
 * @param {string} operation one of DELEGATED_ACCESS_OPERATION
 */
function recordDelegatedAccessDecisionCount (decision, reason, resourceType, operation) {
    const known = (vocabulary, value) => (Object.values(vocabulary).includes(value) ? value : UNKNOWN);
    delegatedAccessDecisionCounter.add(1, {
        [LABEL.DECISION]: known(DELEGATED_ACCESS_DECISION, decision),
        [LABEL.REASON]: reason ? known(DELEGATED_ACCESS_REASON, reason) : DELEGATED_ACCESS_NO_REASON,
        [LABEL.RESOURCE_TYPE]: getValidResourceTypesSet().has(resourceType) ? resourceType : UNKNOWN,
        [LABEL.OPERATION]: known(DELEGATED_ACCESS_OPERATION, operation)
    });
}

/**
 * Emit fhir_view_control_outcome_total. Every label is bounded: a value outside its vocabulary
 * collapses to UNKNOWN.
 * @param {string} outcome one of VIEW_CONTROL_OUTCOME
 * @param {string} subject one of VIEW_CONTROL_SUBJECT
 * @param {string} [reason] one of VIEW_CONTROL_FAIL_REASON, for fail_closed only
 */
function recordViewControlOutcome (outcome, subject, reason) {
    const known = (vocabulary, value) => (Object.values(vocabulary).includes(value) ? value : UNKNOWN);
    const labels = {
        [LABEL.OUTCOME]: known(VIEW_CONTROL_OUTCOME, outcome),
        [LABEL.SUBJECT]: known(VIEW_CONTROL_SUBJECT, subject)
    };
    if (outcome === VIEW_CONTROL_OUTCOME.FAIL_CLOSED) {
        labels[LABEL.REASON] = known(VIEW_CONTROL_FAIL_REASON, reason);
    }
    viewControlOutcomeCounter.add(1, labels);
}

/**
 * Emit fhir_view_control_write_blocked_total.
 * @param {string} operation one of VIEW_CONTROL_WRITE_OPERATION
 */
function recordViewControlWriteBlocked (operation) {
    viewControlWriteBlockedCounter.add(1, {
        [LABEL.OPERATION]: Object.values(VIEW_CONTROL_WRITE_OPERATION).includes(operation) ? operation : UNKNOWN
    });
}

/**
 * Emit fhir_everything_cache_invalidation_failed_total.
 * @param {string} reason one of CACHE_INVALIDATION_FAILURE
 */
function recordEverythingCacheInvalidationFailed (reason) {
    everythingCacheInvalidationFailedCounter.add(1, {
        [LABEL.REASON]: Object.values(CACHE_INVALIDATION_FAILURE).includes(reason) ? reason : UNKNOWN
    });
}

/**
 * Emit fhir_graphql_errors_total. root_field is the schema name of the root field (never the
 * client's alias), or unknown.
 * @param {{endpoint: string, operationType: string, code: string, rootField: string}} labels
 */
function recordGraphQlError ({ endpoint, operationType, code, rootField }) {
    graphqlErrorsCounter.add(1, {
        endpoint: endpoint || UNKNOWN,
        operation_type: operationType || UNKNOWN,
        code: code || UNKNOWN,
        root_field: rootField || UNKNOWN
    });
}

/**
 * Emit fhir_graphql_partial_responses_total.
 * @param {{endpoint: string, operationType: string}} labels
 */
function recordGraphQlPartialResponse ({ endpoint, operationType }) {
    graphqlPartialResponsesCounter.add(1, {
        endpoint: endpoint || UNKNOWN,
        operation_type: operationType || UNKNOWN
    });
}

/**
 * @param {{outcome: string, mode: string, resourceType: string, durationMs: number, bytes: number, reason?: string}} params
 */
function recordAttachmentScan ({ outcome, mode, resourceType, durationMs, bytes, reason }) {
    attachmentScanCounter.add(1, {
        [LABEL.OUTCOME]: outcome, mode, [LABEL.RESOURCE_TYPE]: resourceType,
        ...(reason ? { [LABEL.REASON]: reason } : {})
    });
    attachmentScanDurationHistogram.record(durationMs / 1000, { [LABEL.OUTCOME]: outcome });
    attachmentScanBytesHistogram.record(bytes, { mode });
}

/**
 * @param {string} code
 */
function recordAttachmentScanRejected (code) {
    attachmentScanRejectedCounter.add(1, { [LABEL.REASON]: code });
}

/**
 * @param {string} outcome
 */
function recordAttachmentScanShadowWouldReject (outcome) {
    attachmentScanShadowWouldRejectCounter.add(1, { [LABEL.OUTCOME]: outcome });
}

/**
 * @param {{mode: string, resourceType: string}} params
 */
function recordAttachmentScanBearingWrite ({ mode, resourceType }) {
    attachmentScanBearingWriteCounter.add(1, { mode, [LABEL.RESOURCE_TYPE]: resourceType });
}

/**
 * @param {{stage: string, durationMs: number}} params
 */
function recordAttachmentScanStage ({ stage, durationMs }) {
    attachmentScanStageDurationHistogram.record(durationMs / 1000, { stage });
}

/**
 * @param {number} status HTTP status of a document-scanner response
 */
function recordAttachmentScannerResponse (status) {
    attachmentScannerResponseCounter.add(1, { status: String(status) });
}

/**
 * @param {string} state the breaker's new state
 */
function recordAttachmentScanBreakerTransition (state) {
    attachmentScanBreakerTransitionCounter.add(1, { state });
}

/**
 * @param {{mode: string, scope: string}} params
 */
function setAttachmentScanMode ({ mode, scope }) {
    attachmentScanModeUpDownCounter.add(1, { mode, scope });
}

/**
 * Emit fhir_cluster_connections_dispatched_total and fhir_cluster_dispatch_worker_score for one
 * connection the cluster primary handed to a worker.
 * @param {number} workerScore load score of the chosen worker
 */
function recordClusterConnectionDispatched (workerScore) {
    clusterConnectionsDispatchedCounter.add(1);
    clusterDispatchWorkerScoreHistogram.record(workerScore);
}

/**
 * Registers the cluster primary's gauges (fhir_cluster_available_workers,
 * fhir_cluster_worker_score, fhir_cluster_primary_event_loop_delay_seconds), read at each export.
 * Call once, in the primary, when it dispatches connections itself.
 * @param {Object} params
 * @param {() => Array<{slot: number, score: number}>} params.readAvailableWorkerScores
 * @param {() => {p99Seconds: number, maxSeconds: number}} params.takeEventLoopDelaySample
 */
function observeClusterPrimary ({ readAvailableWorkerScores, takeEventLoopDelaySample }) {
    meter.addBatchObservableCallback((result) => {
        const scores = readAvailableWorkerScores();
        result.observe(clusterAvailableWorkersGauge, scores.length);
        for (const { slot, score } of scores) {
            result.observe(clusterWorkerScoreGauge, score, { [LABEL.WORKER_SLOT]: String(slot) });
        }
        const delay = takeEventLoopDelaySample();
        result.observe(clusterPrimaryEventLoopDelayGauge, delay.p99Seconds, { [LABEL.STATISTIC]: PRIMARY_EVENT_LOOP_DELAY_STATISTIC.P99 });
        result.observe(clusterPrimaryEventLoopDelayGauge, delay.maxSeconds, { [LABEL.STATISTIC]: PRIMARY_EVENT_LOOP_DELAY_STATISTIC.MAX });
    }, [clusterAvailableWorkersGauge, clusterWorkerScoreGauge, clusterPrimaryEventLoopDelayGauge]);
}

/**
 * Adds 1 to a counter labelled by reason, keeping the label bounded.
 * @param {import('@opentelemetry/api').Counter} counter
 * @param {Readonly<Record<string, string>>} vocabulary the reasons the counter accepts
 * @param {string} reason recorded as UNKNOWN when it is not in the vocabulary
 */
function addWithBoundedReason (counter, vocabulary, reason) {
    counter.add(1, {
        [LABEL.REASON]: Object.values(vocabulary).includes(reason) ? reason : UNKNOWN
    });
}

/**
 * Emit fhir_cluster_connections_dropped_total.
 * @param {string} reason one of CLUSTER_CONNECTION_DROP_REASON (cluster/clusterDispatchConstants.js)
 */
function recordClusterConnectionDropped (reason) {
    addWithBoundedReason(clusterConnectionsDroppedCounter, CLUSTER_CONNECTION_DROP_REASON, reason);
}

/**
 * Emit fhir_cluster_connections_retried_total.
 * @param {string} reason one of CLUSTER_HAND_OFF_RETRY_REASON (cluster/clusterDispatchConstants.js)
 */
function recordClusterConnectionRetried (reason) {
    addWithBoundedReason(clusterConnectionsRetriedCounter, CLUSTER_HAND_OFF_RETRY_REASON, reason);
}

/**
 * Emit fhir_cluster_connections_unconfirmed_total.
 * @param {number} count connections written to a worker that exited before reporting them
 */
function recordClusterConnectionsUnconfirmed (count) {
    clusterConnectionsUnconfirmedCounter.add(count);
}

module.exports = {
    // Instruments — exported so integration tests can spy on `.add` / `.record`.
    mergeOutcomeCounter,
    attachmentScanCounter,
    attachmentScanDurationHistogram,
    attachmentScanBytesHistogram,
    attachmentScanRejectedCounter,
    attachmentScanShadowWouldRejectCounter,
    attachmentScanModeUpDownCounter,
    attachmentScanBearingWriteCounter,
    attachmentScanStageDurationHistogram,
    attachmentScannerResponseCounter,
    attachmentScanBreakerTransitionCounter,
    recordAttachmentScanBearingWrite,
    recordAttachmentScanStage,
    recordAttachmentScannerResponse,
    recordAttachmentScanBreakerTransition,
    recordAttachmentScan,
    recordAttachmentScanRejected,
    recordAttachmentScanShadowWouldReject,
    setAttachmentScanMode,
    validationFailureCounter,
    bundleSizeHistogram,
    everythingEmptyCounter,
    everythingClientDisconnectCounter,
    kafkaRetryExhaustedCounter,
    historyKafkaProducedCounter,
    historyKafkaFailedCounter,
    historyKafkaProduceDurationHistogram,
    historyMongoFallbackCounter,
    historyMongoFallbackFailedCounter,
    importOperationsTriggeredCounter,
    importResourcesProcessedCounter,
    importResourcesFailedCounter,
    importRangeDurationHistogram,
    importS3ReadThroughputHistogram,
    importFileSizeHistogram,
    importRangesCounter,
    importTasksCounter,
    importTaskDurationHistogram,
    kafkaConsumerGroupJoinsCounter,
    groupMemberMergeEntriesCounter,
    groupMemberRemoveByEntityCounter,
    httpServerInFlightRequestsUpDownCounter,
    mongoPoolCheckoutDurationHistogram,
    mongoPoolCheckoutFailedCounter,
    mongoPoolClearedCounter,
    mongoPoolConnectionCreatedCounter,
    mongoPoolConnectionsInUseUpDownCounter,
    mongoPoolWaitQueueSizeUpDownCounter,
    viewControlOutcomeCounter,
    delegatedAccessDecisionCounter,
    viewControlWriteBlockedCounter,
    everythingCacheInvalidationFailedCounter,
    graphqlErrorsCounter,
    graphqlPartialResponsesCounter,
    clusterConnectionsDispatchedCounter,
    clusterConnectionsDroppedCounter,
    clusterConnectionsRetriedCounter,
    clusterConnectionsUnconfirmedCounter,
    clusterDispatchWorkerScoreHistogram,

    // Recording functions — production code calls these.
    recordMergeOutcomes,
    recordValidationFailure,
    recordInboundBundleSize,
    recordOutboundEverything,
    recordEverythingClientDisconnect,
    recordKafkaRetryExhausted,
    recordHistoryKafkaProduce,
    recordHistoryClickHouseRead,
    recordHistoryStubDownload,
    recordHistoryStubDownloadError,
    historyStubDownloadsCounter,
    historyStubDownloadDurationHistogram,
    recordHistoryMongoFallback,
    recordCompositionSectionSearchWarning,
    compositionSectionSearchWarningCounter,
    resourceOffloadCounter,
    resourceOffloadBytesHistogram,
    resourceOffloadBsonBytesHistogram,
    resourceHydrateDurationHistogram,
    resourceHydrateMissingCounter,
    resourceHydrateFailedCounter,
    resourceHydrateBudgetExceededCounter,
    resourceOffloadInlineShadowCounter,
    recordResourceOffload,
    recordResourceHydrateDuration,
    recordResourceHydrateProblem,
    recordHistoryMongoFallbackFailed,
    recordImportOperationTriggered,
    recordImportResourceOutcomes,
    recordImportRangeDuration,
    recordImportS3ReadThroughput,
    recordImportFileSize,
    recordImportRanges,
    recordImportTaskFinished,
    recordKafkaConsumerGroupJoin,
    recordGroupMemberMergeEntries,
    recordGroupMemberRemoveByEntity,
    recordMongoCheckoutTimeoutSelfExit,
    recordMongoPoolCheckoutDuration,
    recordMongoPoolCheckoutFailed,
    recordMongoPoolCleared,
    recordMongoPoolConnectionCreated,
    recordMongoPoolConnectionsInUseChange,
    recordMongoPoolWaitQueueSizeChange,
    recordViewControlOutcome,
    recordDelegatedAccessDecisionCount,
    recordViewControlWriteBlocked,
    recordEverythingCacheInvalidationFailed,
    recordGraphQlError,
    recordGraphQlPartialResponse,
    recordClusterConnectionDispatched,
    recordClusterConnectionDropped,
    recordClusterConnectionRetried,
    recordClusterConnectionsUnconfirmed,
    observeClusterPrimary,
    PRIMARY_EVENT_LOOP_DELAY_STATISTIC,
    clusterAvailableWorkersGauge,
    clusterWorkerScoreGauge,
    clusterPrimaryEventLoopDelayGauge,
    recordHttpServerInFlightRequestsChange,

    // Pure helpers — exported for direct unit testing.
    tallyMergeOutcomes,
    worstSeverity,

    // Label vocabularies.
    LABEL,
    OUTCOME,
    VALIDATION_STAGE,
    DIRECTION,
    OPERATION,
    SUBSYSTEM,
    PATH,
    POOL_CHECKOUT_FAILURE_REASON,
    VIEW_CONTROL_OUTCOME,
    VIEW_CONTROL_SUBJECT,
    VIEW_CONTROL_FAIL_REASON,
    VIEW_CONTROL_WRITE_OPERATION,
    CACHE_INVALIDATION_FAILURE,
    DELEGATED_ACCESS_DECISION,
    DELEGATED_ACCESS_OPERATION,
    DELEGATED_ACCESS_NO_REASON,
    IMPORT_RANGE_OUTCOME,
    IMPORT_TASK_STATUS,
    GROUP_MEMBER_MERGE_OUTCOME,
    GROUP_MEMBER_REMOVE_BY_ENTITY_OUTCOME,
    UNKNOWN
};
