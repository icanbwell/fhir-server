'use strict';

const { describe, test, expect, jest, beforeEach } = require('@jest/globals');

// Mock @opentelemetry/api before requiring the module under test
jest.mock('@opentelemetry/api', () => {
    const mockCounter = { add: jest.fn() };
    const mockUpDownCounter = { add: jest.fn() };
    const mockHistogram = { record: jest.fn() };
    const mockMeter = {
        createCounter: jest.fn(() => mockCounter),
        createUpDownCounter: jest.fn(() => mockUpDownCounter),
        createHistogram: jest.fn(() => mockHistogram),
        // one object per gauge, so a test can tell which gauge an observation went to
        createObservableGauge: jest.fn((name) => ({ name })),
        addBatchObservableCallback: jest.fn()
    };
    return {
        metrics: {
            getMeter: jest.fn(() => mockMeter)
        },
        __mockCounter: mockCounter,
        __mockMeter: mockMeter,
        __mockHistogram: mockHistogram
    };
});

const {
    tallyMergeOutcomes,
    worstSeverity,
    recordMergeOutcomes,
    recordValidationFailure,
    recordInboundBundleSize,
    recordOutboundEverything,
    recordKafkaRetryExhausted,
    recordHistoryMongoFallbackFailed,
    recordHistoryReplayDocuments,
    setHistoryReplayBacklog,
    historyReplayDocumentsCounter,
    historyMongoFallbackFailedCounter,
    recordHistoryStubDownload,
    recordHistoryStubDownloadError,
    historyStubDownloadsCounter,
    historyStubDownloadDurationHistogram,
    recordImportOperationTriggered,
    recordImportResourceOutcomes,
    recordImportRangeDuration,
    recordImportS3ReadThroughput,
    recordImportFileSize,
    recordImportRanges,
    recordImportTaskFinished,
    recordGroupMemberMergeEntries,
    recordKafkaConsumerGroupJoin,
    recordMongoPoolConnectionsInUseChange,
    recordMongoPoolWaitQueueSizeChange,
    mongoPoolConnectionsInUseUpDownCounter,
    mongoPoolWaitQueueSizeUpDownCounter,
    importRangesCounter,
    groupMemberMergeEntriesCounter,
    GROUP_MEMBER_MERGE_OUTCOME,
    importTasksCounter,
    importTaskDurationHistogram,
    kafkaConsumerGroupJoinsCounter,
    IMPORT_RANGE_OUTCOME,
    IMPORT_TASK_STATUS,
    mergeOutcomeCounter,
    validationFailureCounter,
    bundleSizeHistogram,
    everythingEmptyCounter,
    kafkaRetryExhaustedCounter,
    importOperationsTriggeredCounter,
    importResourcesProcessedCounter,
    importResourcesFailedCounter,
    importRangeDurationHistogram,
    importS3ReadThroughputHistogram,
    importFileSizeHistogram,
    LABEL,
    OUTCOME,
    VALIDATION_STAGE,
    DIRECTION,
    OPERATION,
    SUBSYSTEM,
    PATH,
    UNKNOWN,
    recordViewControlOutcome,
    viewControlOutcomeCounter,
    recordViewControlWriteBlocked,
    viewControlWriteBlockedCounter,
    VIEW_CONTROL_WRITE_OPERATION,
    VIEW_CONTROL_OUTCOME,
    VIEW_CONTROL_SUBJECT,
    VIEW_CONTROL_FAIL_REASON,
    recordEverythingCacheInvalidationFailed,
    everythingCacheInvalidationFailedCounter,
    CACHE_INVALIDATION_FAILURE,
    recordDelegatedAccessDecisionCount,
    delegatedAccessDecisionCounter,
    recordClusterConnectionDispatched,
    recordClusterConnectionDropped,
    recordClusterConnectionRetried,
    recordClusterConnectionsUnconfirmed,
    observeClusterPrimary,
    PRIMARY_EVENT_LOOP_DELAY_STATISTIC,
    clusterAvailableWorkersGauge,
    clusterWorkerScoreGauge,
    clusterPrimaryEventLoopDelayGauge,
    clusterConnectionsDispatchedCounter,
    clusterConnectionsDroppedCounter,
    clusterConnectionsRetriedCounter,
    clusterConnectionsUnconfirmedCounter,
    clusterDispatchWorkerScoreHistogram,
    recordHttpServerInFlightRequestsChange,
    httpServerInFlightRequestsUpDownCounter
} = require('../../../utils/metrics');
const {
    CLUSTER_CONNECTION_DROP_REASON,
    CLUSTER_HAND_OFF_RETRY_REASON
} = require('../../../utils/cluster/clusterDispatchConstants');

