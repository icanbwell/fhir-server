#!/usr/bin/env node
/**
 * Move history records of one resource type (default Composition) from the MongoDB history collection
 * to the history Kafka topic, then delete each record from MongoDB once Kafka has acked it.
 *
 * The time range [--start, --end) is split into windows (1 minute by default, see --window-minutes) on `resource.meta.lastUpdated` (the
 * indexed field of every `*_History` collection; `_recorded` has no index). The collections are sharded on
 * `{ 'resource._uuid': 'hashed' }`, so a window read goes to every shard, each using its own
 * lastUpdated index, and deletes carry the shard key so they reach only the shards that own the records. A pool of workers takes the
 * next window off a shared list until none are left, so windows are processed in parallel.
 *
 * Messages go through the live HistoryKafkaProducer, so topic, key, CloudEvent headers, body, chunk size,
 * compression, retries and timeouts are the same as the live history write. The `_recorded` sent is:
 * - the document's `_recorded`, when it has one
 * - otherwise, for a DELETE entry, the creation time in its MongoDB ObjectId `_id` (when the delete was
 *   written, 1-second precision) plus 5 ms. A delete history entry carries the same versionId as the
 *   last version; the offset keeps it off a whole-second `_recorded` of that version, so the two stay
 *   separate rows in the ClickHouse table (ReplacingMergeTree keyed on resource_type, _uuid, _recorded,
 *   version_id).
 * - otherwise `resource.meta.lastUpdated`
 *
 * A record is deleted from MongoDB only after its produce succeeded. A record that fails (bad document,
 * broker rejection, timeout with an unknown outcome) stays in MongoDB and is logged by its MongoDB `_id`
 * only. Re-running is safe: the key, `ce_id` and `_recorded` are derived from the document, so a
 * record sent twice collapses into one row in ClickHouse.
 * A Binary cloud-storage stub (`_ref`) is moved as it is, and its content stays in the history bucket.
 * `_blobMeta` entries (configurable per resource type) are moved as they are too. A `_ref` stub of any
 * other type is left in MongoDB.
 * The script refuses to run while the ClickHouse history table still has a TTL, because records older
 * than the TTL would be deleted from MongoDB and then dropped by ClickHouse.
 *
 * Usage:
 *   node src/admin/scripts/migrateHistoryToKafka.js --start 01-11-2026T00:00 --end 02-11-2026T00:00
 */

const { ObjectId } = require('mongodb');
const { BulkInsertUpdateEntry } = require('../../dataLayer/bulkInsertUpdateEntry');
const { RESOURCE_CLOUD_STORAGE_PATH_KEY } = require('../../constants');
const { TABLES } = require('../../constants/clickHouseConstants');
const { logInfo, logError, logWarn } = require('../../operations/common/logging');
const {
    historyCloudStoragePrefix, isCloudStorageStubType
} = require('../../operations/history/historyCloudStorageStubs');

const MINUTE_MS = 60 * 1000;
const WINDOW_MS = MINUTE_MS;
const DELETE_RECORDED_OFFSET_MS = 5;
const WINDOW_ARG_PATTERN = /^(\d{2})-(\d{2})-(\d{4})T(\d{2}):(\d{2})$/;

