const { ObjectId } = require('mongodb');
const metrics = require('../utils/metrics');
const { logInfo, logWarn, logError } = require('../operations/common/logging');
const {
    historyCloudStoragePrefix, isCloudStorageStubType
} = require('../operations/history/historyCloudStorageStubs');
const { processDocsAsync } = require('../admin/scripts/migrateHistoryToKafka');

const DAY_MS = 24 * 60 * 60 * 1000;
/** Explicit server-side time limit for each MongoDB read of the job. */
const MONGO_READ_TIMEOUT_MS = 60 * 1000;

/**
 * Replays the history documents a failed Kafka produce left in MongoDB (see
 * HistoryKafkaProducer.produceWithMongoFallbackAsync) to Kafka, and deletes each one only after the broker
 * acknowledged it. Meant to be run by a scheduler, one process per run; it does nothing unless
 * RESOURCE_HISTORY_REPLAY_CONFIG has enabled=true. See docs/specs/history-fallback-replay.md.
 *
 *   node --require=./src/otel_instrumentation.js src/cronJob/replayHistoryFallback.js
 *
 * src/cronJob/cronJob.js also runs it after the export runner when enabled=true.
 *
 * The --require flag starts the OpenTelemetry SDK; without it the replay metrics are not exported.
 */

/**
 * `_id` range of the documents this run may replay: created from `lookbackDays` before the run start up to
 * (not including) the run start, by the creation time in the ObjectId.
 * @param {Date} runStart
 * @param {number} lookbackDays
 * @returns {{_id: {$gte: ObjectId, $lt: ObjectId}}}
 */
function buildReplayFilter (runStart, lookbackDays) {
    const toSeconds = (date) => Math.floor(date.getTime() / 1000);
    return {
        _id: {
            $gte: ObjectId.createFromTime(toSeconds(new Date(runStart.getTime() - lookbackDays * DAY_MS))),
            $lt: ObjectId.createFromTime(toSeconds(runStart))
        }
    };
}

/**
 * @param {import('mongodb').Collection} collection
 * @param {Object} filter
 * @param {Date} runStart
 * @returns {Promise<{backlog: number, oldestPendingAgeSeconds: number}>}
 */
async function measureBacklogAsync (collection, filter, runStart) {
    const backlog = await collection.countDocuments(filter, { maxTimeMS: MONGO_READ_TIMEOUT_MS });
    if (backlog === 0) {
        return { backlog, oldestPendingAgeSeconds: 0 };
    }
    const [oldest] = await collection.find(filter).sort({ _id: 1 }).limit(1).maxTimeMS(MONGO_READ_TIMEOUT_MS).toArray();
    const ageMs = oldest ? runStart.getTime() - oldest._id.getTimestamp().getTime() : 0;
    return { backlog, oldestPendingAgeSeconds: Math.max(0, Math.round(ageMs / 1000)) };
}

/**
 * Best-effort measurement: a slow or failing count must not stop the replay it reports on.
 * @param {import('mongodb').Collection} collection
 * @param {Object} filter
 * @param {Date} runStart
 * @param {string} resourceType
 * @returns {Promise<{backlog: number, oldestPendingAgeSeconds: number}|null>} null when the measurement failed
 */
async function tryMeasureBacklogAsync (collection, filter, runStart, resourceType) {
    try {
        return await measureBacklogAsync(collection, filter, runStart);
    } catch (error) {
        logWarn('History replay: could not measure the backlog; continuing without it', {
            resourceType, error: error.message
        });
        return null;
    }
}

/**
 * Replays the fallback documents of one resource type, a batch at a time, until none are left in the window,
 * a limit is reached, or a batch is entirely refused by Kafka.
 * @param {Object} params
 * @param {string} params.resourceType
 * @param {import('mongodb').Collection} params.collection the type's MongoDB history collection
 * @param {import('../dataLayer/historyKafkaProducer').HistoryKafkaProducer} params.historyKafkaProducer
 * @param {{batchSize: number, lookbackDays: number}} params.config
 * @param {Date} params.runStart
 * @param {Date} params.deadline no batch starts at or after this time
 * @param {number} params.remainingDocs documents this run may still process
 * @param {() => Date} [params.now]
 * @returns {Promise<{replayed: number, failed: number, backlogBefore: (number|null), oldestPendingAgeSeconds: (number|null)}>}
 * @throws {Error} when MongoDB fails
 */
