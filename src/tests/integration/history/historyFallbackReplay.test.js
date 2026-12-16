const { describe, beforeEach, afterEach, jest, test, expect } = require('@jest/globals');
const deepcopy = require('deepcopy');
const { commonBeforeEach, commonAfterEach, getTestRequestInfo } = require('../common');
const { createTestContainer } = require('../createTestContainer');
const { HistoryKafkaProducer } = require('../../../dataLayer/historyKafkaProducer');
const { HistoryReplayLease } = require('../../../dataLayer/historyReplayLease');
const { MockKafkaClientV2 } = require('../mocks/mockKafkaClientV2');
const { runReplayAsync } = require('../../../admin/scripts/replayHistoryFallback');

const observation = require('../dataLayer/databaseBulkInserter/fixtures/observation.json');

const base_version = '4_0_0';
const HISTORY_COLLECTION = 'Observation_4_0_0_History';
const ENV_KEYS = ['ENABLE_EVENTS_KAFKA_V2', 'RESOURCE_HISTORY_KAFKA_RESOURCES'];
const CONFIG = {
    enabled: true, lookbackDays: 7, batchSize: 10, maxDocsPerRun: 100, maxRunSeconds: 600,
    lockTtlSeconds: 900, flushWaitSeconds: 0
};

describe('History fallback replay against MongoDB', () => {
    let savedEnv;
    let container;
    let sendSpy;
    let historyDb;

    beforeEach(async () => {
        await commonBeforeEach();
        jest.restoreAllMocks();
        savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
        process.env.ENABLE_EVENTS_KAFKA_V2 = '1';
        process.env.RESOURCE_HISTORY_KAFKA_RESOURCES = 'Observation';
        container = createTestContainer((c) => {
            c.register('historyKafkaProducer', (cc) => new HistoryKafkaProducer({
                configManager: cc.configManager,
                kafkaClientV2: cc.kafkaClientV2,
                maxRetries: 1,
                initialRetryDelayMs: 1
            }));
            return c;
        });
        sendSpy = jest.spyOn(MockKafkaClientV2.prototype, 'sendCloudEventMessageAsync');
        historyDb = await container.mongoDatabaseManager.getResourceHistoryDbAsync();
    });

    afterEach(async () => {
        ENV_KEYS.forEach((k) => (savedEnv[k] === undefined ? delete process.env[k] : (process.env[k] = savedEnv[k])));
        await commonAfterEach();
    });

    /** Writes one Observation while Kafka is down, so its history lands in MongoDB as the fallback. */
    const writeFallbackHistoryAsync = async () => {
        sendSpy.mockRejectedValue(new Error('broker down'));
        const requestId = '1234';
        const requestInfo = getTestRequestInfo({ requestId });
        await container.fastDatabaseBulkInserter.insertOneAsync({
            base_version, requestInfo, resourceType: 'Observation', doc: deepcopy(observation)
        });
        await container.fastDatabaseBulkInserter.executeAsync({ requestInfo, base_version });
        await container.postRequestProcessor.executeAsync({ requestId });
        await container.postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 20 });
        sendSpy.mockReset();
        sendSpy.mockResolvedValue(undefined);
    };

    const leaseFor = (holderId) => new HistoryReplayLease({
        collection: historyDb.collection('HistoryReplayLease'), holderId, ttlSeconds: 60
    });

    const replayAsync = (lease, nowOffsetMs = 5000) => runReplayAsync({
        config: CONFIG,
        resourceTypes: ['Observation'],
        getCollectionAsync: async () => historyDb.collection(HISTORY_COLLECTION),
        historyKafkaProducer: container.historyKafkaProducer,
        lease,
        // the document was just written, so the run starts a few seconds later
        now: () => new Date(Date.now() + nowOffsetMs)
    });

    test('moves a fallback document to Kafka and deletes it after the ack', async () => {
        await writeFallbackHistoryAsync();
        const collection = historyDb.collection(HISTORY_COLLECTION);
        expect(await collection.countDocuments({})).toStrictEqual(1);
        const [stored] = await collection.find({}).toArray();

        const code = await replayAsync(leaseFor('run-1'));

        expect(code).toBe(0);
        expect(await collection.countDocuments({})).toStrictEqual(0);
        const messages = sendSpy.mock.calls.flatMap(([{ messages: batch }]) => batch);
        expect(messages.map((m) => m.key)).toStrictEqual([`Observation:${stored.resource._uuid}`]);
        expect(await historyDb.collection('HistoryReplayLease').countDocuments({})).toStrictEqual(0);
    });

    test('leaves the document in MongoDB while Kafka is still down', async () => {
        await writeFallbackHistoryAsync();
        sendSpy.mockRejectedValue(new Error('broker down'));

        const code = await replayAsync(leaseFor('run-1'));

        expect(code).toBe(1);
        expect(await historyDb.collection(HISTORY_COLLECTION).countDocuments({})).toStrictEqual(1);
    });

    test('does not replay a document created after the run started', async () => {
        await writeFallbackHistoryAsync();

        const code = await replayAsync(leaseFor('run-1'), -60 * 1000);

        expect(code).toBe(0);
        expect(sendSpy).not.toHaveBeenCalled();
        expect(await historyDb.collection(HISTORY_COLLECTION).countDocuments({})).toStrictEqual(1);
    });

    test('a second run cannot replay while the first holds the lease, and can after it releases it', async () => {
        await writeFallbackHistoryAsync();
        const first = leaseFor('run-1');
        expect(await first.acquireAsync()).toBe(true);

        expect(await replayAsync(leaseFor('run-2'))).toBe(0);
        expect(sendSpy).not.toHaveBeenCalled();
        expect(await historyDb.collection(HISTORY_COLLECTION).countDocuments({})).toStrictEqual(1);

        await first.releaseAsync();
        expect(await replayAsync(leaseFor('run-2'))).toBe(0);
        expect(await historyDb.collection(HISTORY_COLLECTION).countDocuments({})).toStrictEqual(0);
    });
});