const USAGE = `
Usage: node src/admin/scripts/migrateHistoryToKafka.js --start <DD-MM-YYYYTHH:MM> --end <DD-MM-YYYYTHH:MM> [options]

Times are UTC; --start is inclusive and --end exclusive. Records are selected by
resource.meta.lastUpdated in windows of --window-minutes (default 1). MongoDB and Kafka connections come from the
standard FHIR server environment. The resource type must be listed in
RESOURCE_HISTORY_KAFKA_RESOURCES, and ENABLE_EVENTS_KAFKA_V2 must be on. Listing a type also switches its
history reads to ClickHouse, so check the range with --dry-run first. Any run is refused while the
ClickHouse history table still has a TTL (ENABLE_CLICKHOUSE must be on so it can be checked). Binary cloud-storage stubs (_ref) are moved
as they are (their S3 content stays in the history bucket); _ref stubs of other types stay in MongoDB.

Options:
  --start <time>          Start of the range, e.g. 01-11-2026T00:00 (required)
  --end <time>            End of the range, e.g. 02-11-2026T00:00 (required)
  --resource-type <type>  Resource type to migrate (default: Composition)
  --window-minutes <n>    Length of each window in minutes (default: 1)
  --workers <n>           Windows processed in parallel (default: 4)
  --read-batch-size <n>   Documents read from MongoDB per batch (default: 100)
  --kafka-batch-size <n>  Messages per Kafka produce call (default: RESOURCE_HISTORY_KAFKA_BATCH_SIZE, 50)
  --keep-mongo            Produce to Kafka but do not delete from MongoDB. Use it to backfill a type before it
                          is listed on the server, while the server still reads that type from MongoDB. A
                          re-run produces the same records again, which ClickHouse collapses
  --dry-run               Count the records per window without producing or deleting
  --help, -h              Show this help
`;

/**
 * Parses a DD-MM-YYYYTHH:MM argument as a UTC time.
 * @param {string} flag
 * @param {string|undefined} raw
 * @returns {Date}
 * @throws {Error} on a missing or invalid value
 */
function parseWindowTime (flag, raw) {
    const match = WINDOW_ARG_PATTERN.exec(raw || '');
    if (!match) {
        throw new Error(`${flag} requires a time in the form DD-MM-YYYYTHH:MM, got: ${raw}`);
    }
    const [, day, month, year, hour, minute] = match.map(Number);
    const value = new Date(Date.UTC(year, month - 1, day, hour, minute));
    // Date.UTC rolls over out-of-range parts (31-02 becomes 03-03), so check they round-trip.
    if (value.getUTCDate() !== day || value.getUTCMonth() !== month - 1 || value.getUTCFullYear() !== year ||
        value.getUTCHours() !== hour || value.getUTCMinutes() !== minute) {
        throw new Error(`${flag} is not a valid date/time: ${raw}`);
    }
    return value;
}

/**
 * @param {string} flag
 * @param {string|undefined} raw
 * @returns {number}
 * @throws {Error} unless raw is a positive integer
 */
function parsePositiveInt (flag, raw) {
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`${flag} requires a positive integer, got: ${raw}`);
    }
    return value;
}

/**
 * @param {string[]} argv
 * @returns {{start: Date, end: Date, resourceType: string, windowMinutes: number, workers: number,
 *     readBatchSize: number,
 *     dryRun: boolean, keepMongo: boolean, help: boolean}}
 * @throws {Error} on invalid arguments
 */
function parseArgs (argv) {
    const options = {
        start: undefined,
        end: undefined,
        resourceType: 'Composition',
        windowMinutes: 1,
        workers: 4,
        readBatchSize: 100,
        kafkaBatchSize: null,
        dryRun: false,
        keepMongo: false,
        help: false
    };
    for (let i = 0; i < argv.length; i++) {
        switch (argv[i]) {
            case '--start':
                options.start = parseWindowTime('--start', argv[++i]);
                break;
            case '--end':
                options.end = parseWindowTime('--end', argv[++i]);
                break;
            case '--resource-type':
                options.resourceType = argv[++i];
                break;
            case '--window-minutes':
                options.windowMinutes = parsePositiveInt('--window-minutes', argv[++i]);
                break;
            case '--workers':
                options.workers = parsePositiveInt('--workers', argv[++i]);
                break;
            case '--read-batch-size':
                options.readBatchSize = parsePositiveInt('--read-batch-size', argv[++i]);
                break;
            case '--kafka-batch-size':
                options.kafkaBatchSize = parsePositiveInt('--kafka-batch-size', argv[++i]);
                break;
            case '--dry-run':
                options.dryRun = true;
                break;
            case '--keep-mongo':
                options.keepMongo = true;
                break;
            case '--help':
            case '-h':
                options.help = true;
                return options;
            default:
                throw new Error(`Unknown argument: ${argv[i]}`);
        }
    }
    if (!options.start || !options.end) {
        throw new Error('--start and --end are required');
    }
    if (options.start >= options.end) {
        throw new Error('--start must be before --end');
    }
    if (!options.resourceType || !/^[A-Z][A-Za-z]+$/.test(options.resourceType)) {
        throw new Error(`--resource-type is not a resource type: ${options.resourceType}`);
    }
    return options;
}