async function replayTypeAsync ({
    resourceType, collection, historyKafkaProducer, config, runStart, deadline, remainingDocs,
    now = () => new Date()
}) {
    const filter = buildReplayFilter(runStart, config.lookbackDays);
    const before = await tryMeasureBacklogAsync(collection, filter, runStart, resourceType);
    if (before) {
        metrics.setHistoryReplayBacklog(resourceType, before.backlog, before.oldestPendingAgeSeconds);
    }
    const acceptsCloudStorageStubs = isCloudStorageStubType(resourceType);
    const requestId = `history-replay-${runStart.toISOString()}`;

    let replayed = 0;
    let failed = 0;
    let lastId = null;
    let budget = remainingDocs;
    while (budget > 0 && now() < deadline) {
        const batchFilter = lastId
            ? { _id: { $gt: lastId, $lt: filter._id.$lt } }
            : filter;
        const docs = await collection.find(batchFilter).sort({ _id: 1 })
            .limit(Math.min(config.batchSize, budget)).maxTimeMS(MONGO_READ_TIMEOUT_MS).toArray();
        if (docs.length === 0) {
            break;
        }
        lastId = docs[docs.length - 1]._id;
        budget -= docs.length;
        const result = await processDocsAsync({
            docs, resourceType, collection, historyKafkaProducer, requestId, acceptsCloudStorageStubs
        });
        replayed += result.produced;
        failed += result.failed;
        if (result.produced > 0) {
            metrics.recordHistoryReplayDocuments(resourceType, result.produced, 'replayed');
        }
        if (result.failed > 0) {
            metrics.recordHistoryReplayDocuments(resourceType, result.failed, 'failed');
        }
        if (result.produced === 0 && result.failed > 0) {
            logWarn('History replay: Kafka accepted none of a batch; stopping this type until the next run', {
                resourceType, failed: result.failed
            });
            break;
        }
    }

    const after = await tryMeasureBacklogAsync(collection, filter, runStart, resourceType);
    if (after) {
        metrics.setHistoryReplayBacklog(resourceType, after.backlog, after.oldestPendingAgeSeconds);
    }
    return {
        replayed,
        failed,
        backlogBefore: before ? before.backlog : null,
        oldestPendingAgeSeconds: before ? before.oldestPendingAgeSeconds : null
    };
}

/**
 * One replay run over the given types. Runs are idempotent (a document is deleted only after Kafka
 * acknowledged it, and a repeat collapses in ClickHouse), so the scheduler should simply not overlap them.
 * @param {Object} params
 * @param {Object} params.config parsed RESOURCE_HISTORY_REPLAY_CONFIG
 * @param {string[]} params.resourceTypes types listed in RESOURCE_HISTORY_KAFKA_RESOURCES
 * @param {(resourceType: string) => Promise<import('mongodb').Collection>} params.getCollectionAsync
 * @param {import('../dataLayer/historyKafkaProducer').HistoryKafkaProducer} params.historyKafkaProducer
 * @param {() => Date} [params.now]
 * @param {(ms: number) => Promise<void>} [params.sleepAsync]
 * @returns {Promise<number>} exit code: 0 when nothing failed, 1 otherwise
 */
async function runReplayAsync ({
    config, resourceTypes, getCollectionAsync, historyKafkaProducer, now = () => new Date(),
    sleepAsync = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
    if (!config.enabled) {
        logInfo('History replay is not enabled (RESOURCE_HISTORY_REPLAY_CONFIG enabled=true); nothing to do');
        return 0;
    }
    const runStart = now();
    const deadline = new Date(runStart.getTime() + config.maxRunSeconds * 1000);
    const totals = { replayed: 0, failed: 0 };
    let code = 0;
    try {
        for (const resourceType of resourceTypes) {
            // past a run limit a type is still measured (no batch runs), so its backlog gauges stay current
            const remainingDocs = Math.max(0, config.maxDocsPerRun - totals.replayed - totals.failed);
            if (remainingDocs === 0 || now() >= deadline) {
                logInfo('History replay: run limit reached; this type is only measured', { resourceType });
            }
            if (!historyKafkaProducer.isEnabledFor(resourceType)) {
                logWarn('History replay: Kafka produce is not enabled for this type; skipped', { resourceType });
                continue;
            }
            const collection = await getCollectionAsync(resourceType);
            const result = await replayTypeAsync({
                resourceType, collection, historyKafkaProducer, config, runStart, deadline, remainingDocs, now
            });
            totals.replayed += result.replayed;
            totals.failed += result.failed;
            logInfo('History replay: type done', {
                resourceType,
                replayed: result.replayed,
                failed: result.failed,
                backlogBefore: result.backlogBefore,
                oldestPendingAgeSeconds: result.oldestPendingAgeSeconds
            });
        }
        if (totals.failed > 0) {
            code = 1;
        }
    } catch (error) {
        logError('History replay stopped', { ...totals, error: error.message });
        code = 1;
    }
    logInfo('History replay finished', { ...totals, exitCode: code });
    if (config.flushWaitSeconds > 0) {
        await sleepAsync(config.flushWaitSeconds * 1000);
    }
    return code;
}

/**
 * @param {Object} [params]
 * @param {Object} [params.container] an existing IoC container; one is created when omitted
 * @returns {Promise<number>} exit code
 */
async function main ({ container } = {}) {
    // Required here, not at the top, so the helpers can be unit-tested without loading the whole server.
    const { createContainer } = require('../createContainer');
    container = container || createContainer();
    const { mongoDatabaseManager, kafkaClientV2, historyKafkaProducer, configManager } = container;
    try {
        const config = configManager.resourceHistoryReplayConfig;
        const historyDb = await mongoDatabaseManager.getResourceHistoryDbAsync();
        return await runReplayAsync({
            config,
            resourceTypes: configManager.resourceHistoryKafkaResources,
            // the history-bucket prefix of a type equals its MongoDB history collection name
            getCollectionAsync: async (resourceType) => historyDb.collection(historyCloudStoragePrefix(resourceType)),
            historyKafkaProducer
        });
    } finally {
        await mongoDatabaseManager.disconnectAsync();
        await kafkaClientV2.disconnect();
    }
}

if (require.main === module) {
    main()
        .then((code) => process.exit(code))
        .catch((error) => {
            logError('Fatal error', { error: error.message, stack: error.stack });
            process.exit(1);
        });
}

module.exports = {
    main,
    buildReplayFilter,
    replayTypeAsync,
    runReplayAsync
};
