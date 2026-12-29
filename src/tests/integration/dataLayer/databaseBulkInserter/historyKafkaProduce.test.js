const observation = require('./fixtures/observation.json');
const consent = require('./fixtures/consent.json');
const { describe, beforeEach, afterEach, jest, test, expect } = require('@jest/globals');
const { commonBeforeEach, commonAfterEach, getTestRequestInfo } = require('../../common');
const { createTestContainer } = require('../../createTestContainer');
const { HistoryKafkaProducer } = require('../../../../dataLayer/historyKafkaProducer');
const { MockKafkaClientV2 } = require('../../mocks/mockKafkaClientV2');
const { FhirResourceWriteSerializer } = require('../../../../fhir/fhirResourceWriteSerializer');
const { ALL_WRITE_ENRICHMENTS } = require('../../../../fhir/writeEnrichments');
const deepcopy = require('deepcopy');

const base_version = '4_0_0';
const TOPIC = 'fhir_server.resource-history.events';
const ENV_KEYS = ['ENABLE_EVENTS_KAFKA_V2', 'RESOURCE_HISTORY_KAFKA_RESOURCES', 'RESOURCE_HISTORY_MONGO_DISABLED_RESOURCES'];

/** Returns a copy of the resource serialized for a write, as the bulk inserter expects it. */
const toWriteDoc = (resource) =>
    FhirResourceWriteSerializer.serialize({ obj: deepcopy(resource), context: { enrich: ALL_WRITE_ENRICHMENTS } });

describe('History Kafka produce (Kafka-first history)', () => {
    let savedEnv;

    beforeEach(async () => {
        await commonBeforeEach();
        jest.restoreAllMocks();
        savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
        process.env.ENABLE_EVENTS_KAFKA_V2 = '1';
        delete process.env.RESOURCE_HISTORY_KAFKA_RESOURCES;
        delete process.env.RESOURCE_HISTORY_MONGO_DISABLED_RESOURCES;
    });

    afterEach(async () => {
        ENV_KEYS.forEach((k) => (savedEnv[k] === undefined ? delete process.env[k] : (process.env[k] = savedEnv[k])));
        await commonAfterEach();
    });

    /**
     * Writes one synthetic Observation and one Consent, flushes history, and returns what landed where.
     */
    const writeAsync = async ({ failKafka = false } = {}) => {
        const container = createTestContainer((c) => {
            c.register('historyKafkaProducer', (cc) => new HistoryKafkaProducer({
                configManager: cc.configManager,
                kafkaClientV2: cc.kafkaClientV2,
                maxRetries: 1,
                initialRetryDelayMs: 1
            }));
            return c;
        });
        const sendSpy = jest.spyOn(MockKafkaClientV2.prototype, 'sendCloudEventMessageAsync');
        if (failKafka) {
            sendSpy.mockRejectedValue(new Error('broker down'));
        }
        const requestId = '1234';
        const requestInfo = getTestRequestInfo({ requestId });
        const inserter = container.fastDatabaseBulkInserter;
        await inserter.insertOneAsync({ base_version, requestInfo, resourceType: 'Observation', doc: toWriteDoc(observation) });
        await inserter.insertOneAsync({ base_version, requestInfo, resourceType: 'Consent', doc: toWriteDoc(consent) });
        const mergeResults = await inserter.executeAsync({ requestInfo, base_version });
        await container.postRequestProcessor.executeAsync({ requestId });
        await container.postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 20 });

        const historyDb = await container.mongoDatabaseManager.getResourceHistoryDbAsync();
        const mongoHistoryCount = async (resourceType) => (
            await historyDb.collection(`${resourceType}_${base_version}_History`).countDocuments()
        );
        return {
            mergeResults,
            sendSpy,
            producedTypes: sendSpy.mock.calls.flatMap((c) => c[0].messages.map((m) => m.key.split(':')[0])),
            topics: [...new Set(sendSpy.mock.calls.map((c) => c[0].topic))],
            observationHistory: await mongoHistoryCount('Observation'),
            consentHistory: await mongoHistoryCount('Consent')
        };
    };

    test('list empty: nothing is produced, MongoDB history is written', async () => {
        const r = await writeAsync();
        expect(r.sendSpy).not.toHaveBeenCalled();
        expect(r.observationHistory).toStrictEqual(1);
        expect(r.consentHistory).toStrictEqual(1);
    });

    test('listed type: only that type is produced and not written to MongoDB, other types are unaffected', async () => {
        process.env.RESOURCE_HISTORY_KAFKA_RESOURCES = 'Observation';
        const r = await writeAsync();
        expect(r.producedTypes).toStrictEqual(['Observation']);
        expect(r.topics).toStrictEqual([TOPIC]);
        expect(r.observationHistory).toStrictEqual(0);
        expect(r.consentHistory).toStrictEqual(1);
        expect(r.mergeResults.every((m) => m.created === true && !m.issue)).toBe(true);
    });

    test('two listed types: both are produced and neither is written to MongoDB', async () => {
        process.env.RESOURCE_HISTORY_KAFKA_RESOURCES = 'Observation,Consent';
        const r = await writeAsync();
        expect([...r.producedTypes].sort()).toStrictEqual(['Consent', 'Observation']);
        expect(r.observationHistory).toStrictEqual(0);
        expect(r.consentHistory).toStrictEqual(0);
    });

    test('Kafka down: the FHIR write succeeds and the history falls back to MongoDB', async () => {
        process.env.RESOURCE_HISTORY_KAFKA_RESOURCES = 'Observation';
        const r = await writeAsync({ failKafka: true });
        expect(r.sendSpy).toHaveBeenCalled();
        expect(r.mergeResults.length).toStrictEqual(2);
        expect(r.mergeResults.every((m) => m.created === true && !m.issue)).toBe(true);
        expect(r.observationHistory).toStrictEqual(1);
        expect(r.consentHistory).toStrictEqual(1);
    });

    test('Kafka V2 disabled: a listed type keeps its MongoDB history', async () => {
        process.env.RESOURCE_HISTORY_KAFKA_RESOURCES = 'Observation';
        process.env.ENABLE_EVENTS_KAFKA_V2 = '0';
        const r = await writeAsync();
        expect(r.producedTypes).not.toContain('Observation');
        expect(r.observationHistory).toStrictEqual(1);
    });

    test('the removed RESOURCE_HISTORY_MONGO_DISABLED_RESOURCES variable is ignored', async () => {
        process.env.RESOURCE_HISTORY_MONGO_DISABLED_RESOURCES = 'Observation';
        const r = await writeAsync();
        expect(r.sendSpy).not.toHaveBeenCalled();
        expect(r.observationHistory).toStrictEqual(1);
    });
});