/**
 * Splits [start, end) into consecutive windows of windowMs; the last one may be shorter.
 * @param {Date} start
 * @param {Date} end
 * @param {number} [windowMs]
 * @returns {{start: Date, end: Date}[]}
 */
function buildWindows (start, end, windowMs = WINDOW_MS) {
    const windows = [];
    for (let t = start.getTime(); t < end.getTime(); t += windowMs) {
        windows.push({ start: new Date(t), end: new Date(Math.min(t + windowMs, end.getTime())) });
    }
    return windows;
}

/**
 * The `_recorded` to send for a history document: its own `_recorded`; else, for a DELETE entry, the
 * creation time in its ObjectId `_id` plus 5 ms; else `resource.meta.lastUpdated`.
 * @param {Object} doc MongoDB history document
 * @returns {Date}
 * @throws {Error} when the needed value is missing or not a valid date
 */
function resolveRecorded (doc) {
    if (doc._recorded !== undefined && doc._recorded !== null) {
        const recorded = new Date(doc._recorded);
        if (Number.isNaN(recorded.getTime())) {
            throw new Error('_recorded is not a valid date');
        }
        return recorded;
    }
    if (String(doc.request?.method || '').toUpperCase() === 'DELETE') {
        if (!(doc._id instanceof ObjectId)) {
            throw new Error('no _recorded and _id of a DELETE entry is not an ObjectId');
        }
        return new Date(doc._id.getTimestamp().getTime() + DELETE_RECORDED_OFFSET_MS);
    }
    const lastUpdated = new Date(doc.resource?.meta?.lastUpdated);
    if (Number.isNaN(lastUpdated.getTime())) {
        throw new Error('no _recorded and resource.meta.lastUpdated is not a valid date');
    }
    return lastUpdated;
}

/**
 * Wraps a MongoDB history document in the entry HistoryKafkaProducer takes. The document is copied with
 * the resolved `_recorded`; the MongoDB document itself is not changed.
 * @param {Object} doc
 * @param {string} resourceType
 * @param {Object} [options]
 * @param {boolean} [options.acceptsCloudStorageStubs] whether a cloud-storage stub of this type is moved as
 *     it is; otherwise a stub is rejected
 * @returns {BulkInsertUpdateEntry}
 * @throws {Error} when the document cannot become a history message
 */
function toHistoryEntry (doc, resourceType, { acceptsCloudStorageStubs = false } = {}) {
    // A cloud-storage stub holds a pointer instead of the resource; only types whose ClickHouse reads
    // resolve the pointer may take it.
    if (doc[RESOURCE_CLOUD_STORAGE_PATH_KEY] && !acceptsCloudStorageStubs) {
        throw new Error('history entry is stored in cloud storage');
    }
    const resource = doc.resource;
    if (!resource?._uuid) {
        throw new Error('resource._uuid is missing');
    }
    if (resource.meta?.versionId === undefined || resource.meta?.versionId === null) {
        throw new Error('resource.meta.versionId is missing');
    }
    const document = { ...doc, _recorded: resolveRecorded(doc) };
    return new BulkInsertUpdateEntry({
        operationType: 'insert',
        isCreateOperation: false,
        isUpdateOperation: false,
        resourceType,
        id: resource.id ?? doc.id,
        uuid: resource._uuid,
        resource,
        operation: { insertOne: { document } },
        patches: null,
        skipped: false,
        sourceAssigningAuthority: resource._sourceAssigningAuthority
    });
}

