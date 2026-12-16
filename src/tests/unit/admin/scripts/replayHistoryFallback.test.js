'use strict';

const { describe, test, beforeEach, afterEach, expect, jest } = require('@jest/globals');

jest.mock('../../../../operations/common/logging', () => ({
    ...jest.requireActual('../../../../operations/common/logging'),
    logInfo: jest.fn(),
    logWarn: jest.fn(),
    logError: jest.fn()
}));
const {
    buildReplayFilter,
    replayTypeAsync,
    runReplayAsync
} = require('../../../../admin/scripts/replayHistoryFallback');
const { HistoryKafkaProducer } = require('../../../../dataLayer/historyKafkaProducer');
const { ConfigManager } = require('../../../../utils/configManager');
const { KafkaClientV2 } = require('../../../../utils/kafkaClientV2');
const metrics = require('../../../../utils/metrics');
const { ObjectId } = require('mongodb');

const DAY_MS = 24 * 60 * 60 * 1000;
const RUN_START = new Date('2026-12-16T10:00:00.000Z');
const ENV_KEYS = [
    'ENABLE_EVENTS_KAFKA_V2', 'RESOURCE_HISTORY_KAFKA_RESOURCES', 'RESOURCE_HISTORY_KAFKA_BATCH_SIZE',
    'RESOURCE_HISTORY_KAFKA_TOPIC', 'KAFKA_PRODUCER_TIMEOUT_MS'
];
const CONFIG = {
    enabled: true, lookbackDays: 7, batchSize: 2, maxDocsPerRun: 100, maxRunSeconds: 600,
    lockTtlSeconds: 900, flushWaitSeconds: 0
};

/** ObjectId created at the given time; `n` keeps ids created in the same second distinct and ordered. */
const idAt = (iso, n = 0) => new ObjectId(
    Math.floor(new Date(iso).getTime() / 1000).toString(16).padStart(8, '0') + n.toString(16).padStart(16, '0')
);

/** Synthetic history document as stored in Composition_4_0_0_History. */
const historyDoc = (uuid, createdIso, n = 0) => ({
    _id: idAt(createdIso, n),
    id: uuid,
    resource: {
        resourceType: 'Composition',
        id: `synthetic-${uuid}`,
        _uuid: uuid,
        meta: {
            versionId: '1',
            lastUpdated: new Date(createdIso),
            security: [{ system: 'https://www.icanbwell.com/access', code: 'synthetic-client' }]
        }
    },
    request: { id: 'req-1', method: 'PUT', url: `/4_0_0/Composition/synthetic-${uuid}` }
});

const idMatches = (id, range) => Object.entries(range).every(([op, bound]) => {
    const [a, b] = [id.toHexString(), bound.toHexString()];
    return { $gte: a >= b, $gt: a > b, $lt: a < b, $lte: a <= b }[op];
});

/** In-memory history collection that understands the `_id` ranges and delete filters the job sends. */
const makeCollection = (docs) => {
    const collection = {
        docs: [...docs],
        find: jest.fn((filter) => {
            let rows = collection.docs.filter((d) => idMatches(d._id, filter._id));
            const cursor = {
                sort: () => { rows = [...rows].sort((x, y) => x._id.toHexString().localeCompare(y._id.toHexString())); return cursor; },
                limit: (n) => { rows = rows.slice(0, n); return cursor; },
                maxTimeMS: () => cursor,
                toArray: async () => rows
            };
            return cursor;
        }),
        countDocuments: jest.fn(async (filter) => collection.docs.filter((d) => idMatches(d._id, filter._id)).length),
        deleteMany: jest.fn(async ({ _id: { $in: ids } }) => {
            const hex = new Set(ids.map((i) => i.toHexString()));
            const before = collection.docs.length;
            collection.docs = collection.docs.filter((d) => !hex.has(d._id.toHexString()));
            return { deletedCount: before - collection.docs.length };
        })
    };
    return collection;
};

const uuidsLeft = (collection) => collection.docs.map((d) => d.resource._uuid).sort();

