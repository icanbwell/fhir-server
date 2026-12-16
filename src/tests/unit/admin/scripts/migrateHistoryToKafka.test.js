'use strict';

const { describe, test, beforeEach, afterEach, expect, jest } = require('@jest/globals');

jest.mock('../../../../operations/common/logging', () => ({
    ...jest.requireActual('../../../../operations/common/logging'),
    logInfo: jest.fn(),
    logError: jest.fn()
}));
const { logInfo, logError } = require('../../../../operations/common/logging');
const {
    parseWindowTime,
    parseArgs,
    buildWindows,
    resolveRecorded,
    historyTableHasTtlAsync,
    resolveHistoryTableHasTtlAsync,
    findRefusalReason,
    checkRefusalAsync,
    processDocsAsync,
    migrateWindowAsync,
    runWorkersAsync
} = require('../../../../admin/scripts/migrateHistoryToKafka');
const { HistoryKafkaProducer } = require('../../../../dataLayer/historyKafkaProducer');
const { ConfigManager } = require('../../../../utils/configManager');
const { KafkaClientV2 } = require('../../../../utils/kafkaClientV2');
const metrics = require('../../../../utils/metrics');
const { ObjectId } = require('mongodb');

/** ObjectId whose embedded creation time is the given ISO time (seconds precision). */
const objectIdAt = (iso) => ObjectId.createFromTime(Math.floor(new Date(iso).getTime() / 1000));

const ENV_KEYS = [
    'ENABLE_EVENTS_KAFKA_V2', 'RESOURCE_HISTORY_KAFKA_RESOURCES', 'RESOURCE_HISTORY_KAFKA_BATCH_SIZE',
    'RESOURCE_HISTORY_KAFKA_TOPIC', 'KAFKA_PRODUCER_TIMEOUT_MS'
];

/** Synthetic history document as stored in Composition_4_0_0_History. */
const historyDoc = ({ mongoId, uuid, method = 'PUT', recorded, lastUpdated = '2026-11-01T10:00:30.000Z' }) => {
    const doc = {
        _id: mongoId,
        id: uuid,
        resource: {
            resourceType: 'Composition',
            id: `synthetic-${uuid}`,
            _uuid: uuid,
            meta: {
                versionId: '2',
                lastUpdated: new Date(lastUpdated),
                security: [{ system: 'https://www.icanbwell.com/access', code: 'synthetic-client' }]
            }
        },
        request: { id: 'req-1', method, url: `/4_0_0/Composition/synthetic-${uuid}` }
    };
    if (recorded) {
        doc._recorded = new Date(recorded);
    }
    return doc;
};

const fakeCollection = () => ({
    deleteMany: jest.fn(async ({ _id: { $in: ids } }) => ({ deletedCount: ids.length })),
    countDocuments: jest.fn(async () => 7)
});