/**
 * MongoDB filter for the delivered records. `*_History` collections are sharded on
 * `{ 'resource._uuid': 'hashed' }`, so the shard key lets mongos send the delete only to the shards that
 * own these records instead of every shard. `_id` alone picks the exact documents.
 * @param {unknown[]} ids MongoDB `_id`s of the delivered records
 * @param {Set<string>} uuids their `resource._uuid`s
 * @returns {Object}
 */
function deliveredFilter (ids, uuids) {
    return { 'resource._uuid': { $in: [...uuids] }, _id: { $in: ids } };
}

/**
 * Produces a batch of history documents, deletes from MongoDB the ones Kafka acked, and logs the batch
 * with the `resource._uuid` of its first and last record.
 * @param {Object} params
 * @param {Object[]} params.docs
 * @param {string} params.resourceType
 * @param {import('mongodb').Collection} params.collection
 * @param {import('../../dataLayer/historyKafkaProducer').HistoryKafkaProducer} params.historyKafkaProducer
 * @param {string} params.requestId
 * @param {number|null} [params.kafkaBatchSize] messages per produce call; null uses the producer's setting
 * @param {boolean} [params.acceptsCloudStorageStubs] whether cloud-storage stubs are moved as they are
 * @param {boolean} [params.keepMongo] produce only; leave the delivered records in MongoDB
 * @returns {Promise<{produced: number, deleted: number, failed: number}>}
 */
async function processDocsAsync ({
    docs, resourceType, collection, historyKafkaProducer, requestId, kafkaBatchSize = null,
    acceptsCloudStorageStubs = false, keepMongo = false
}) {
    const result = await produceAndDeleteAsync({
        docs, resourceType, collection, historyKafkaProducer, requestId, kafkaBatchSize, acceptsCloudStorageStubs,
        keepMongo
    });
    logInfo('Batch done', {
        resourceType,
        requestId,
        records: docs.length,
        firstUuid: docs[0]?.resource?._uuid,
        lastUuid: docs[docs.length - 1]?.resource?._uuid,
        ...result
    });
    return result;
}

/**
 * @param {Object} params same as processDocsAsync
 * @returns {Promise<{produced: number, deleted: number, failed: number}>}
 */
async function produceAndDeleteAsync ({
    docs, resourceType, collection, historyKafkaProducer, requestId, kafkaBatchSize, acceptsCloudStorageStubs,
    keepMongo = false
}) {
    // produceAsync treats a type it is not enabled for as "nothing to send" and reports no failures,
    // which here would delete records that never reached Kafka.
    if (!historyKafkaProducer.isEnabledFor(resourceType)) {
        throw new Error(`History Kafka produce is not enabled for ${resourceType}`);
    }
    let failed = 0;
    const entries = [];
    for (const doc of docs) {
        try {
            entries.push(toHistoryEntry(doc, resourceType, { acceptsCloudStorageStubs }));
        } catch (error) {
            failed++;
            logError('History record cannot be converted; left in MongoDB', {
                resourceType, mongoId: String(doc._id), error: error.message
            });
        }
    }
    if (entries.length === 0) {
        return { produced: 0, deleted: 0, failed };
    }

    const failedEntries = new Set(await historyKafkaProducer.produceAsync({
        resourceType, operations: entries, requestId, stopOnBrokerFailure: true, batchSize: kafkaBatchSize
    }));
    const deliveredIds = [];
    const deliveredUuids = new Set();
    for (const entry of entries) {
        const mongoId = entry.operation.insertOne.document._id;
        if (failedEntries.has(entry)) {
            failed++;
            logError('History record not delivered to Kafka; left in MongoDB', {
                resourceType, mongoId: String(mongoId), requestId
            });
        } else {
            deliveredIds.push(mongoId);
            deliveredUuids.add(entry.uuid);
        }
    }

    let deleted = 0;
    if (deliveredIds.length > 0 && !keepMongo) {
        const result = await collection.deleteMany(deliveredFilter(deliveredIds, deliveredUuids));
        deleted = result.deletedCount;
        if (deleted !== deliveredIds.length) {
            logWarn('Deleted fewer history records than were delivered', {
                resourceType, requestId, delivered: deliveredIds.length, deleted
            });
        }
    }
    return { produced: deliveredIds.length, deleted, failed };
}

