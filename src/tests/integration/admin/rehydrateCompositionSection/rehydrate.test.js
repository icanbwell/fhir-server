const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');

const { commonBeforeEach, commonAfterEach, createTestRequest, getTestContainer } = require('../../common');
const { RehydrateCompositionSectionRunner } = require('../../../../admin/runners/rehydrateCompositionSectionRunner');
const { AdminLogger } = require('../../../../admin/adminLogger');
const { MockS3Client } = require('../../export/mocks/s3Client');
const { computeContentHashAsync } = require('../../../../utils/contentHash');
const { canonicalStringify } = require('../../../../dataLayer/leafCodec');

const LAST_UPDATED = new Date('2024-01-01T00:00:00Z');
const UUID_OFFLOADED = '11111111-1111-4111-8111-111111111111';
const UUID_INLINE = '22222222-2222-4222-8222-222222222222';
const UUID_MISSING = '33333333-3333-4333-8333-333333333333';
const UUID_HUGE = '44444444-4444-4444-8444-444444444444';

const SECTION = [{ title: 'Synthetic section', entry: [{ reference: 'Condition/1' }] }];

describe('RehydrateCompositionSectionRunner', () => {
    let collection;
    let s3;

    beforeEach(async () => {
        await commonBeforeEach();
        await createTestRequest();
        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        collection = db.collection('Composition_4_0_0');
        s3 = new MockS3Client({ bucketName: 'test-bucket', region: 'us-east-1' });
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    const liveKey = (uuid) => `Composition_4_0_0/${uuid}/${LAST_UPDATED.getTime()}`;

    const insertOffloaded = async (uuid, { upload = true, rawSize = 1, section = SECTION } = {}) => {
        const content = canonicalStringify(section);
        if (upload) {
            await s3.uploadAsync({ filePath: liveKey(uuid), data: Buffer.from(content, 'utf8') });
        }
        await collection.insertOne({
            _uuid: uuid, id: uuid, resourceType: 'Composition', status: 'final',
            meta: { versionId: '1', lastUpdated: LAST_UPDATED },
            _blobMeta: { hash: await computeContentHashAsync(content), rawSize, lastUpdated: LAST_UPDATED }
        });
    };

    const buildRunner = (overrides = {}) => {
        const container = getTestContainer();
        return new RehydrateCompositionSectionRunner({
            mongoDatabaseManager: container.mongoDatabaseManager,
            adminLogger: new AdminLogger(),
            batchSize: 10,
            concurrency: 2,
            base64FieldCloudStorageClient: s3,
            configManager: container.configManager,
            ...overrides
        });
    };

    test('is a dry run by default and writes nothing', async () => {
        await insertOffloaded(UUID_OFFLOADED);
        const runner = buildRunner();

        await runner.processAsync();

        const stored = await collection.findOne({ _uuid: UUID_OFFLOADED });
        expect(stored.section).toBeUndefined();
        expect(stored._blobMeta).toBeDefined();
        expect(s3.uploadedData[liveKey(UUID_OFFLOADED)]).toBeDefined();
        expect(runner.documentsRehydrated).toBe(1);
    });

    test('moves the section back inline, clears the sidecar and removes the live object', async () => {
        await insertOffloaded(UUID_OFFLOADED);
        await collection.insertOne({
            _uuid: UUID_INLINE, id: UUID_INLINE, resourceType: 'Composition', status: 'final',
            meta: { versionId: '1', lastUpdated: LAST_UPDATED }, section: SECTION
        });
        const runner = buildRunner({ dryRun: false });

        await runner.processAsync();

        const stored = await collection.findOne({ _uuid: UUID_OFFLOADED });
        expect(stored.section).toStrictEqual(SECTION);
        expect(stored._blobMeta).toBeUndefined();
        expect(stored.meta.versionId).toBe('1');
        expect(Object.keys(s3.uploadedData)).toHaveLength(0);
        expect(await collection.findOne({ _uuid: UUID_INLINE })).toMatchObject({ section: SECTION });
        expect(runner.documentsRehydrated).toBe(1);
    });

    test('running it again finds nothing left to do', async () => {
        await insertOffloaded(UUID_OFFLOADED);
        await buildRunner({ dryRun: false }).processAsync();
        const second = buildRunner({ dryRun: false });

        await second.processAsync();

        expect(second.documentsRehydrated).toBe(0);
        expect(second.documentsFailed).toBe(0);
    });

    test.each([
        ['a section too large to move inline', UUID_HUGE, { rawSize: 16 * 1024 }, 'documentsSkippedTooLarge'],
        ['an object missing in cloud storage', UUID_MISSING, { upload: false }, 'documentsSkippedMissingObject']
    ])('skips and reports %s, leaving the document as it is', async (_name, uuid, options, counter) => {
        await insertOffloaded(uuid, options);
        const runner = buildRunner({ dryRun: false });

        await runner.processAsync();

        expect(runner[counter]).toBe(1);
        expect(runner.documentsRehydrated).toBe(0);
        const stored = await collection.findOne({ _uuid: uuid });
        expect(stored.section).toBeUndefined();
        expect(stored._blobMeta).toBeDefined();
    });

    test('leaves a document that was written after it was read', async () => {
        await insertOffloaded(UUID_OFFLOADED);
        const runner = buildRunner({ dryRun: false });
        const read = await collection.findOne({ _uuid: UUID_OFFLOADED });
        await collection.updateOne({ _uuid: UUID_OFFLOADED }, { $set: { 'meta.versionId': '2' } });

        await runner.processRecordAsync(read, collection);

        expect(runner.documentsSkippedChanged).toBe(1);
        expect((await collection.findOne({ _uuid: UUID_OFFLOADED }))._blobMeta).toBeDefined();
        expect(s3.uploadedData[liveKey(UUID_OFFLOADED)]).toBeDefined();
    });

    test('--ids restricts the run to the given documents', async () => {
        await insertOffloaded(UUID_OFFLOADED);
        await insertOffloaded(UUID_MISSING);
        const runner = buildRunner({ dryRun: false, uuids: [UUID_OFFLOADED] });

        await runner.processAsync();

        expect(runner.documentsRehydrated).toBe(1);
        expect((await collection.findOne({ _uuid: UUID_MISSING }))._blobMeta).toBeDefined();
    });
});