describe('migrateHistoryToKafka script', () => {
    describe('parseWindowTime', () => {
        test('parses DD-MM-YYYYTHH:MM as UTC', () => {
            expect(parseWindowTime('--start', '05-11-2026T13:07').toISOString()).toBe('2026-11-05T13:07:00.000Z');
        });

        test.each([
            ['ISO format', '2026-11-05T13:07'],
            ['missing minutes', '05-11-2026T13'],
            ['day out of range', '31-02-2026T00:00'],
            ['hour out of range', '05-11-2026T24:00'],
            ['missing value', undefined]
        ])('rejects %s', (_name, raw) => {
            expect(() => parseWindowTime('--start', raw)).toThrow('--start');
        });
    });

    describe('parseArgs', () => {
        test('reads every option', () => {
            const options = parseArgs([
                '--start', '01-11-2026T00:00', '--end', '01-11-2026T01:00', '--resource-type', 'Observation',
                '--window-minutes', '5', '--workers', '8', '--read-batch-size', '100', '--kafka-batch-size', '25', '--dry-run', '--keep-mongo'
            ]);
            expect(options).toMatchObject({
                resourceType: 'Observation', windowMinutes: 5, workers: 8, readBatchSize: 100, kafkaBatchSize: 25, dryRun: true, keepMongo: true
            });
            expect(options.end.toISOString()).toBe('2026-11-01T01:00:00.000Z');
        });

        test('defaults to Composition, 4 workers and 100 documents per read batch', () => {
            expect(parseArgs(['--start', '01-11-2026T00:00', '--end', '01-11-2026T01:00'])).toMatchObject({
                resourceType: 'Composition', windowMinutes: 1, workers: 4, readBatchSize: 100, kafkaBatchSize: null, dryRun: false, keepMongo: false
            });
        });

        test.each([
            ['missing --end', ['--start', '01-11-2026T00:00'], '--start and --end are required'],
            ['start not before end', ['--start', '01-11-2026T01:00', '--end', '01-11-2026T01:00'], 'before'],
            ['zero Kafka batch size', ['--start', '01-11-2026T00:00', '--end', '01-11-2026T01:00', '--kafka-batch-size', '0'], '--kafka-batch-size'],
            ['zero window minutes', ['--start', '01-11-2026T00:00', '--end', '01-11-2026T01:00', '--window-minutes', '0'], '--window-minutes'],
            ['zero workers', ['--start', '01-11-2026T00:00', '--end', '01-11-2026T01:00', '--workers', '0'], '--workers'],
            ['unknown argument', ['--foo'], 'Unknown argument'],
            ['bad resource type', ['--start', '01-11-2026T00:00', '--end', '01-11-2026T01:00', '--resource-type', 'x;y'], 'resource type']
        ])('rejects %s', (_name, argv, message) => {
            expect(() => parseArgs(argv)).toThrow(message);
        });
    });

    test('buildWindows splits the range into 1-minute windows, the last one shorter', () => {
        const windows = buildWindows(new Date('2026-11-01T00:00:00Z'), new Date('2026-11-01T00:02:30Z'));
        expect(windows.map((w) => [w.start.toISOString(), w.end.toISOString()])).toEqual([
            ['2026-11-01T00:00:00.000Z', '2026-11-01T00:01:00.000Z'],
            ['2026-11-01T00:01:00.000Z', '2026-11-01T00:02:00.000Z'],
            ['2026-11-01T00:02:00.000Z', '2026-11-01T00:02:30.000Z']
        ]);
    });

    test('buildWindows uses the given window length', () => {
        const windows = buildWindows(new Date('2026-11-01T00:00:00Z'), new Date('2026-11-01T00:12:00Z'), 5 * 60 * 1000);
        expect(windows.map((w) => [w.start.toISOString(), w.end.toISOString()])).toEqual([
            ['2026-11-01T00:00:00.000Z', '2026-11-01T00:05:00.000Z'],
            ['2026-11-01T00:05:00.000Z', '2026-11-01T00:10:00.000Z'],
            ['2026-11-01T00:10:00.000Z', '2026-11-01T00:12:00.000Z']
        ]);
    });

    describe('resolveRecorded', () => {
        test.each([
            ['the stored _recorded', { recorded: '2026-11-01T10:00:31.123Z' }, '2026-11-01T10:00:31.123Z'],
            ['the stored _recorded for a DELETE, not the _id time', { recorded: '2026-11-01T10:00:31.123Z', method: 'DELETE', mongoId: objectIdAt('2026-11-01T10:05:12.000Z') }, '2026-11-01T10:00:31.123Z'],
            ['lastUpdated when _recorded is missing', {}, '2026-11-01T10:00:30.000Z'],
            ['lastUpdated for a PUT, not the _id time', { mongoId: objectIdAt('2026-11-01T10:05:12.000Z') }, '2026-11-01T10:00:30.000Z'],
            ['the _id time + 5 ms for a DELETE', { method: 'DELETE', mongoId: objectIdAt('2026-11-01T10:05:12.000Z') }, '2026-11-01T10:05:12.005Z'],
            ['the _id time + 5 ms for a DELETE even when it is not later than lastUpdated', { method: 'DELETE', lastUpdated: '2026-11-01T10:00:30.700Z', mongoId: objectIdAt('2026-11-01T10:00:30.900Z') }, '2026-11-01T10:00:30.005Z']
        ])('uses %s', (_name, fields, expected) => {
            const doc = historyDoc({ mongoId: 'm1', uuid: 'u1', ...fields });
            expect(resolveRecorded(doc).toISOString()).toBe(expected);
        });

        test('throws for a DELETE without _recorded whose _id is not an ObjectId', () => {
            const doc = historyDoc({ mongoId: 'm1', uuid: 'u1', method: 'DELETE' });
            expect(() => resolveRecorded(doc)).toThrow('ObjectId');
        });

        test('throws when there is neither _recorded nor a valid lastUpdated', () => {
            const doc = historyDoc({ mongoId: 'm1', uuid: 'u1' });
            delete doc.resource.meta.lastUpdated;
            expect(() => resolveRecorded(doc)).toThrow('lastUpdated');
        });
    });

    describe('historyTableHasTtlAsync', () => {
        const managerReturning = (rows) => ({ queryAsync: jest.fn().mockResolvedValue(rows) });

        test.each([
            ['a table created with the old TTL', 'CREATE TABLE fhir.Resource_4_0_0_History (...) ENGINE = ReplacingMergeTree TTL toDateTime(_recorded) + toIntervalMonth(1) WHERE resource_type IN (...)', true],
            ['a table without a TTL', 'CREATE TABLE fhir.Resource_4_0_0_History (...) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(_recorded)', false]
        ])('for %s', async (_name, createTableQuery, expected) => {
            const manager = managerReturning([{ create_table_query: createTableQuery }]);

            await expect(historyTableHasTtlAsync(manager)).resolves.toBe(expected);
            expect(manager.queryAsync.mock.calls[0][0].query_params).toEqual({ database: 'fhir', table: 'Resource_4_0_0_History' });
        });

        test.each([
            ['the table does not exist', [], 'does not exist'],
            ['the row has no definition', [{}], 'no definition']
        ])('throws when %s', async (_name, rows, error) => {
            await expect(historyTableHasTtlAsync(managerReturning(rows))).rejects.toThrow(error);
        });
    });

    describe('resolveHistoryTableHasTtlAsync', () => {
        const manager = (queryAsync) => ({ queryAsync, closeAsync: jest.fn().mockResolvedValue(undefined) });
        const ttlRow = [{ create_table_query: 'CREATE TABLE t (...) TTL toDateTime(_recorded) + toIntervalMonth(1)' }];
        const noTtlRow = [{ create_table_query: 'CREATE TABLE t (...) PARTITION BY toYYYYMM(_recorded)' }];

        test('a dry run checks nothing', async () => {
            const m = manager(jest.fn());

            await expect(resolveHistoryTableHasTtlAsync({ dryRun: true, clickHouseClientManager: m })).resolves.toBe(false);
            expect(m.queryAsync).not.toHaveBeenCalled();
        });

        test('refuses when ClickHouse is not enabled', async () => {
            await expect(resolveHistoryTableHasTtlAsync({ dryRun: false, clickHouseClientManager: null }))
                .rejects.toThrow('ENABLE_CLICKHOUSE is off');
        });

        test.each([
            ['the table still has a TTL', ttlRow, true],
            ['the table has no TTL', noTtlRow, false]
        ])('reports whether %s and closes the client', async (_name, rows, expected) => {
            const m = manager(jest.fn().mockResolvedValue(rows));

            await expect(resolveHistoryTableHasTtlAsync({ dryRun: false, clickHouseClientManager: m })).resolves.toBe(expected);
            expect(m.closeAsync).toHaveBeenCalledTimes(1);
        });

        test('refuses and closes the client when the check fails', async () => {
            const m = manager(jest.fn().mockRejectedValue(new Error('connection refused')));

            await expect(resolveHistoryTableHasTtlAsync({ dryRun: false, clickHouseClientManager: m }))
                .rejects.toThrow('cannot check the ClickHouse history table TTL: connection refused');
            expect(m.closeAsync).toHaveBeenCalledTimes(1);
        });
    });

    describe('findRefusalReason', () => {
        const allowed = {
            resourceType: 'Composition',
            dryRun: false,
            historyKafkaProducer: { isEnabledFor: () => true },
            historyTableHasTtl: false
        };

        test.each([
            ['every condition holds', {}, null],
            ['Kafka produce is off for the type', { historyKafkaProducer: { isEnabledFor: () => false } }, 'RESOURCE_HISTORY_KAFKA_RESOURCES'],
            ['history is kept in cloud storage', { resourceType: 'Binary' }, null],
            ['the ClickHouse history table still has a TTL', { historyTableHasTtl: true }, 'REMOVE TTL'],
            ['a dry run, even when nothing else holds', {
                dryRun: true,
                historyKafkaProducer: { isEnabledFor: () => false },
                historyTableHasTtl: true
            }, null]
        ])('when %s', (_name, overrides, expected) => {
            const reason = findRefusalReason({ ...allowed, ...overrides });
            if (expected === null) {
                expect(reason).toBeNull();
            } else {
                expect(reason).toContain(expected);
            }
        });
    });

    describe('checkRefusalAsync', () => {
        const ddlRow = (ddl) => [{ create_table_query: ddl }];
        const dependenciesWith = (queryAsync) => ({
            historyKafkaProducer: { isEnabledFor: () => true },
            clickHouseClientManager: queryAsync && { queryAsync, closeAsync: jest.fn().mockResolvedValue(undefined) }
        });

        test.each([
            ['the table has no TTL', jest.fn().mockResolvedValue(ddlRow('CREATE TABLE t (...) PARTITION BY x')), null],
            ['the table still has a TTL', jest.fn().mockResolvedValue(ddlRow('CREATE TABLE t (...) TTL x')), 'REMOVE TTL'],
            ['the TTL check fails', jest.fn().mockRejectedValue(new Error('connection refused')), 'connection refused'],
            ['ClickHouse is not enabled', null, 'ENABLE_CLICKHOUSE is off']
        ])('when %s', async (_name, queryAsync, expected) => {
            const reason = await checkRefusalAsync({
                resourceType: 'Composition', dryRun: false, ...dependenciesWith(queryAsync)
            });

            if (expected === null) {
                expect(reason).toBeNull();
            } else {
                expect(reason).toContain(expected);
            }
        });
    });

    describe('with the live HistoryKafkaProducer', () => {
        let savedEnv;
        let kafkaClientV2;
        let producer;

        beforeEach(() => {
            savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
            ENV_KEYS.forEach((k) => delete process.env[k]);
            Object.assign(process.env, { ENABLE_EVENTS_KAFKA_V2: '1', RESOURCE_HISTORY_KAFKA_RESOURCES: 'Composition,Binary' });
            jest.spyOn(metrics, 'recordHistoryKafkaProduce').mockImplementation(() => {});
            kafkaClientV2 = Object.assign(Object.create(KafkaClientV2.prototype), {
                sendCloudEventMessageAsync: jest.fn().mockResolvedValue(undefined)
            });
            producer = new HistoryKafkaProducer({
                configManager: new ConfigManager(), kafkaClientV2, maxRetries: 1, initialRetryDelayMs: 1
            });
        });

        afterEach(() => {
            ENV_KEYS.forEach((k) => (savedEnv[k] === undefined ? delete process.env[k] : (process.env[k] = savedEnv[k])));
            jest.restoreAllMocks();
        });

        test('produces in the live message format and deletes the delivered records', async () => {
            const collection = fakeCollection();
            const docs = [
                historyDoc({ mongoId: 'm1', uuid: 'u1', recorded: '2026-11-01T10:00:31.123Z' }),
                historyDoc({ mongoId: objectIdAt('2026-11-01T10:00:31.000Z'), uuid: 'u2', method: 'DELETE' })
            ];

            const result = await processDocsAsync({
                docs, resourceType: 'Composition', collection, historyKafkaProducer: producer, requestId: 'r1'
            });

            expect(result).toEqual({ produced: 2, deleted: 2, failed: 0 });
            const { topic, messages } = kafkaClientV2.sendCloudEventMessageAsync.mock.calls[0][0];
            expect(topic).toBe('fhir_server.resource-history.events');
            expect(messages.map((m) => m.key)).toEqual(['Composition:u1', 'Composition:u2']);
            expect(messages[1].headers).toMatchObject({ ce_type: 'FhirResourceHistory', ce_time: '2026-11-01T10:00:31.005Z' });
            const body = JSON.parse(messages[1].value);
            expect(body).toMatchObject({ resource_type: 'Composition', _uuid: 'u2', _recorded: '2026-11-01T10:00:31.005Z', version_id: '2' });
            expect(body.raw._id).toBeUndefined();
            // Carries the hashed shard key so mongos targets only the owning shards.
            expect(collection.deleteMany).toHaveBeenCalledWith({
                'resource._uuid': { $in: ['u1', 'u2'] }, _id: { $in: ['m1', docs[1]._id] }
            });
            expect(docs[1]._recorded).toBeUndefined();
            expect(logInfo).toHaveBeenCalledWith('Batch done', expect.objectContaining({
                records: 2, firstUuid: 'u1', lastUuid: 'u2', produced: 2, deleted: 2, failed: 0
            }));
        });

        test('--keep-mongo produces the records and deletes nothing', async () => {
            const collection = fakeCollection();
            const docs = [historyDoc({ mongoId: 'm1', uuid: 'u1', recorded: '2026-11-01T10:00:31.123Z' })];

            const result = await processDocsAsync({
                docs, resourceType: 'Composition', collection, historyKafkaProducer: producer, requestId: 'r1',
                keepMongo: true
            });

            expect(result).toEqual({ produced: 1, deleted: 0, failed: 0 });
            expect(kafkaClientV2.sendCloudEventMessageAsync).toHaveBeenCalledTimes(1);
            expect(collection.deleteMany).not.toHaveBeenCalled();
        });

        test.each([
            ['the producer setting (50) when --kafka-batch-size is not given', null, [5]],
            ['--kafka-batch-size when given', 2, [2, 2, 1]]
        ])('sends Kafka batches of %s', async (_name, kafkaBatchSize, expectedSizes) => {
            const collection = fakeCollection();
            const docs = ['u1', 'u2', 'u3', 'u4', 'u5'].map((uuid, i) => historyDoc({ mongoId: `m${i}`, uuid }));

            const result = await processDocsAsync({
                docs, resourceType: 'Composition', collection, historyKafkaProducer: producer, requestId: 'r1', kafkaBatchSize
            });

            expect(result).toEqual({ produced: 5, deleted: 5, failed: 0 });
            expect(kafkaClientV2.sendCloudEventMessageAsync.mock.calls.map((c) => c[0].messages.length)).toEqual(expectedSizes);
        });

        test('deletes every version of a resource with its shard key listed once', async () => {
            const collection = fakeCollection();
            const deleteId = objectIdAt('2026-11-01T10:00:31.000Z');
            const docs = [
                historyDoc({ mongoId: 'm1', uuid: 'u1' }),
                historyDoc({ mongoId: deleteId, uuid: 'u1', method: 'DELETE' }),
                historyDoc({ mongoId: 'm3', uuid: 'u3' })
            ];

            await processDocsAsync({ docs, resourceType: 'Composition', collection, historyKafkaProducer: producer, requestId: 'r1' });

            expect(collection.deleteMany).toHaveBeenCalledWith({
                'resource._uuid': { $in: ['u1', 'u3'] }, _id: { $in: ['m1', deleteId, 'm3'] }
            });
        });

        test('leaves records in MongoDB when Kafka does not accept them', async () => {
            kafkaClientV2.sendCloudEventMessageAsync.mockRejectedValue(new Error('broker unavailable'));
            const collection = fakeCollection();

            const result = await processDocsAsync({
                docs: [historyDoc({ mongoId: 'm1', uuid: 'u1' })],
                resourceType: 'Composition', collection, historyKafkaProducer: producer, requestId: 'r1'
            });

            expect(result).toEqual({ produced: 0, deleted: 0, failed: 1 });
            expect(collection.deleteMany).not.toHaveBeenCalled();
        });

        test('skips a record that cannot be converted and still moves the rest', async () => {
            const bad = historyDoc({ mongoId: 'bad', uuid: 'u1' });
            delete bad.resource.meta.versionId;
            const collection = fakeCollection();

            const result = await processDocsAsync({
                docs: [bad, historyDoc({ mongoId: 'm2', uuid: 'u2' })],
                resourceType: 'Composition', collection, historyKafkaProducer: producer, requestId: 'r1'
            });

            expect(result).toEqual({ produced: 1, deleted: 1, failed: 1 });
            expect(collection.deleteMany).toHaveBeenCalledWith({ 'resource._uuid': { $in: ['u2'] }, _id: { $in: ['m2'] } });
        });

        test('leaves a cloud-storage stub in MongoDB and still moves the rest', async () => {
            const collection = fakeCollection();
            const stub = Object.assign(historyDoc({ mongoId: 'bad', uuid: 'u1' }), { _ref: 'synthetic-blob-pointer' });

            const result = await processDocsAsync({
                docs: [stub, historyDoc({ mongoId: 'm2', uuid: 'u2' })],
                resourceType: 'Composition', collection, historyKafkaProducer: producer, requestId: 'r1'
            });

            expect(result).toEqual({ produced: 1, deleted: 1, failed: 1 });
            expect(collection.deleteMany).toHaveBeenCalledWith({ 'resource._uuid': { $in: ['u2'] }, _id: { $in: ['m2'] } });
            expect(kafkaClientV2.sendCloudEventMessageAsync.mock.calls[0][0].messages.map((m) => m.key)).toEqual(['Composition:u2']);
            expect(logError.mock.calls.some(([, args]) => args?.mongoId === 'bad' && args.error.includes('cloud storage'))).toBe(true);
        });

        test('produces a cloud-storage stub as it is when the type accepts stubs', async () => {
            const collection = fakeCollection();
            const stub = {
                _id: 'm1',
                id: 'u1',
                resource: {
                    _uuid: 'u1',
                    _sourceId: 'synthetic-u1',
                    meta: {
                        versionId: '3',
                        lastUpdated: new Date('2026-11-01T10:00:30.000Z'),
                        security: [{ system: 'https://www.icanbwell.com/access', code: 'synthetic-client' }]
                    }
                },
                _recorded: new Date('2026-11-01T10:00:31.000Z'),
                _ref: 'synthetic-file-id'
            };

            const result = await processDocsAsync({
                docs: [stub],
                resourceType: 'Binary',
                collection,
                historyKafkaProducer: producer,
                requestId: 'r1',
                acceptsCloudStorageStubs: true
            });

            expect(result).toEqual({ produced: 1, deleted: 1, failed: 0 });
            const body = JSON.parse(kafkaClientV2.sendCloudEventMessageAsync.mock.calls[0][0].messages[0].value);
            expect(body).toMatchObject({
                resource_type: 'Binary',
                _uuid: 'u1',
                version_id: '3',
                _recorded: '2026-11-01T10:00:31.000Z',
                access_tags: ['synthetic-client']
            });
            expect(body.raw).toEqual({
                id: 'u1',
                resource: {
                    ...stub.resource,
                    meta: { ...stub.resource.meta, lastUpdated: '2026-11-01T10:00:30.000Z' }
                },
                _recorded: '2026-11-01T10:00:31.000Z',
                _ref: 'synthetic-file-id'
            });
        });

        test('moves a record of any age, since ClickHouse history has no TTL', async () => {
            const collection = fakeCollection();
            const old = Object.assign(historyDoc({ mongoId: 'm1', uuid: 'u1' }), { _recorded: new Date('2020-01-01T00:00:00Z') });

            const result = await processDocsAsync({
                docs: [old], resourceType: 'Composition', collection, historyKafkaProducer: producer, requestId: 'r1'
            });

            expect(result).toEqual({ produced: 1, deleted: 1, failed: 0 });
            expect(collection.deleteMany).toHaveBeenCalledWith({ 'resource._uuid': { $in: ['u1'] }, _id: { $in: ['m1'] } });
        });

        test('refuses to delete anything when the produce is not enabled for the type', async () => {
            process.env.RESOURCE_HISTORY_KAFKA_RESOURCES = 'Observation';
            const collection = fakeCollection();

            await expect(processDocsAsync({
                docs: [historyDoc({ mongoId: 'm1', uuid: 'u1' })],
                resourceType: 'Composition', collection, historyKafkaProducer: producer, requestId: 'r1'
            })).rejects.toThrow('not enabled');
            expect(collection.deleteMany).not.toHaveBeenCalled();
            expect(kafkaClientV2.sendCloudEventMessageAsync).not.toHaveBeenCalled();
        });

        test.each([
            ['moves the stub when the flag is true', true, { produced: 1, deleted: 1, failed: 0 }, 1],
            ['leaves the stub in MongoDB when the flag is false', false, { produced: 0, deleted: 0, failed: 1 }, 0]
        ])('forwards acceptsCloudStorageStubs to each batch: %s', async (_name, accepts, expected, sends) => {
            const stub = Object.assign(
                historyDoc({ mongoId: 'm1', uuid: 'u1', recorded: '2026-11-01T10:00:31.000Z' }),
                { _ref: 'synthetic-file-id' }
            );
            const cursor = {
                async *[Symbol.asyncIterator] () {
                    yield stub;
                },
                close: jest.fn(async () => {})
            };
            const collection = {
                ...fakeCollection(),
                find: jest.fn(() => ({ batchSize: () => cursor }))
            };
            const window = { start: new Date('2026-11-01T10:00:00Z'), end: new Date('2026-11-01T10:01:00Z') };

            const result = await migrateWindowAsync({
                window,
                resourceType: 'Binary',
                collection,
                historyKafkaProducer: producer,
                readBatchSize: 10,
                dryRun: false,
                acceptsCloudStorageStubs: accepts
            });

            expect(result).toEqual({ read: 1, ...expected });
            expect(kafkaClientV2.sendCloudEventMessageAsync).toHaveBeenCalledTimes(sends);
            expect(cursor.close).toHaveBeenCalled();
        });

        test('migrateWindowAsync stops reading when the abort flag is set and flushes what it already read', async () => {
            const abortFlag = { aborted: false };
            const docs = ['m1', 'm2', 'm3'].map((mongoId, i) =>
                historyDoc({ mongoId, uuid: `u${i}`, recorded: '2026-11-01T10:00:31.000Z' }));
            const cursor = {
                async *[Symbol.asyncIterator] () {
                    yield docs[0];
                    abortFlag.aborted = true;
                    yield docs[1];
                    yield docs[2];
                },
                close: jest.fn(async () => {})
            };
            const collection = { ...fakeCollection(), find: jest.fn(() => ({ batchSize: () => cursor })) };

            const result = await migrateWindowAsync({
                window: { start: new Date('2026-11-01T10:00:00Z'), end: new Date('2026-11-01T10:01:00Z') },
                resourceType: 'Composition',
                collection,
                historyKafkaProducer: producer,
                readBatchSize: 10,
                dryRun: false,
                abortFlag
            });

            expect(result.read).toBe(1);
            expect(result.produced).toBe(1);
            expect(cursor.close).toHaveBeenCalled();
        });

        test.each([
            ['Binary', true, { read: 1, produced: 1, deleted: 1, failed: 0 }, 1],
            ['Composition', false, { read: 1, produced: 0, deleted: 0, failed: 1 }, 0]
        ])(
            'moves a %s stub only when stubs are accepted (accepted: %s)',
            async (resourceType, acceptsCloudStorageStubs, expected, sends) => {
                const stub = Object.assign(
                    historyDoc({ mongoId: 'm1', uuid: 'u1', recorded: '2026-11-01T10:00:31.000Z' }),
                    { _ref: 'synthetic-file-id' }
                );
                stub.resource.resourceType = resourceType;
                const cursor = {
                    async *[Symbol.asyncIterator] () {
                        yield stub;
                    },
                    close: jest.fn(async () => {})
                };
                const collection = { ...fakeCollection(), find: jest.fn(() => ({ batchSize: () => cursor })) };
                const window = { start: new Date('2026-11-01T10:00:00Z'), end: new Date('2026-11-01T10:01:00Z') };

                const result = await migrateWindowAsync({
                    window,
                    resourceType,
                    collection,
                    historyKafkaProducer: producer,
                    readBatchSize: 10,
                    dryRun: false,
                    acceptsCloudStorageStubs
                });

                expect(result).toEqual(expected);
                expect(kafkaClientV2.sendCloudEventMessageAsync).toHaveBeenCalledTimes(sends);
                if (sends > 0) {
                    const { messages } = kafkaClientV2.sendCloudEventMessageAsync.mock.calls[0][0];
                    expect(messages.map((m) => m.key)).toEqual([`${resourceType}:u1`]);
                    expect(JSON.parse(messages[0].value).raw._ref).toBe('synthetic-file-id');
                } else {
                    expect(collection.deleteMany).not.toHaveBeenCalled();
                }
            }
        );

        test('a dry run counts the window and neither produces nor deletes', async () => {
            const collection = fakeCollection();
            const window = { start: new Date('2026-11-01T10:00:00Z'), end: new Date('2026-11-01T10:01:00Z') };

            const result = await migrateWindowAsync({
                window, resourceType: 'Composition', collection, historyKafkaProducer: producer, readBatchSize: 10, dryRun: true
            });

            expect(result.read).toBe(7);
            expect(collection.countDocuments).toHaveBeenCalledWith({
                'resource.meta.lastUpdated': { $gte: window.start, $lt: window.end }
            });
            expect(collection.deleteMany).not.toHaveBeenCalled();
            expect(kafkaClientV2.sendCloudEventMessageAsync).not.toHaveBeenCalled();
        });
    });

    describe('runWorkersAsync', () => {
        const windows = buildWindows(new Date('2026-11-01T00:00:00Z'), new Date('2026-11-01T00:10:00Z'));

        test('processes every window exactly once, with at most `workers` in flight', async () => {
            const seen = [];
            let inFlight = 0;
            let maxInFlight = 0;
            await runWorkersAsync({
                windows,
                workers: 3,
                abortFlag: { aborted: false },
                processWindowAsync: async (window) => {
                    inFlight++;
                    maxInFlight = Math.max(maxInFlight, inFlight);
                    await new Promise((resolve) => setImmediate(resolve));
                    seen.push(window.start.toISOString());
                    inFlight--;
                }
            });
            expect(seen.sort()).toEqual(windows.map((w) => w.start.toISOString()));
            expect(maxInFlight).toBe(3);
        });

        test('stops taking new windows after one fails and rethrows the error', async () => {
            const processWindowAsync = jest.fn(async (window) => {
                if (window === windows[1]) {
                    throw new Error('mongo down');
                }
            });
            const abortFlag = { aborted: false };

            await expect(runWorkersAsync({ windows, workers: 1, abortFlag, processWindowAsync })).rejects.toThrow('mongo down');
            expect(processWindowAsync).toHaveBeenCalledTimes(2);
            expect(abortFlag.aborted).toBe(true);
        });
    });
});