/**
 * @param {{start: Date, end: Date}} window
 * @returns {Object} MongoDB filter for the window
 */
function windowFilter (window) {
    return { 'resource.meta.lastUpdated': { $gte: window.start, $lt: window.end } };
}

/**
 * Whether the ClickHouse history table still has a TTL, read from its definition in `system.tables`.
 * @param {{queryAsync: Function}} clickHouseClientManager
 * @returns {Promise<boolean>}
 * @throws {Error} when the table does not exist
 */
async function historyTableHasTtlAsync (clickHouseClientManager) {
    const [database, table] = TABLES.RESOURCE_HISTORY.split('.');
    const rows = await clickHouseClientManager.queryAsync({
        query: 'SELECT create_table_query FROM system.tables WHERE database = {database:String} AND name = {table:String}',
        query_params: { database, table }
    });
    if (rows.length === 0) {
        throw new Error(`ClickHouse table ${TABLES.RESOURCE_HISTORY} does not exist`);
    }
    const createTableQuery = rows[0].create_table_query;
    if (typeof createTableQuery !== 'string') {
        throw new Error(`ClickHouse returned no definition for ${TABLES.RESOURCE_HISTORY}`);
    }
    return /\bTTL\b/.test(createTableQuery);
}

/**
 * Whether the ClickHouse history table still has a TTL, for the refusal check. A dry run deletes nothing,
 * so it is not checked (false). Closes the ClickHouse client once the check is done.
 * @param {Object} params
 * @param {boolean} params.dryRun
 * @param {{queryAsync: Function, closeAsync: Function}|null} params.clickHouseClientManager null when
 *     ENABLE_CLICKHOUSE is off
 * @returns {Promise<boolean>}
 * @throws {Error} when the TTL cannot be checked; the message says why
 */
async function resolveHistoryTableHasTtlAsync ({ dryRun, clickHouseClientManager }) {
    if (dryRun) {
        return false;
    }
    if (!clickHouseClientManager) {
        throw new Error('ENABLE_CLICKHOUSE is off, so the ClickHouse history table TTL cannot be checked');
    }
    try {
        return await historyTableHasTtlAsync(clickHouseClientManager);
    } catch (error) {
        throw new Error(`cannot check the ClickHouse history table TTL: ${error.message}`);
    } finally {
        await clickHouseClientManager.closeAsync();
    }
}

/**
 * Why the script must not run for this type and range, or null when it may. A dry run changes nothing, so
 * it is never refused.
 * @param {Object} params
 * @param {string} params.resourceType
 * @param {boolean} params.dryRun
 * @param {{isEnabledFor: (resourceType: string) => boolean}} params.historyKafkaProducer
 * @param {boolean} params.historyTableHasTtl whether the ClickHouse history table still has a TTL
 * @returns {string|null}
 */
function findRefusalReason ({
    resourceType, dryRun, historyKafkaProducer, historyTableHasTtl
}) {
    if (dryRun) {
        return null;
    }
    if (!historyKafkaProducer.isEnabledFor(resourceType)) {
        return 'history Kafka produce is not enabled for this resource type; set ENABLE_EVENTS_KAFKA_V2 and add ' +
            'it to RESOURCE_HISTORY_KAFKA_RESOURCES (Group and GroupMember are never enabled)';
    }
    if (historyTableHasTtl) {
        return `${TABLES.RESOURCE_HISTORY} still has a TTL, so records older than it would be lost; remove it first ` +
            `(ALTER TABLE ${TABLES.RESOURCE_HISTORY} REMOVE TTL)`;
    }
    return null;
}

/**
 * Runs every pre-flight check, including the ClickHouse history table TTL, and returns why the script must
 * not run, or null when it may.
 * @param {Object} params
 * @param {string} params.resourceType
 * @param {boolean} params.dryRun
 * @param {{isEnabledFor: (resourceType: string) => boolean}} params.historyKafkaProducer
 * @param {{queryAsync: Function, closeAsync: Function}|null} params.clickHouseClientManager null when
 *     ENABLE_CLICKHOUSE is off
 * @returns {Promise<string|null>}
 */
