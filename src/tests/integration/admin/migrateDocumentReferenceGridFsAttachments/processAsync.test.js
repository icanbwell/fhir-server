const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const { Admin, ObjectId } = require('mongodb');
const { AdminLogger } = require('../../../../admin/adminLogger');
const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { computeContentHashAsync } = require('../../../../utils/contentHash');
const { exitCodeOf } = require('../../../../admin/runners/migrateDocumentReferenceGridFsAttachmentsRunner');
const S = require('./gridFsMigrationSetup');

const BIG = 'A'.repeat(2000);
const uuidOf = (i) => `f2a3c1de-0000-4000-8000-00000000000${i}`;

describe('MigrateDocumentReferenceGridFsAttachmentsRunner processAsync', () => {
    let clients;
    let restoreFlags;
    beforeEach(async () => {
        await commonBeforeEach();
        await createTestRequest();
        clients = S.newClients();
        restoreFlags = S.enableDocumentReferenceFlags();
    });
    afterEach(async () => {
        jest.restoreAllMocks();
        restoreFlags();
        await commonAfterEach();
    });

    // n live documents and one history version of each, all with one GridFS attachment
    const seed = async (n) => {
        const ids = { live: [], history: [] };
        for (let i = 1; i <= n; i++) {
            const fileIds = { content: [await S.putGridFsFile(BIG)] };
            ids.live.push((await S.insertLive(S.buildDocument({ uuid: uuidOf(i), fileIds })))._id);
            ids.history.push((await S.insertHistory(S.buildDocument({ uuid: uuidOf(i), fileIds })))._id);
        }
        return ids;
    };
    const pending = async (kind) => {
        const db = kind === 'live' ? await S.mainDb() : await S.historyDb();
        const prefix = kind === 'live' ? '' : 'resource.';
        return db.collection(kind === 'live' ? S.LIVE : S.HISTORY)
            .countDocuments({ [`${prefix}content.attachment._file_id`]: { $exists: true } });
    };

    test.each([
        ['both (the default)', undefined, 0, 0],
        ['live', 'live', 0, 5],
        ['history', 'history', 5, 0]
    ])('collection %s migrates across several batches', async (_name, collection, liveLeft, historyLeft) => {
        await seed(5);
        const runner = S.buildRunner(clients, { collection });

        await runner.processAsync();

        expect(await pending('live')).toBe(liveLeft);
        expect(await pending('history')).toBe(historyLeft);
        expect(runner.documentsFailed).toBe(0);
    });

    test('count limits the documents of each collection that is walked', async () => {
        await seed(5);
        const runner = S.buildRunner(clients, { count: 2 });

        await runner.processAsync();

        expect(await pending('live')).toBe(3);
        expect(await pending('history')).toBe(3);
    });

    test('count 0 walks nothing', async () => {
        await seed(2);
        const runner = S.buildRunner(clients, { count: 0 });

        await runner.processAsync();

        expect(await pending('live')).toBe(2);
    });

    test('startId is exclusive and endId inclusive', async () => {
        const ids = await seed(5);
        const runner = S.buildRunner(clients, { collection: 'live', startId: String(ids.live[0]), endId: String(ids.live[3]) });

        await runner.processAsync();

        const left = (await (await S.mainDb()).collection(S.LIVE)
            .find({ 'content.attachment._file_id': { $exists: true } }).sort({ _id: 1 }).toArray()).map((d) => String(d._id));
        expect(left).toEqual([String(ids.live[0]), String(ids.live[4])]);
    });

    test.each([
        ['without ids', undefined],
        ['with ids', [uuidOf(1)]]
    ])('history versions in the old format are found too %s', async (_name, uuids) => {
        const fileId = await S.putGridFsFile(BIG);
        const old = await S.insertHistoryOldFormat(S.buildDocument({ uuid: uuidOf(1), fileIds: { content: [fileId] } }));
        const wrapped = await S.insertHistory(S.buildDocument({ uuid: uuidOf(1), fileIds: { content: [fileId] }, versionId: '2' }));
        const runner = S.buildRunner(clients, { collection: 'history', ...(uuids ? { uuids } : {}) });

        await runner.processAsync();

        const db = (await S.historyDb()).collection(S.HISTORY);
        expect(S.formsOf(await db.findOne({ _id: old._id })).content).toEqual(['cloud']);
        expect(S.formsOf((await db.findOne({ _id: wrapped._id })).resource).content).toEqual(['cloud']);
        expect(runner).toMatchObject({ documentsMigrated: 2, documentsFailed: 0 });
    });

    test('ids finds a history version in the old format alone and does not report it as unmatched', async () => {
        const fileId = await S.putGridFsFile(BIG);
        await S.insertHistoryOldFormat(S.buildDocument({ uuid: uuidOf(1), fileIds: { content: [fileId] } }));
        const runner = S.buildRunner(clients, { collection: 'history', uuids: [uuidOf(1)] });
        const errors = [];
        runner.adminLogger.logError = (message) => errors.push(message);

        await runner.processAsync();

        expect(errors.some((m) => m.includes('had nothing to migrate'))).toBe(false);
        expect(runner).toMatchObject({ documentsMigrated: 1, documentsFailed: 0 });
    });

    test('ids restricts both collections and reports the ones that matched nothing', async () => {
        await seed(3);
        const runner = S.buildRunner(clients, { uuids: [uuidOf(2), uuidOf(9)] });
        const errors = [];
        runner.adminLogger.logError = (message) => errors.push(message);

        await runner.processAsync();

        expect(await pending('live')).toBe(2);
        expect(await pending('history')).toBe(2);
        expect(errors.some((m) => m.includes(uuidOf(9)))).toBe(true);
    });

    test('a second run finds nothing to do', async () => {
        await seed(3);
        await S.buildRunner(clients).processAsync();
        const again = S.buildRunner(clients);

        await again.processAsync();

        expect(again.documentsMigrated).toBe(0);
        expect(Object.keys(clients.live.uploadedData)).toHaveLength(3);
    });

    test('a dry run writes nothing and counts what a real run would move', async () => {
        await seed(3);
        const runner = S.buildRunner(clients, { dryRun: true });

        await runner.processAsync();

        expect(await pending('live')).toBe(3);
        expect(clients.live.uploadedData).toEqual({});
        expect(runner).toMatchObject({ attachmentsAboveThreshold: 6, attachmentsBelowThreshold: 0, bytesMoved: 6 * BIG.length });
    });

    test.each([
        ['a document failed', true],
        ['every document migrated', false]
    ])('the closing lines %s: advice to run again without --startId is given only after a failure', async (_name, fails) => {
        await seed(2);
        if (fails) {
            jest.spyOn(clients.live, 'uploadAsync').mockRejectedValue(new Error('storage down'));
        }
        const errors = jest.spyOn(AdminLogger.prototype, 'logError');
        const infos = jest.spyOn(AdminLogger.prototype, 'logInfo');
        const runner = S.buildRunner(clients);

        await runner.processAsync();

        expect(errors.mock.calls.map((c) => c[0]).some((m) => m.includes('without --startId'))).toBe(fails);
        expect(infos.mock.calls.map((c) => c[0]).some((m) => m.includes('skipped: nothing to do 0, key collision 0'))).toBe(true);
    });

    test.each([
        ['the global flag', 'BASE64_FIELD_CLOUD_STORAGE_ENABLED'],
        ['the DocumentReference flag', 'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED']
    ])('refuses a real run when %s is off, but allows a dry run', async (_name, flag) => {
        await seed(2);
        process.env[flag] = '0';

        await expect(S.buildRunner(clients).processAsync()).rejects.toThrow('flags are off');
        expect(await pending('live')).toBe(2);
        expect(clients.live.uploadedData).toEqual({});

        const dry = S.buildRunner(clients, { dryRun: true });
        await dry.processAsync();
        expect(dry.documentsMigrated).toBe(4); // 2 live and 2 history documents
    });

    test.each([
        ['thresholdKB', { thresholdKB: NaN }],
        ['thresholdKB', { thresholdKB: -1 }],
        ['thresholdKB', { thresholdKB: undefined }],
        ['batchSize', { batchSize: 0 }],
        ['batchSize', { batchSize: 2.5 }],
        ['concurrency', { concurrency: -3 }],
        ['concurrency', { concurrency: NaN }],
        ['count', { count: NaN }],
        ['count', { count: -1 }],
        ['count', { count: 1.5 }]
    ])('rejects a %s that is not a usable number', (name, overrides) => {
        expect(() => S.buildRunner(clients, overrides)).toThrow(`Invalid ${name}`);
    });

    test('accepts a thresholdKB of 0, which sends every attachment to the bucket', () => {
        expect(() => S.buildRunner(clients, { thresholdKB: 0 })).not.toThrow();
    });

    test('accepts a count of 0, which migrates nothing', () => {
        expect(() => S.buildRunner(clients, { count: 0 })).not.toThrow();
    });

    test('walks the history on the main client when the history config has no connection of its own', async () => {
        await seed(2);
        const runner = S.buildRunner(clients);
        const manager = runner.mongoDatabaseManager;
        const historyConfig = await manager.getResourceHistoryConfigAsync();
        jest.spyOn(manager, 'getResourceHistoryConfigAsync').mockResolvedValue({ db_name: historyConfig.db_name });
        const createClient = jest.spyOn(manager, 'createClientAsync');

        await runner.processAsync();

        expect(await pending('history')).toBe(0);
        expect(createClient).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['startId', { startId: '65f1a2b3c4d5e6f708192a3b' }],
        ['endId', { endId: '65f1a2b3c4d5e6f708192a3b' }],
        ['startId', { startId: '65f1a2b3c4d5e6f708192a3b', collection: 'both' }]
    ])('rejects %s without a single collection', (_name, overrides) => {
        expect(() => S.buildRunner(clients, overrides)).toThrow('--collection live or --collection history');
    });

    test('every batch line says how to resume after it', async () => {
        const ids = await seed(2);
        const runner = S.buildRunner(clients, { collection: 'live', batchSize: 2 });
        const lines = [];
        runner.adminLogger.logInfo = (message) => lines.push(message);

        await runner.processAsync();

        const batchLine = lines.find((m) => m.startsWith('Processed live batch'));
        expect(batchLine).toContain(`To resume after this batch: --collection live --startId ${ids.live[1]}`);
        expect(batchLine).toContain(`--collection,live,--startId,${ids.live[1]}`);
    });

    test.each([
        ['startId', { startId: '' }],
        ['startId', { startId: '  ' }],
        ['endId', { endId: '' }],
        ['fromDate', { fromDate: '' }],
        ['toDate', { toDate: '' }],
        ['collection', { collection: '' }],
        ['ids', { uuids: [] }]
    ])('rejects an empty %s instead of reading it as no filter', (name, overrides) => {
        expect(() => S.buildRunner(clients, overrides)).toThrow(/^Empty /);
    });

    test('the resume line of a dry run keeps the dry run, the range, the ids and the threshold', async () => {
        const ids = await seed(2);
        const runner = S.buildRunner(clients, {
            collection: 'live', batchSize: 2, concurrency: 1, thresholdKB: 7, dryRun: true,
            endId: String(ids.live[1]), uuids: [uuidOf(1), uuidOf(2)], count: 5
        });
        const lines = [];
        runner.adminLogger.logInfo = (message) => lines.push(message);

        await runner.processAsync();

        const batchLine = lines.find((m) => m.startsWith('Processed live batch'));
        const tail = [
            '--collection', 'live', '--startId', String(ids.live[1]), '--endId', String(ids.live[1]),
            '--ids', `${uuidOf(1)},${uuidOf(2)}`, '--dryRun', '--thresholdKB', '7', '--batchSize', '2', '--concurrency', '1'
        ];
        expect(batchLine).toContain(`To resume after this batch: ${tail.join(' ')} `);
        expect(batchLine).toContain(`(Action form: ${tail.join(',')})`);
        expect(batchLine).not.toContain('--count');
    });

    test('the resume line of a real run does not carry --dryRun', async () => {
        await seed(2);
        const runner = S.buildRunner(clients, { collection: 'live', batchSize: 2 });
        const lines = [];
        runner.adminLogger.logInfo = (message) => lines.push(message);

        await runner.processAsync();

        expect(lines.find((m) => m.startsWith('Processed live batch'))).not.toContain('--dryRun');
    });

    test('keeps the Mongo session alive while a batch is processed', async () => {
        await seed(2);
        const runner = S.buildRunner(clients, { collection: 'live', batchSize: 2 });
        runner.SESSION_REFRESH_INTERVAL_MS = 20;
        const realProcessRecord = runner.processRecordAsync.bind(runner);
        jest.spyOn(runner, 'processRecordAsync').mockImplementation(async (...args) => {
            await new Promise((resolve) => setTimeout(resolve, 200));
            return realProcessRecord(...args);
        });
        const command = jest.spyOn(Admin.prototype, 'command');

        await runner.processAsync();

        expect(command.mock.calls.filter(([c]) => c && c.refreshSessions).length).toBeGreaterThan(0);
        expect(await pending('live')).toBe(0);
    });

    test('returns the counts that decide the exit code: a clean run is 0', async () => {
        await seed(1);
        const runner = S.buildRunner(clients, { collection: 'live' });
        const errors = [];
        runner.adminLogger.logError = (message) => errors.push(message);

        const result = await runner.processAsync();

        expect(errors.some((m) => m.includes('stay as they are'))).toBe(false);
        expect(result).toEqual({ documentsFailed: 0, documentsSkippedKeyCollision: 0, documentsTooLarge: 0 });
        expect(exitCodeOf(result)).toBe(0);
    });

    test('a key collision is in the result and the exit code stays 0', async () => {
        await seed(1);
        const hash = await computeContentHashAsync(BIG);
        const key = `DocumentReference_4_0_0/${uuidOf(1)}/${hash}/${new Date('2024-01-01T00:00:00Z').getTime()}`;
        await clients.live.uploadAsync({ filePath: key, data: Buffer.from('other bytes') });
        const runner = S.buildRunner(clients, { collection: 'live' });
        const errors = [];
        runner.adminLogger.logError = (message) => errors.push(message);

        const result = await runner.processAsync();

        expect(result).toMatchObject({ documentsFailed: 0, documentsSkippedKeyCollision: 1, documentsTooLarge: 0 });
        expect(exitCodeOf(result)).toBe(0);
        expect(errors.some((m) => m.includes('1 documents or attachments stay as they are'))).toBe(true);
    });

    test('looks for every DocumentReference attachment path that the server reads from its configuration', () => {
        const configured = require('../../../../dataLayer/base64DataResources.json').DocumentReference.map((r) => r.dataPath);
        const nest = (segments, leaf) => {
            if (segments.length === 0) {
                return leaf;
            }
            return segments[0] === '[]' ? [nest(segments.slice(1), leaf)] : { [segments[0]]: nest(segments.slice(1), leaf) };
        };
        const runner = S.buildRunner(clients);
        const query = JSON.stringify(runner._buildQuery('live'));

        for (const dataPath of configured) {
            // '/content/[]/attachment/data' is the attachment at content.0.attachment
            const segments = dataPath.split('/').slice(1, -1);
            const document = nest(segments, { _file_id: 'x' });
            expect(runner._attachmentsOf(document, '').map((a) => a.path)).toEqual([segments.map((s) => (s === '[]' ? '0' : s)).join('.')]);
            expect(query).toContain(`${segments.filter((s) => s !== '[]').join('.')}._file_id`);
        }
    });

    test.each([
        ['startId is later than fromDate: startId wins', '2024-06-01T00:00:00Z', '2024-01-01', '2024-06-01T00:00:00.000Z'],
        ['fromDate is later than startId: fromDate wins', '2024-01-01T00:00:00Z', '2024-06-01', '2024-06-01T00:00:00.000Z']
    ])('%s', (_name, startTime, fromDate, expectedTime) => {
        const startId = ObjectId.createFromTime(Math.floor(new Date(startTime).getTime() / 1000)).toHexString();
        const runner = S.buildRunner(clients, { collection: 'live', startId, fromDate });

        const filter = runner._buildQuery('live')._id;

        expect(filter.$gt.getTimestamp().toISOString()).toBe(expectedTime);
    });

    describe('history that is read from ClickHouse', () => {
        const readFromClickHouse = (runner, listed) => {
            jest.spyOn(runner.configManager, 'kafkaV2EnableEvents', 'get').mockReturnValue(true);
            jest.spyOn(runner.configManager, 'resourceHistoryKafkaResources', 'get').mockReturnValue(listed);
        };

        test.each([
            ['a real history run', { collection: 'history' }],
            ['a real run of both', { collection: 'both' }]
        ])('refuses %s', async (_name, overrides) => {
            await seed(1);
            const runner = S.buildRunner(clients, overrides);
            readFromClickHouse(runner, ['Observation', 'DocumentReference']);

            await expect(runner.processAsync()).rejects.toThrow('read from ClickHouse');

            expect(await pending('live')).toBe(1);
            expect(await pending('history')).toBe(1);
        });

        test('still migrates the live collection', async () => {
            await seed(1);
            const runner = S.buildRunner(clients, { collection: 'live' });
            readFromClickHouse(runner, ['DocumentReference']);

            await runner.processAsync();

            expect(await pending('live')).toBe(0);
        });

        test('a dry run warns and goes on', async () => {
            await seed(1);
            const runner = S.buildRunner(clients, { collection: 'history', dryRun: true });
            readFromClickHouse(runner, ['DocumentReference']);
            const errors = [];
            runner.adminLogger.logError = (message) => errors.push(message);

            await runner.processAsync();

            expect(errors.some((m) => m.includes('read from ClickHouse'))).toBe(true);
            expect(runner.documentsMigrated).toBe(1);
        });

        test('does not refuse when DocumentReference is not in the list', async () => {
            await seed(1);
            const runner = S.buildRunner(clients, { collection: 'history' });
            readFromClickHouse(runner, ['Observation']);

            await runner.processAsync();

            expect(await pending('history')).toBe(0);
        });
    });

    test.each([
        ['collection', { collection: 'both-ish' }],
        ['startId', { startId: 'not-an-id' }],
        ['endId', { endId: 'not-an-id' }],
        ['ids', { uuids: ['not-a-uuid'] }],
        ['fromDate', { fromDate: 'yesterday-ish' }]
    ])('rejects an invalid %s', (_name, overrides) => {
        expect(() => S.buildRunner(clients, overrides)).toThrow();
    });
});