describe('replayHistoryFallback', () => {
    let savedEnv;
    let kafkaClientV2;
    let producer;
    let lease;
    let recordSpy;
    let backlogSpy;

    beforeEach(() => {
        savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
        ENV_KEYS.forEach((k) => delete process.env[k]);
        Object.assign(process.env, { ENABLE_EVENTS_KAFKA_V2: '1', RESOURCE_HISTORY_KAFKA_RESOURCES: 'Composition' });
        jest.spyOn(metrics, 'recordHistoryKafkaProduce').mockImplementation(() => {});
        recordSpy = jest.spyOn(metrics, 'recordHistoryReplayDocuments').mockImplementation(() => {});
        backlogSpy = jest.spyOn(metrics, 'setHistoryReplayBacklog').mockImplementation(() => {});
        kafkaClientV2 = Object.assign(Object.create(KafkaClientV2.prototype), {
            sendCloudEventMessageAsync: jest.fn().mockResolvedValue(undefined)
        });
        producer = new HistoryKafkaProducer({
            configManager: new ConfigManager(), kafkaClientV2, maxRetries: 1, initialRetryDelayMs: 1
        });
        lease = {
            acquireAsync: jest.fn().mockResolvedValue(true),
            renewAsync: jest.fn().mockResolvedValue(true),
            releaseAsync: jest.fn().mockResolvedValue(undefined)
        };
    });

    afterEach(() => {
        ENV_KEYS.forEach((k) => (savedEnv[k] === undefined ? delete process.env[k] : (process.env[k] = savedEnv[k])));
        jest.restoreAllMocks();
    });

    const replayType = (collection, overrides = {}) => replayTypeAsync({
        resourceType: 'Composition',
        collection,
        historyKafkaProducer: producer,
        config: CONFIG,
        runStart: RUN_START,
        deadline: new Date(RUN_START.getTime() + CONFIG.maxRunSeconds * 1000),
        remainingDocs: CONFIG.maxDocsPerRun,
        lease,
        now: () => RUN_START,
        ...overrides
    });

    const sentUuids = () => kafkaClientV2.sendCloudEventMessageAsync.mock.calls
        .flatMap(([{ messages }]) => messages.map((m) => m.key.split(':')[1])).sort();

    describe('buildReplayFilter', () => {
        test.each([
            ['7 days', 7, '2026-12-09T10:00:00.000Z'],
            ['1 day', 1, '2026-12-15T10:00:00.000Z']
        ])('covers %s before the run start, up to but excluding the run start', (_name, days, expectedLower) => {
            const { _id: range } = buildReplayFilter(RUN_START, days);

            expect(range.$gte.getTimestamp().toISOString()).toBe(expectedLower);
            expect(range.$lt.getTimestamp().toISOString()).toBe('2026-12-16T10:00:00.000Z');
            expect(RUN_START.getTime() - range.$gte.getTimestamp().getTime()).toBe(days * DAY_MS);
        });
    });

    describe('replayTypeAsync', () => {
        test('replays documents created inside the window, deletes them after the ack, and leaves the rest', async () => {
            const collection = makeCollection([
                historyDoc('in-1', '2026-12-15T09:00:00.000Z'),
                historyDoc('in-2', '2026-12-10T09:00:00.000Z'),
                historyDoc('too-new', '2026-12-16T10:00:05.000Z'),
                historyDoc('too-old', '2026-12-01T09:00:00.000Z')
            ]);

            const result = await replayType(collection);

            expect(result).toMatchObject({ replayed: 2, failed: 0, backlogBefore: 2 });
            expect(sentUuids()).toEqual(['in-1', 'in-2']);
            expect(uuidsLeft(collection)).toEqual(['too-new', 'too-old']);
            expect(recordSpy).toHaveBeenCalledWith('Composition', 2, 'replayed');
        });

        test('a failed produce leaves the document in MongoDB and counts it as failed', async () => {
            kafkaClientV2.sendCloudEventMessageAsync.mockRejectedValue(new Error('broker unavailable'));
            const collection = makeCollection([historyDoc('a', '2026-12-15T09:00:00.000Z')]);

            const result = await replayType(collection);

            expect(result).toMatchObject({ replayed: 0, failed: 1 });
            expect(collection.deleteMany).not.toHaveBeenCalled();
            expect(uuidsLeft(collection)).toEqual(['a']);
            expect(recordSpy).toHaveBeenCalledWith('Composition', 1, 'failed');
        });

        test('a failed delete after the ack leaves the document, and the next run sends it again', async () => {
            const collection = makeCollection([historyDoc('a', '2026-12-15T09:00:00.000Z')]);
            const realDelete = collection.deleteMany.getMockImplementation();
            collection.deleteMany.mockRejectedValueOnce(new Error('mongo unavailable'));

            await expect(replayType(collection)).rejects.toThrow('mongo unavailable');
            expect(uuidsLeft(collection)).toEqual(['a']);

            collection.deleteMany.mockImplementation(realDelete);
            await replayType(collection);

            expect(sentUuids()).toEqual(['a', 'a']);
            expect(uuidsLeft(collection)).toEqual([]);
        });

        test('reads and produces batchSize documents at a time, without re-reading documents that failed', async () => {
            const collection = makeCollection(
                ['a', 'b', 'c', 'd', 'e'].map((u, i) => historyDoc(u, '2026-12-15T09:00:00.000Z', i))
            );

            await replayType(collection);

            expect(kafkaClientV2.sendCloudEventMessageAsync.mock.calls.map(([{ messages }]) => messages.length))
                .toEqual([2, 2, 1]);
        });

        test('stops the type after a batch Kafka accepted none of, so a down broker is not hammered', async () => {
            kafkaClientV2.sendCloudEventMessageAsync.mockRejectedValue(new Error('broker unavailable'));
            const collection = makeCollection(
                ['a', 'b', 'c', 'd', 'e'].map((u, i) => historyDoc(u, '2026-12-15T09:00:00.000Z', i))
            );

            const result = await replayType(collection);

            expect(result).toMatchObject({ replayed: 0, failed: 2 });
            // only the first batch was tried (the producer retries it); c, d and e were never sent
            expect([...new Set(sentUuids())]).toEqual(['a', 'b']);
        });

        test('stops at maxDocsPerRun', async () => {
            const collection = makeCollection(
                ['a', 'b', 'c', 'd', 'e'].map((u, i) => historyDoc(u, '2026-12-15T09:00:00.000Z', i))
            );

            const result = await replayType(collection, { remainingDocs: 3 });

            expect(result.replayed).toBe(3);
            expect(uuidsLeft(collection)).toEqual(['d', 'e']);
        });

        test('does not start a batch once the deadline has passed', async () => {
            const collection = makeCollection([historyDoc('a', '2026-12-15T09:00:00.000Z')]);

            const result = await replayType(collection, { deadline: new Date(RUN_START.getTime() - 1) });

            expect(result.replayed).toBe(0);
            expect(kafkaClientV2.sendCloudEventMessageAsync).not.toHaveBeenCalled();
        });

        test('stops with an error when the lease was lost, before touching more documents', async () => {
            lease.renewAsync.mockResolvedValue(false);
            const collection = makeCollection([historyDoc('a', '2026-12-15T09:00:00.000Z')]);

            await expect(replayType(collection)).rejects.toThrow('lease');
            expect(kafkaClientV2.sendCloudEventMessageAsync).not.toHaveBeenCalled();
        });

        test('reports the backlog and the age of the oldest pending document before and after the run', async () => {
            const collection = makeCollection([
                historyDoc('a', '2026-12-15T10:00:00.000Z'),
                historyDoc('b', '2026-12-15T12:00:00.000Z')
            ]);
            kafkaClientV2.sendCloudEventMessageAsync.mockRejectedValue(new Error('broker unavailable'));

            await replayType(collection);

            expect(backlogSpy).toHaveBeenNthCalledWith(1, 'Composition', 2, 24 * 3600);
            expect(backlogSpy).toHaveBeenLastCalledWith('Composition', 2, 24 * 3600);
        });

        test('reports an empty backlog with age 0 once everything is replayed', async () => {
            const collection = makeCollection([historyDoc('a', '2026-12-15T10:00:00.000Z')]);

            await replayType(collection);

            expect(backlogSpy).toHaveBeenLastCalledWith('Composition', 0, 0);
        });
    });

    describe('runReplayAsync', () => {
        const run = (collections, overrides = {}) => runReplayAsync({
            config: CONFIG,
            resourceTypes: ['Composition'],
            getCollectionAsync: jest.fn(async (type) => collections[type]),
            historyKafkaProducer: producer,
            lease,
            now: () => RUN_START,
            sleepAsync: jest.fn().mockResolvedValue(undefined),
            ...overrides
        });

        test('does nothing and exits 0 when the replay is not enabled', async () => {
            const getCollectionAsync = jest.fn();

            const code = await run({}, { config: { ...CONFIG, enabled: false }, getCollectionAsync });

            expect(code).toBe(0);
            expect(lease.acquireAsync).not.toHaveBeenCalled();
            expect(getCollectionAsync).not.toHaveBeenCalled();
        });

        test('exits 0 without reading anything when another run holds the lease', async () => {
            lease.acquireAsync.mockResolvedValue(false);
            const getCollectionAsync = jest.fn();

            const code = await run({}, { getCollectionAsync });

            expect(code).toBe(0);
            expect(getCollectionAsync).not.toHaveBeenCalled();
            expect(lease.releaseAsync).not.toHaveBeenCalled();
        });

        test('replays, releases the lease and exits 0 when everything was replayed', async () => {
            const collection = makeCollection([historyDoc('a', '2026-12-15T09:00:00.000Z')]);

            const code = await run({ Composition: collection });

            expect(code).toBe(0);
            expect(uuidsLeft(collection)).toEqual([]);
            expect(lease.releaseAsync).toHaveBeenCalledTimes(1);
        });

        test('exits 1 when documents failed, and still releases the lease', async () => {
            kafkaClientV2.sendCloudEventMessageAsync.mockRejectedValue(new Error('broker unavailable'));
            const collection = makeCollection([historyDoc('a', '2026-12-15T09:00:00.000Z')]);

            const code = await run({ Composition: collection });

            expect(code).toBe(1);
            expect(lease.releaseAsync).toHaveBeenCalledTimes(1);
        });

        test('exits 1 and releases the lease when a type throws', async () => {
            const collection = makeCollection([historyDoc('a', '2026-12-15T09:00:00.000Z')]);
            collection.deleteMany.mockRejectedValue(new Error('mongo unavailable'));

            const code = await run({ Composition: collection });

            expect(code).toBe(1);
            expect(lease.releaseAsync).toHaveBeenCalledTimes(1);
        });

        test('skips a type whose produce is not enabled without reading its collection', async () => {
            process.env.ENABLE_EVENTS_KAFKA_V2 = '0';
            const getCollectionAsync = jest.fn();

            const code = await run({}, { getCollectionAsync, resourceTypes: ['Composition'] });

            expect(code).toBe(0);
            expect(getCollectionAsync).not.toHaveBeenCalled();
        });

        test('shares maxDocsPerRun across types: the second type only gets what the first left', async () => {
            process.env.RESOURCE_HISTORY_KAFKA_RESOURCES = 'Composition,Observation';
            const composition = makeCollection(['a', 'b'].map((u, i) => historyDoc(u, '2026-12-15T09:00:00.000Z', i)));
            const observation = makeCollection(['c', 'd'].map((u, i) => historyDoc(u, '2026-12-15T09:00:00.000Z', i)));

            const code = await run(
                { Composition: composition, Observation: observation },
                { config: { ...CONFIG, maxDocsPerRun: 3 }, resourceTypes: ['Composition', 'Observation'] }
            );

            expect(code).toBe(0);
            expect(composition.docs).toHaveLength(0);
            expect(observation.docs).toHaveLength(1);
        });

        test('stops starting types once the deadline has passed', async () => {
            const times = [RUN_START, new Date(RUN_START.getTime() + 601 * 1000)];
            const getCollectionAsync = jest.fn(async () => makeCollection([]));

            await run({}, { getCollectionAsync, now: () => times.shift() ?? times[0] ?? new Date(RUN_START.getTime() + 601 * 1000) });

            expect(getCollectionAsync).not.toHaveBeenCalled();
        });

        test('waits flushWaitSeconds before returning so the last metrics are exported', async () => {
            const sleepAsync = jest.fn().mockResolvedValue(undefined);

            await run({ Composition: makeCollection([]) }, { config: { ...CONFIG, flushWaitSeconds: 65 }, sleepAsync });

            expect(sleepAsync).toHaveBeenCalledWith(65000);
        });
    });
});