async function checkRefusalAsync ({
    resourceType, dryRun, historyKafkaProducer, clickHouseClientManager
}) {
    let historyTableHasTtl;
    try {
        historyTableHasTtl = await resolveHistoryTableHasTtlAsync({ dryRun, clickHouseClientManager });
    } catch (error) {
        return error.message;
    }
    return findRefusalReason({
        resourceType, dryRun, historyKafkaProducer, historyTableHasTtl
    });
}

/**
 * Migrates (or, on a dry run, counts) the records of one window.
 * @param {Object} params
 * @param {{start: Date, end: Date}} params.window
 * @param {string} params.resourceType
 * @param {import('mongodb').Collection} params.collection
 * @param {import('../../dataLayer/historyKafkaProducer').HistoryKafkaProducer} params.historyKafkaProducer
 * @param {number} params.readBatchSize
 * @param {boolean} params.dryRun
 * @param {number|null} [params.kafkaBatchSize] messages per produce call; null uses the producer's setting
 * @param {boolean} [params.acceptsCloudStorageStubs] whether cloud-storage stubs are moved as they are
 * @param {boolean} [params.keepMongo] produce only; leave the delivered records in MongoDB
 * @param {{aborted: boolean}|null} [params.abortFlag] when it is set the window stops reading after the batch
 *     in flight, so a stop does not wait for a long window to drain; records not read stay in MongoDB
 * @returns {Promise<{read: number, produced: number, deleted: number, failed: number}>}
 */
async function migrateWindowAsync ({
    window, resourceType, collection, historyKafkaProducer, readBatchSize, dryRun, kafkaBatchSize = null,
    acceptsCloudStorageStubs = false, keepMongo = false, abortFlag = null
}) {
    const totals = { read: 0, produced: 0, deleted: 0, failed: 0 };
    if (dryRun) {
        totals.read = await collection.countDocuments(windowFilter(window));
        return totals;
    }
    const requestId = `history-migration-${window.start.toISOString()}`;
    const cursor = collection.find(windowFilter(window)).batchSize(readBatchSize);
    const flushAsync = async (docs) => {
        const result = await processDocsAsync({
            docs, resourceType, collection, historyKafkaProducer, requestId, kafkaBatchSize, acceptsCloudStorageStubs,
            keepMongo
        });
        totals.produced += result.produced;
        totals.deleted += result.deleted;
        totals.failed += result.failed;
    };
    try {
        let batch = [];
        for await (const doc of cursor) {
            if (abortFlag?.aborted) {
                logWarn('Stopping before the window is read to its end; the rest stays in MongoDB', {
                    windowStart: window.start.toISOString()
                });
                break;
            }
            totals.read++;
            batch.push(doc);
            if (batch.length >= readBatchSize) {
                await flushAsync(batch);
                batch = [];
            }
        }
        if (batch.length > 0) {
            await flushAsync(batch);
        }
    } finally {
        await cursor.close();
    }
    return totals;
}

/**
 * Runs `workers` loops that each take the next window from the list until it is empty or the run is
 * aborted. A window that throws stops the whole run, after the windows already in flight finish.
 * @param {Object} params
 * @param {{start: Date, end: Date}[]} params.windows
 * @param {number} params.workers
 * @param {(window: {start: Date, end: Date}) => Promise<void>} params.processWindowAsync
 * @param {{aborted: boolean}} params.abortFlag
 * @returns {Promise<void>}
 */
async function runWorkersAsync ({ windows, workers, processWindowAsync, abortFlag }) {
    let next = 0;
    const errors = [];
    const workerAsync = async () => {
        while (!abortFlag.aborted && next < windows.length) {
            const window = windows[next++];
            try {
                await processWindowAsync(window);
            } catch (error) {
                abortFlag.aborted = true;
                errors.push(error);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(workers, windows.length) }, workerAsync));
    if (errors.length > 0) {
        throw errors[0];
    }
}