describe('metrics.js', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('worstSeverity', () => {
        test('returns null for null input', () => {
            expect(worstSeverity(null)).toBeNull();
        });

        test('returns null for undefined input', () => {
            expect(worstSeverity(undefined)).toBeNull();
        });

        test('returns null for operationOutcome with no issues', () => {
            expect(worstSeverity({})).toBeNull();
        });

        test('returns null for operationOutcome with empty issue array', () => {
            expect(worstSeverity({ issue: [] })).toBeNull();
        });

        test('returns error for single error issue', () => {
            const oo = { issue: [{ severity: 'error' }] };
            expect(worstSeverity(oo)).toBe('error');
        });

        test('returns error when error is worst among multiple issues', () => {
            const oo = { issue: [{ severity: 'information' }, { severity: 'error' }, { severity: 'warning' }] };
            expect(worstSeverity(oo)).toBe('error');
        });

        test('returns warning when no errors present', () => {
            const oo = { issue: [{ severity: 'information' }, { severity: 'warning' }] };
            expect(worstSeverity(oo)).toBe('warning');
        });

        test('returns information when only information present', () => {
            const oo = { issue: [{ severity: 'information' }] };
            expect(worstSeverity(oo)).toBe('information');
        });

        test('handles non-array issue (single object)', () => {
            // The code wraps single issue in array: [operationOutcome.issue]
            const oo = { issue: { severity: 'warning' } };
            expect(worstSeverity(oo)).toBe('warning');
        });

        test('handles issue with null element', () => {
            const oo = { issue: [null, { severity: 'error' }] };
            expect(worstSeverity(oo)).toBe('error');
        });

        test('handles issue with missing severity property', () => {
            const oo = { issue: [{ code: 'invalid' }] };
            expect(worstSeverity(oo)).toBeNull();
        });

        test('handles unknown severity string', () => {
            const oo = { issue: [{ severity: 'fatal' }] };
            // 'fatal' is not in SEVERITY_RANK, so rank is 0
            expect(worstSeverity(oo)).toBeNull();
        });
    });

    describe('tallyMergeOutcomes', () => {
        test('returns empty map for null entries', () => {
            const result = tallyMergeOutcomes(null);
            expect(result.size).toBe(0);
        });

        test('returns empty map for empty entries', () => {
            const result = tallyMergeOutcomes([]);
            expect(result.size).toBe(0);
        });

        test('returns empty map for undefined entries', () => {
            const result = tallyMergeOutcomes(undefined);
            expect(result.size).toBe(0);
        });

        test('skips null entries in array', () => {
            const result = tallyMergeOutcomes([null, null]);
            expect(result.size).toBe(0);
        });

        test('skips OperationOutcome entries', () => {
            const result = tallyMergeOutcomes([
                { resourceType: 'OperationOutcome', issue: [{ severity: 'error' }] }
            ]);
            expect(result.size).toBe(0);
        });

        test('tallies created entries', () => {
            const result = tallyMergeOutcomes([
                { created: true, resourceType: 'Patient' },
                { created: true, resourceType: 'Patient' }
            ]);
            expect(result.get('created|Patient')).toBe(2);
        });

        test('tallies updated entries', () => {
            const result = tallyMergeOutcomes([
                { updated: true, resourceType: 'Observation' }
            ]);
            expect(result.get('updated|Observation')).toBe(1);
        });

        test('tallies error entries (has issue)', () => {
            const result = tallyMergeOutcomes([
                { issue: { severity: 'error' }, resourceType: 'Condition' }
            ]);
            expect(result.get('error|Condition')).toBe(1);
        });

        test('uses UNKNOWN for missing resourceType', () => {
            const result = tallyMergeOutcomes([
                { created: true }
            ]);
            expect(result.get('created|unknown')).toBe(1);
        });

        test('skips entries with no created/updated/issue', () => {
            const result = tallyMergeOutcomes([
                { resourceType: 'Patient' }  // no created, updated, or issue
            ]);
            expect(result.size).toBe(0);
        });

        test('created takes priority over updated', () => {
            // If both created and updated are true, 'created' is checked first
            const result = tallyMergeOutcomes([
                { created: true, updated: true, resourceType: 'Patient' }
            ]);
            expect(result.get('created|Patient')).toBe(1);
            expect(result.has('updated|Patient')).toBe(false);
        });

        test('updated takes priority over issue', () => {
            const result = tallyMergeOutcomes([
                { updated: true, issue: { severity: 'error' }, resourceType: 'Patient' }
            ]);
            expect(result.get('updated|Patient')).toBe(1);
            expect(result.has('error|Patient')).toBe(false);
        });

        test('mixed entries produce correct tallies', () => {
            const result = tallyMergeOutcomes([
                { created: true, resourceType: 'Patient' },
                { created: true, resourceType: 'Patient' },
                { updated: true, resourceType: 'Patient' },
                { issue: { severity: 'error' }, resourceType: 'Observation' },
                null,
                { resourceType: 'OperationOutcome', issue: {} },
                { resourceType: 'Condition' }  // skipped - no outcome flag
            ]);
            expect(result.get('created|Patient')).toBe(2);
            expect(result.get('updated|Patient')).toBe(1);
            expect(result.get('error|Observation')).toBe(1);
            expect(result.size).toBe(3);
        });
    });

    describe('recordMergeOutcomes', () => {
        test('emits counter for each tally bucket', () => {
            recordMergeOutcomes([
                { created: true, resourceType: 'Patient' },
                { created: true, resourceType: 'Patient' },
                { updated: true, resourceType: 'Observation' }
            ]);
            expect(mergeOutcomeCounter.add).toHaveBeenCalledTimes(2);
            expect(mergeOutcomeCounter.add).toHaveBeenCalledWith(2, {
                [LABEL.OUTCOME]: OUTCOME.CREATED,
                [LABEL.RESOURCE_TYPE]: 'Patient'
            });
            expect(mergeOutcomeCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.OUTCOME]: OUTCOME.UPDATED,
                [LABEL.RESOURCE_TYPE]: 'Observation'
            });
        });

        test('does not emit when entries is empty', () => {
            recordMergeOutcomes([]);
            expect(mergeOutcomeCounter.add).not.toHaveBeenCalled();
        });

        test('does not emit when entries is null', () => {
            recordMergeOutcomes(null);
            expect(mergeOutcomeCounter.add).not.toHaveBeenCalled();
        });
    });

    describe('recordImportRanges', () => {
        test.each(Object.values(IMPORT_RANGE_OUTCOME))('emits outcome=%s with the given count', (outcome) => {
            recordImportRanges(outcome, 3);
            expect(importRangesCounter.add).toHaveBeenCalledWith(3, { [LABEL.OUTCOME]: outcome });
        });

        test('defaults the count to 1', () => {
            recordImportRanges(IMPORT_RANGE_OUTCOME.STARTED);
            expect(importRangesCounter.add).toHaveBeenCalledWith(1, { [LABEL.OUTCOME]: 'started' });
        });

        test('collapses an unknown outcome to UNKNOWN so cardinality stays bounded', () => {
            recordImportRanges('exploded');
            expect(importRangesCounter.add).toHaveBeenCalledWith(1, { [LABEL.OUTCOME]: UNKNOWN });
        });

        test.each([0, -1, NaN])('does not emit for a non-positive count (%p)', (count) => {
            recordImportRanges(IMPORT_RANGE_OUTCOME.PUBLISHED, count);
            expect(importRangesCounter.add).not.toHaveBeenCalled();
        });
    });

    describe('recordGroupMemberMergeEntries', () => {
        test.each(Object.values(GROUP_MEMBER_MERGE_OUTCOME))('emits outcome=%s with the given count', (outcome) => {
            recordGroupMemberMergeEntries(outcome, 3);
            expect(groupMemberMergeEntriesCounter.add).toHaveBeenCalledWith(3, { [LABEL.OUTCOME]: outcome });
        });

        test('defaults the count to 1', () => {
            recordGroupMemberMergeEntries(GROUP_MEMBER_MERGE_OUTCOME.NO_CHANGE);
            expect(groupMemberMergeEntriesCounter.add).toHaveBeenCalledWith(1, { [LABEL.OUTCOME]: 'no_change' });
        });

        test('collapses an unknown outcome to UNKNOWN so cardinality stays bounded', () => {
            recordGroupMemberMergeEntries('collapsed');
            expect(groupMemberMergeEntriesCounter.add).toHaveBeenCalledWith(1, { [LABEL.OUTCOME]: UNKNOWN });
        });

        test.each([0, -1, NaN])('does not emit for a non-positive count (%p)', (count) => {
            recordGroupMemberMergeEntries(GROUP_MEMBER_MERGE_OUTCOME.MERGED_AWAY, count);
            expect(groupMemberMergeEntriesCounter.add).not.toHaveBeenCalled();
        });
    });

    describe('recordImportTaskFinished', () => {
        test.each(Object.values(IMPORT_TASK_STATUS))('emits tasks_total and duration for status=%s', (status) => {
            recordImportTaskFinished(status, 125.5);
            expect(importTasksCounter.add).toHaveBeenCalledWith(1, { [LABEL.STATUS]: status });
            expect(importTaskDurationHistogram.record).toHaveBeenCalledWith(125.5, { [LABEL.STATUS]: status });
        });

        test.each([undefined, NaN, -1, Infinity])('counts the task but skips the histogram for duration %p', (duration) => {
            recordImportTaskFinished(IMPORT_TASK_STATUS.COMPLETED, duration);
            expect(importTasksCounter.add).toHaveBeenCalledTimes(1);
            expect(importTaskDurationHistogram.record).not.toHaveBeenCalled();
        });

        test('collapses an unknown status to UNKNOWN', () => {
            recordImportTaskFinished('cancelled', 1);
            expect(importTasksCounter.add).toHaveBeenCalledWith(1, { [LABEL.STATUS]: UNKNOWN });
        });
    });

    describe('recordKafkaConsumerGroupJoin', () => {
        test('emits one join for the group', () => {
            recordKafkaConsumerGroupJoin('fhir-bulk-import-consumer');
            expect(kafkaConsumerGroupJoinsCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.GROUP_ID]: 'fhir-bulk-import-consumer'
            });
        });

        test('uses UNKNOWN when the group id is missing', () => {
            recordKafkaConsumerGroupJoin(undefined);
            expect(kafkaConsumerGroupJoinsCounter.add).toHaveBeenCalledWith(1, { [LABEL.GROUP_ID]: UNKNOWN });
        });
    });

    describe.each([
        ['recordMongoPoolConnectionsInUseChange', recordMongoPoolConnectionsInUseChange, mongoPoolConnectionsInUseUpDownCounter],
        ['recordMongoPoolWaitQueueSizeChange', recordMongoPoolWaitQueueSizeChange, mongoPoolWaitQueueSizeUpDownCounter]
    ])('%s', (_name, recordChange, upDownCounter) => {
        test.each([1, -1, -3])('applies a delta of %d labelled by pool', (delta) => {
            recordChange('fhir', delta);
            expect(upDownCounter.add).toHaveBeenCalledWith(delta, { [LABEL.POOL]: 'fhir' });
        });

        test('uses UNKNOWN when the pool name is missing', () => {
            recordChange(undefined, 1);
            expect(upDownCounter.add).toHaveBeenCalledWith(1, { [LABEL.POOL]: UNKNOWN });
        });

        test.each([0, NaN, undefined, Infinity])('drops a non-change delta of %p', (delta) => {
            recordChange('fhir', delta);
            expect(upDownCounter.add).not.toHaveBeenCalled();
        });
    });

    describe('recordValidationFailure', () => {
        test('emits counter when worst severity is error', () => {
            const oo = { issue: [{ severity: 'error' }] };
            recordValidationFailure(oo, 'Patient', VALIDATION_STAGE.SCHEMA, PATH.SAVE);
            expect(validationFailureCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.RESOURCE_TYPE]: 'Patient',
                [LABEL.VALIDATION_STAGE]: VALIDATION_STAGE.SCHEMA,
                [LABEL.SEVERITY]: 'error',
                [LABEL.PATH]: PATH.SAVE
            });
        });

        test('does not emit when worst severity is warning', () => {
            const oo = { issue: [{ severity: 'warning' }] };
            recordValidationFailure(oo, 'Patient', VALIDATION_STAGE.SCHEMA, PATH.SAVE);
            expect(validationFailureCounter.add).not.toHaveBeenCalled();
        });

        test('does not emit for null operationOutcome', () => {
            recordValidationFailure(null, 'Patient', VALIDATION_STAGE.SCHEMA, PATH.SAVE);
            expect(validationFailureCounter.add).not.toHaveBeenCalled();
        });

        test('uses UNKNOWN for null resourceType', () => {
            const oo = { issue: [{ severity: 'error' }] };
            recordValidationFailure(oo, null, VALIDATION_STAGE.META, PATH.VALIDATE);
            expect(validationFailureCounter.add).toHaveBeenCalledWith(1, expect.objectContaining({
                [LABEL.RESOURCE_TYPE]: UNKNOWN
            }));
        });

        test('defaults path to SAVE when not provided', () => {
            const oo = { issue: [{ severity: 'error' }] };
            recordValidationFailure(oo, 'Observation', VALIDATION_STAGE.REFERENCE, undefined);
            expect(validationFailureCounter.add).toHaveBeenCalledWith(1, expect.objectContaining({
                [LABEL.PATH]: PATH.SAVE
            }));
        });
    });

    describe('recordDelegatedAccessDecisionCount resource_type label', () => {
        test.each([
            ['a known FHIR resource type is kept', 'Observation', 'Observation'],
            ['another known FHIR resource type is kept', 'Condition', 'Condition'],
            ['an invented string collapses to unknown', 'NotAResourceType-1234', UNKNOWN],
            ['a lowercase resource type collapses to unknown', 'observation', UNKNOWN],
            ['an inherited object property name collapses to unknown', 'constructor', UNKNOWN],
            ['undefined collapses to unknown', undefined, UNKNOWN],
            ['an empty string collapses to unknown', '', UNKNOWN]
        ])('%s', (_label, resourceType, expected) => {
            recordDelegatedAccessDecisionCount('refuse', 'no_consent', resourceType, 'read');

            expect(delegatedAccessDecisionCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.DECISION]: 'refuse',
                [LABEL.REASON]: 'no_consent',
                [LABEL.RESOURCE_TYPE]: expected,
                [LABEL.OPERATION]: 'read'
            });
        });
    });

    describe('recordInboundBundleSize', () => {
        test('records histogram with direction inbound', () => {
            recordInboundBundleSize(OPERATION.MERGE, 42);
            expect(bundleSizeHistogram.record).toHaveBeenCalledWith(42, {
                [LABEL.DIRECTION]: DIRECTION.INBOUND,
                [LABEL.OPERATION]: OPERATION.MERGE
            });
        });

        test('uses UNKNOWN for null operation', () => {
            recordInboundBundleSize(null, 10);
            expect(bundleSizeHistogram.record).toHaveBeenCalledWith(10, {
                [LABEL.DIRECTION]: DIRECTION.INBOUND,
                [LABEL.OPERATION]: UNKNOWN
            });
        });
    });

    describe('recordOutboundEverything', () => {
        test('records histogram with direction outbound', () => {
            recordOutboundEverything('Patient', 5);
            expect(bundleSizeHistogram.record).toHaveBeenCalledWith(5, {
                [LABEL.DIRECTION]: DIRECTION.OUTBOUND,
                [LABEL.OPERATION]: OPERATION.EVERYTHING,
                [LABEL.RESOURCE_TYPE]: 'Patient'
            });
        });

        test('emits empty counter when entryCount is 0', () => {
            recordOutboundEverything('Patient', 0);
            expect(everythingEmptyCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.RESOURCE_TYPE]: 'Patient'
            });
        });

        test('does not emit empty counter when entryCount > 0', () => {
            recordOutboundEverything('Patient', 1);
            expect(everythingEmptyCounter.add).not.toHaveBeenCalled();
        });

        test('uses UNKNOWN for null resourceType', () => {
            recordOutboundEverything(null, 0);
            expect(bundleSizeHistogram.record).toHaveBeenCalledWith(0, expect.objectContaining({
                [LABEL.RESOURCE_TYPE]: UNKNOWN
            }));
            expect(everythingEmptyCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.RESOURCE_TYPE]: UNKNOWN
            });
        });
    });

    describe('recordKafkaRetryExhausted', () => {
        test('emits counter with topic and error code', () => {
            recordKafkaRetryExhausted('my-topic', 'ECONNREFUSED');
            expect(kafkaRetryExhaustedCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.TOPIC]: 'my-topic',
                [LABEL.ERROR_CODE]: 'ECONNREFUSED',
                [LABEL.SUBSYSTEM]: SUBSYSTEM.KAFKA
            });
        });

        test('uses UNKNOWN for null topic', () => {
            recordKafkaRetryExhausted(null, 'ERR');
            expect(kafkaRetryExhaustedCounter.add).toHaveBeenCalledWith(1, expect.objectContaining({
                [LABEL.TOPIC]: UNKNOWN
            }));
        });

        test('uses UNKNOWN for null error code', () => {
            recordKafkaRetryExhausted('topic', null);
            expect(kafkaRetryExhaustedCounter.add).toHaveBeenCalledWith(1, expect.objectContaining({
                [LABEL.ERROR_CODE]: UNKNOWN
            }));
        });

        test('uses UNKNOWN for undefined error code', () => {
            recordKafkaRetryExhausted('topic', undefined);
            expect(kafkaRetryExhaustedCounter.add).toHaveBeenCalledWith(1, expect.objectContaining({
                [LABEL.ERROR_CODE]: UNKNOWN
            }));
        });

        test('converts numeric error code to string', () => {
            recordKafkaRetryExhausted('topic', 500);
            expect(kafkaRetryExhaustedCounter.add).toHaveBeenCalledWith(1, expect.objectContaining({
                [LABEL.ERROR_CODE]: '500'
            }));
        });

        test('converts 0 error code to string "0" (not UNKNOWN)', () => {
            // errorCode != null check: 0 != null is true, so it converts to "0"
            recordKafkaRetryExhausted('topic', 0);
            expect(kafkaRetryExhaustedCounter.add).toHaveBeenCalledWith(1, expect.objectContaining({
                [LABEL.ERROR_CODE]: '0'
            }));
        });
    });

    describe('recordImportOperationTriggered', () => {
        test('emits counter with no labels', () => {
            recordImportOperationTriggered();
            expect(importOperationsTriggeredCounter.add).toHaveBeenCalledWith(1);
        });

        test('emits once per call', () => {
            recordImportOperationTriggered();
            recordImportOperationTriggered();
            expect(importOperationsTriggeredCounter.add).toHaveBeenCalledTimes(2);
        });
    });

    describe('recordImportResourceOutcomes', () => {
        test('routes created/updated tallies to the processed counter, by outcome and resource_type', () => {
            recordImportResourceOutcomes([
                { created: true, resourceType: 'Patient' },
                { created: true, resourceType: 'Patient' },
                { updated: true, resourceType: 'Observation' }
            ]);
            expect(importResourcesProcessedCounter.add).toHaveBeenCalledTimes(2);
            expect(importResourcesProcessedCounter.add).toHaveBeenCalledWith(2, {
                [LABEL.OUTCOME]: OUTCOME.CREATED,
                [LABEL.RESOURCE_TYPE]: 'Patient'
            });
            expect(importResourcesProcessedCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.OUTCOME]: OUTCOME.UPDATED,
                [LABEL.RESOURCE_TYPE]: 'Observation'
            });
        });

        test('routes error tallies to the failed counter, by resource_type only', () => {
            recordImportResourceOutcomes([
                { issue: { severity: 'error' }, resourceType: 'Condition' },
                { issue: { severity: 'error' }, resourceType: 'Condition' }
            ]);
            expect(importResourcesFailedCounter.add).toHaveBeenCalledTimes(1);
            expect(importResourcesFailedCounter.add).toHaveBeenCalledWith(2, {
                [LABEL.RESOURCE_TYPE]: 'Condition'
            });
        });

        test('sanitizes an unbounded/invalid resourceType (e.g. a bad NDJSON line) to UNKNOWN before it becomes a label', () => {
            recordImportResourceOutcomes([
                { issue: { severity: 'error' }, resourceType: 'not a real resource type; totally free text' }
            ]);
            expect(importResourcesFailedCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.RESOURCE_TYPE]: UNKNOWN
            });
        });

        test('passes through a real FHIR resourceType unchanged', () => {
            recordImportResourceOutcomes([
                { created: true, resourceType: 'Patient' }
            ]);
            expect(importResourcesProcessedCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.OUTCOME]: OUTCOME.CREATED,
                [LABEL.RESOURCE_TYPE]: 'Patient'
            });
        });

        test('sanitizes to UNKNOWN on the processed (created/updated) path too, not just failed', () => {
            recordImportResourceOutcomes([
                { created: true, resourceType: 'TotallyBogusType' }
            ]);
            expect(importResourcesProcessedCounter.add).toHaveBeenCalledWith(1, {
                [LABEL.OUTCOME]: OUTCOME.CREATED,
                [LABEL.RESOURCE_TYPE]: UNKNOWN
            });
        });

        test('does not emit for entries with no outcome (e.g. skipped ifNoneExist matches)', () => {
            recordImportResourceOutcomes([
                { created: false, updated: false, issue: null, resourceType: 'Patient' }
            ]);
            expect(importResourcesProcessedCounter.add).not.toHaveBeenCalled();
            expect(importResourcesFailedCounter.add).not.toHaveBeenCalled();
        });

        test('does not emit for empty or null entries', () => {
            recordImportResourceOutcomes([]);
            recordImportResourceOutcomes(null);
            expect(importResourcesProcessedCounter.add).not.toHaveBeenCalled();
            expect(importResourcesFailedCounter.add).not.toHaveBeenCalled();
        });
    });

    describe('recordImportRangeDuration', () => {
        test('records the histogram with the given duration', () => {
            recordImportRangeDuration(12.5);
            expect(importRangeDurationHistogram.record).toHaveBeenCalledWith(12.5);
        });
    });

    describe('recordImportS3ReadThroughput', () => {
        test('records bytes-per-second when duration is positive', () => {
            recordImportS3ReadThroughput(1000, 2);
            expect(importS3ReadThroughputHistogram.record).toHaveBeenCalledWith(500);
        });

        test('does not record when duration is zero', () => {
            recordImportS3ReadThroughput(1000, 0);
            expect(importS3ReadThroughputHistogram.record).not.toHaveBeenCalled();
        });

        test('does not record when duration is negative', () => {
            recordImportS3ReadThroughput(1000, -1);
            expect(importS3ReadThroughputHistogram.record).not.toHaveBeenCalled();
        });
    });

    describe('recordImportFileSize', () => {
        test('records the histogram with the given file size', () => {
            recordImportFileSize(2048);
            expect(importFileSizeHistogram.record).toHaveBeenCalledWith(2048);
        });
    });

    describe('recordViewControlOutcome', () => {
        test.each([
            [VIEW_CONTROL_OUTCOME.HIDDEN, VIEW_CONTROL_SUBJECT.USER, undefined, { outcome: 'hidden', subject: 'user' }],
            [VIEW_CONTROL_OUTCOME.NO_CONSENT, VIEW_CONTROL_SUBJECT.OPT_IN, undefined, { outcome: 'no_consent', subject: 'opt_in' }],
            [VIEW_CONTROL_OUTCOME.NOT_ENROLLED, VIEW_CONTROL_SUBJECT.USER, undefined, { outcome: 'not_enrolled', subject: 'user' }],
            [VIEW_CONTROL_OUTCOME.NO_PERSON, VIEW_CONTROL_SUBJECT.USER, undefined, { outcome: 'no_person', subject: 'user' }],
            [VIEW_CONTROL_OUTCOME.FAIL_CLOSED, VIEW_CONTROL_SUBJECT.OPT_IN, VIEW_CONTROL_FAIL_REASON.FORBIDDEN,
                { outcome: 'fail_closed', subject: 'opt_in', reason: 'forbidden' }],
            ['made-up', 'someone', undefined, { outcome: UNKNOWN, subject: UNKNOWN }],
            [VIEW_CONTROL_OUTCOME.FAIL_CLOSED, VIEW_CONTROL_SUBJECT.USER, 'free text with an id',
                { outcome: 'fail_closed', subject: 'user', reason: UNKNOWN }],
            [VIEW_CONTROL_OUTCOME.HIDDEN, VIEW_CONTROL_SUBJECT.USER, VIEW_CONTROL_FAIL_REASON.ERROR,
                { outcome: 'hidden', subject: 'user' }]
        ])('outcome %s, subject %s, reason %s emits %j', (outcome, subject, reason, labels) => {
            recordViewControlOutcome(outcome, subject, reason);

            expect(viewControlOutcomeCounter.add).toHaveBeenCalledTimes(1);
            expect(viewControlOutcomeCounter.add).toHaveBeenCalledWith(1, labels);
        });
    });

    describe('recordViewControlWriteBlocked', () => {
        test.each([
            [VIEW_CONTROL_WRITE_OPERATION.PATCH, 'patch'],
            [VIEW_CONTROL_WRITE_OPERATION.UPDATE, 'update'],
            ['an operation with a resource id', UNKNOWN]
        ])('operation %s emits %s', (operation, expected) => {
            recordViewControlWriteBlocked(operation);

            expect(viewControlWriteBlockedCounter.add).toHaveBeenCalledTimes(1);
            expect(viewControlWriteBlockedCounter.add).toHaveBeenCalledWith(1, { operation: expected });
        });
    });

    describe('recordEverythingCacheInvalidationFailed', () => {
        test.each([
            [CACHE_INVALIDATION_FAILURE.INCREMENT, 'increment'],
            [CACHE_INVALIDATION_FAILURE.LINKED_PATIENT_LOOKUP, 'linked_patient_lookup'],
            ['a reason with a patient id', UNKNOWN]
        ])('reason %s emits %s', (reason, expected) => {
            recordEverythingCacheInvalidationFailed(reason);

            expect(everythingCacheInvalidationFailedCounter.add).toHaveBeenCalledWith(1, { reason: expected });
        });
    });

    describe('recordClusterConnectionDispatched', () => {
        test('counts the connection and records the chosen worker score', () => {
            recordClusterConnectionDispatched(2.5);

            expect(clusterConnectionsDispatchedCounter.add).toHaveBeenCalledWith(1);
            expect(clusterDispatchWorkerScoreHistogram.record).toHaveBeenCalledWith(2.5);
        });
    });

    describe('recordHttpServerInFlightRequestsChange', () => {
        test.each([[1], [-1]])('applies %d with no labels of its own', (delta) => {
            recordHttpServerInFlightRequestsChange(delta);

            expect(httpServerInFlightRequestsUpDownCounter.add).toHaveBeenCalledWith(delta);
        });
    });

    describe.each([
        [
            'recordClusterConnectionDropped',
            () => recordClusterConnectionDropped,
            () => clusterConnectionsDroppedCounter,
            CLUSTER_CONNECTION_DROP_REASON,
            'an unexpected reason'
        ],
        [
            'recordClusterConnectionRetried',
            () => recordClusterConnectionRetried,
            () => clusterConnectionsRetriedCounter,
            CLUSTER_HAND_OFF_RETRY_REASON,
            CLUSTER_CONNECTION_DROP_REASON.NO_WORKER
        ]
    ])('%s', (_name, getRecord, getCounter, vocabulary, outsideReason) => {
        test.each([
            ...Object.values(vocabulary).map((reason) => [reason, reason]),
            [outsideReason, UNKNOWN]
        ])('reason %s emits %s', (reason, expected) => {
            getRecord()(reason);

            expect(getCounter().add).toHaveBeenCalledWith(1, { reason: expected });
        });
    });

    describe('recordClusterConnectionsUnconfirmed', () => {
        test('adds the count with no labels', () => {
            recordClusterConnectionsUnconfirmed(2);

            expect(clusterConnectionsUnconfirmedCounter.add).toHaveBeenCalledWith(2);
        });
    });

    describe('observeClusterPrimary', () => {
        test('observes the available workers, each worker score by slot, and the primary loop delay', () => {
            const { __mockMeter } = require('@opentelemetry/api');
            observeClusterPrimary({
                readAvailableWorkerScores: () => [
                    { slot: 0, score: 2 },
                    { slot: 1, score: 0 }
                ],
                takeEventLoopDelaySample: () => ({ p99Seconds: 0.004, maxSeconds: 0.02 })
            });
            const [callback, observables] = __mockMeter.addBatchObservableCallback.mock.calls.at(-1);
            const result = { observe: jest.fn() };

            callback(result);

            expect(observables).toEqual([
                clusterAvailableWorkersGauge,
                clusterWorkerScoreGauge,
                clusterPrimaryEventLoopDelayGauge
            ]);
            expect(result.observe.mock.calls).toEqual([
                [clusterAvailableWorkersGauge, 2],
                [clusterWorkerScoreGauge, 2, { worker_slot: '0' }],
                [clusterWorkerScoreGauge, 0, { worker_slot: '1' }],
                [
                    clusterPrimaryEventLoopDelayGauge,
                    0.004,
                    { statistic: PRIMARY_EVENT_LOOP_DELAY_STATISTIC.P99 }
                ],
                [
                    clusterPrimaryEventLoopDelayGauge,
                    0.02,
                    { statistic: PRIMARY_EVENT_LOOP_DELAY_STATISTIC.MAX }
                ]
            ]);
        });
    });

    describe('label constants are frozen', () => {
        test('LABEL is frozen', () => {
            expect(Object.isFrozen(LABEL)).toBe(true);
        });

        test('OUTCOME is frozen', () => {
            expect(Object.isFrozen(OUTCOME)).toBe(true);
        });

        test('VALIDATION_STAGE is frozen', () => {
            expect(Object.isFrozen(VALIDATION_STAGE)).toBe(true);
        });

        test('DIRECTION is frozen', () => {
            expect(Object.isFrozen(DIRECTION)).toBe(true);
        });

        test('GROUP_MEMBER_MERGE_OUTCOME is frozen', () => {
            expect(Object.isFrozen(GROUP_MEMBER_MERGE_OUTCOME)).toBe(true);
        });
    });

    describe('recordHistoryMongoFallbackFailed', () => {
        beforeEach(() => jest.clearAllMocks());

        test.each([
            ['Observation', 3, 'mongo_write_failed', 'Observation', 'mongo_write_failed'],
            [undefined, 1, undefined, 'unknown', 'unknown']
        ])('adds %s/%s/%s with resource_type and reason labels', (type, count, reason, expType, expReason) => {
            recordHistoryMongoFallbackFailed(type, count, reason);
            expect(historyMongoFallbackFailedCounter.add).toHaveBeenCalledWith(count, {
                [LABEL.RESOURCE_TYPE]: expType,
                [LABEL.REASON]: expReason
            });
        });
    });

    describe('history replay metrics', () => {
        // registered when metrics.js loads, so read it before beforeEach clears the mock calls
        const [replayCallback, replayGauges] = require('@opentelemetry/api').__mockMeter.addBatchObservableCallback.mock.calls
            .find(([, observables]) => observables.some((g) => g.name === 'fhir_history_replay_backlog_documents'));

        beforeEach(() => jest.clearAllMocks());

        test.each([
            ['Observation', 4, 'replayed', 'Observation'],
            [undefined, 1, 'failed', 'unknown']
        ])('recordHistoryReplayDocuments(%s, %s, %s) labels the count by resource type and outcome', (type, count, outcome, expType) => {
            recordHistoryReplayDocuments(type, count, outcome);
            expect(historyReplayDocumentsCounter.add).toHaveBeenCalledWith(count, {
                [LABEL.RESOURCE_TYPE]: expType,
                [LABEL.OUTCOME]: outcome
            });
        });

        test('the gauges report the last backlog set for each resource type', () => {
            setHistoryReplayBacklog('Observation', 12, 3600);
            setHistoryReplayBacklog('Observation', 5, 120);
            const observe = jest.fn();

            replayCallback({ observe });

            const [backlogGauge, ageGauge] = replayGauges;
            expect(observe).toHaveBeenCalledWith(backlogGauge, 5, { [LABEL.RESOURCE_TYPE]: 'Observation' });
            expect(observe).toHaveBeenCalledWith(ageGauge, 120, { [LABEL.RESOURCE_TYPE]: 'Observation' });
            expect(observe).not.toHaveBeenCalledWith(backlogGauge, 12, expect.anything());
        });
    });

    describe('recordHistoryStubDownload', () => {
        test.each([
            ['Binary', 3, 2, 'Binary'],
            [undefined, 1, 1, 'unknown']
        ])('counts found and missing stubs of %s and records the duration', (type, requested, found, expType) => {
            recordHistoryStubDownload(type, requested, found, 0.25);

            expect(historyStubDownloadsCounter.add).toHaveBeenCalledWith(found, {
                [LABEL.RESOURCE_TYPE]: expType,
                [LABEL.OUTCOME]: 'found'
            });
            expect(historyStubDownloadsCounter.add).toHaveBeenCalledWith(requested - found, {
                [LABEL.RESOURCE_TYPE]: expType,
                [LABEL.OUTCOME]: 'missing'
            });
            expect(historyStubDownloadDurationHistogram.record).toHaveBeenCalledWith(0.25, {
                [LABEL.RESOURCE_TYPE]: expType
            });
        });
    });

    describe('recordHistoryStubDownloadError', () => {
        test.each([
            ['Binary', 3, 'Binary'],
            [undefined, 1, 'unknown']
        ])('counts the stubs of a failed download of %s as error and records the duration', (type, requested, expType) => {
            recordHistoryStubDownloadError(type, requested, 0.5);

            expect(historyStubDownloadsCounter.add).toHaveBeenCalledWith(requested, {
                [LABEL.RESOURCE_TYPE]: expType,
                [LABEL.OUTCOME]: 'error'
            });
            expect(historyStubDownloadDurationHistogram.record).toHaveBeenCalledWith(0.5, {
                [LABEL.RESOURCE_TYPE]: expType
            });
        });
    });
});