/**
 * @returns {Promise<number>} exit code: 0 when every record moved, 1 otherwise
 */
async function main () {
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (error) {
        logError(error.message);
        logInfo(USAGE);
        return 1;
    }
    if (options.help) {
        logInfo(USAGE);
        return 0;
    }

    // Required here, not at the top, so the helpers can be unit-tested without loading the whole server.
    const { createContainer } = require('../../createContainer');
    const container = createContainer();
    const { mongoDatabaseManager, kafkaClientV2, historyKafkaProducer } = container;
    const { resourceType } = options;
    // `_ref` stubs exist only in Binary history; they are moved as they are
    const acceptsCloudStorageStubs = isCloudStorageStubType(resourceType);

    const refusal = await checkRefusalAsync({
        resourceType,
        dryRun: options.dryRun,
        historyKafkaProducer,
        clickHouseClientManager: container.clickHouseClientManager
    });
    if (refusal) {
        logError(`Refusing to migrate: ${refusal}`, { resourceType, start: options.start.toISOString() });
        return 1;
    }

    const windows = buildWindows(options.start, options.end, options.windowMinutes * MINUTE_MS);
    // the history-bucket prefix of a type equals its MongoDB history collection name
    const collectionName = historyCloudStoragePrefix(resourceType);
    logInfo('History migration: MongoDB -> Kafka', {
        collection: collectionName,
        topic: container.configManager.resourceHistoryKafkaTopic,
        start: options.start.toISOString(),
        end: options.end.toISOString(),
        windows: windows.length,
        windowMinutes: options.windowMinutes,
        workers: options.workers,
        readBatchSize: options.readBatchSize,
        kafkaBatchSize: options.kafkaBatchSize ?? container.configManager.resourceHistoryKafkaBatchSize,
        dryRun: options.dryRun,
        keepMongo: options.keepMongo
    });

    const abortFlag = { aborted: false };
    const onSignal = (signal) => {
        if (!abortFlag.aborted) {
            abortFlag.aborted = true;
            logWarn('Received signal; finishing the windows in flight, then exiting', { signal });
        }
    };
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);

    const startedAt = Date.now();
    const totals = { windows: 0, read: 0, produced: 0, deleted: 0, failed: 0 };
    try {
        const historyDb = await mongoDatabaseManager.getResourceHistoryDbAsync();
        const collection = historyDb.collection(collectionName);

        await runWorkersAsync({
            windows,
            workers: options.workers,
            abortFlag,
            processWindowAsync: async (window) => {
                const result = await migrateWindowAsync({
                    window,
                    resourceType,
                    collection,
                    historyKafkaProducer,
                    readBatchSize: options.readBatchSize,
                    dryRun: options.dryRun,
                    kafkaBatchSize: options.kafkaBatchSize,
                    acceptsCloudStorageStubs,
                    keepMongo: options.keepMongo,
                    abortFlag
                });
                totals.windows++;
                totals.read += result.read;
                totals.produced += result.produced;
                totals.deleted += result.deleted;
                totals.failed += result.failed;
                if (result.read > 0) {
                    logInfo('Window done', {
                        windowStart: window.start.toISOString(), ...result, windowsDone: totals.windows
                    });
                }
            }
        });

        logInfo('History migration finished', {
            ...totals,
            windowsTotal: windows.length,
            aborted: abortFlag.aborted,
            elapsedSeconds: Math.round((Date.now() - startedAt) / 1000)
        });
        return abortFlag.aborted || totals.failed > 0 ? 1 : 0;
    } catch (error) {
        logError('History migration stopped', { ...totals, error: error.message });
        return 1;
    } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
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
    parseWindowTime,
    parseArgs,
    buildWindows,
    resolveRecorded,
    historyTableHasTtlAsync,
    resolveHistoryTableHasTtlAsync,
    findRefusalReason,
    checkRefusalAsync,
    toHistoryEntry,
    processDocsAsync,
    migrateWindowAsync,
    runWorkersAsync
};
