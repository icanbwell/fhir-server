const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { computeContentHashAsync } = require('../../../../utils/contentHash');
const S = require('./gridFsMigrationSetup');

const BIG = 'A'.repeat(2000);
const SMALL = 'b'.repeat(500);
const UUID = 'f2a3c1de-0000-4000-8000-000000000001';

describe('MigrateDocumentReferenceGridFsAttachmentsRunner processRecordAsync', () => {
    let clients;
    beforeEach(async () => {
        await commonBeforeEach();
        await createTestRequest();
        clients = S.newClients();
    });
    afterEach(async () => {
        await commonAfterEach();
    });

    const liveDocumentWith = async (datas) => {
        const fileIds = {};
        for (const [group, list] of Object.entries(datas)) {
            fileIds[group] = [];
            for (const data of list) {
                fileIds[group].push(await S.putGridFsFile(data));
            }
        }
        return S.insertLive(S.buildDocument({ uuid: UUID, fileIds }));
    };

    const stored = async (id) => (await S.mainDb()).collection(S.LIVE).findOne({ _id: id });

    describe('live documents', () => {
        test('moves a big attachment to the bucket and a small one inline on every path', async () => {
            const doc = await liveDocumentWith({ content: [BIG, SMALL], extension: [BIG, SMALL], modifierExtension: [BIG, SMALL] });
            const filesBefore = await S.gridFsFileCount();
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(doc, await S.livePass(runner));

            const after = await stored(doc._id);
            expect(S.formsOf(after)).toEqual(Object.fromEntries(S.GROUPS.map((g) => [g, ['cloud', 'inline']])));
            expect(after.meta.versionId).toBe('1');
            expect(after.content[0].attachment._file_id).toBeUndefined();
            expect(after.content[1].attachment.data).toBe(SMALL);
            const hash = await computeContentHashAsync(BIG);
            // the stored key format: objects already in the bucket are found only under exactly this string
            expect(Object.keys(clients.live.uploadedData)).toEqual([`DocumentReference_4_0_0/${UUID}/${hash}/${new Date('2024-01-01T00:00:00Z').getTime()}`]);
            expect(after.content[0].attachment._blobMeta).toEqual({
                hash, rawSize: Math.ceil(BIG.length / 1024), lastUpdated: doc.meta.lastUpdated
            });
            expect(await S.gridFsFileCount()).toBe(filesBefore);
            expect(runner).toMatchObject({ documentsMigrated: 1, attachmentsToCloudStorage: 3, attachmentsInlined: 3, documentsFailed: 0 });
        });

        test.each([
            ['at the threshold stays inline', 1024, 'inline'],
            ['one byte over goes to the bucket', 1025, 'cloud']
        ])('an attachment %s', async (_name, length, form) => {
            const doc = await liveDocumentWith({ content: ['c'.repeat(length)] });
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(doc, await S.livePass(runner));

            expect(S.formsOf(await stored(doc._id)).content).toEqual([form]);
        });

        test.each([
            ['an attachment that already has no _file_id', async () => {
                const doc = await liveDocumentWith({ content: [SMALL] });
                const migrated = S.buildRunner(clients);
                await migrated.processRecordAsync(doc, await S.livePass(migrated));
                return stored(doc._id);
            }, 'documentsSkippedNothingToDo'],
            ['_file_id next to a _blobMeta', async () => {
                const doc = await liveDocumentWith({ content: [BIG] });
                await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: doc._id }, {
                    $set: { 'content.0.attachment._blobMeta': { hash: 'h', rawSize: 2, lastUpdated: new Date() } }
                });
                return stored(doc._id);
            }, 'attachmentsSkippedMixed']
        ])('leaves %s untouched', async (_name, arrange, counter) => {
            const doc = await arrange();
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(doc, await S.livePass(runner));

            expect(await stored(doc._id)).toEqual(doc);
            expect(runner[counter]).toBe(1);
            expect(clients.live.uploadedData).toEqual({});
        });

        test('leaves an attachment with _file_id next to a _blobMeta and migrates the others', async () => {
            const doc = await liveDocumentWith({ content: [BIG, SMALL] });
            await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: doc._id }, {
                $set: { 'content.0.attachment._blobMeta': { hash: 'h', rawSize: 2, lastUpdated: new Date() } }
            });
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(await stored(doc._id), await S.livePass(runner));

            const after = await stored(doc._id);
            expect(S.formsOf(after).content).toEqual(['_file_id+_blobMeta', 'inline']);
            expect(runner.attachmentsSkippedMixed).toBe(1);
            expect(runner.documentsMigrated).toBe(1);
        });

        test.each([[null], ['']])('removes the empty _file_id %p of an attachment and migrates the others', async (emptyFileId) => {
            const doc = await liveDocumentWith({ content: [BIG] });
            await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: doc._id }, {
                $push: { content: { attachment: { contentType: 'application/pdf', data: SMALL, _file_id: emptyFileId } } }
            });
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(await stored(doc._id), await S.livePass(runner));

            const after = await stored(doc._id);
            expect(after.content[0].attachment._file_id).toBeUndefined();
            expect(after.content[0].attachment._blobMeta).toBeDefined();
            expect(after.content[1].attachment).toEqual({ contentType: 'application/pdf', data: SMALL });
            expect(runner).toMatchObject({ documentsMigrated: 1, attachmentsSkippedMixed: 0, attachmentsEmptyFileIdRemoved: 1, documentsFailed: 0 });
        });

        describe('an empty _file_id (null, empty string, false)', () => {
            const documentWithEmptyFileIds = async (emptyFileId) => {
                const doc = await S.insertLive(S.buildDocument({ uuid: UUID, fileIds: { content: [emptyFileId], extension: [emptyFileId] } }));
                // the first attachment holds its data, the second none: both forms occur
                await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: doc._id }, { $set: { 'content.0.attachment.data': SMALL } });
                return stored(doc._id);
            };

            test.each([[null], [''], [false]])('removes the key %p and changes nothing else', async (emptyFileId) => {
                const doc = await documentWithEmptyFileIds(emptyFileId);
                const runner = S.buildRunner(clients);

                await runner.processRecordAsync(doc, await S.livePass(runner));

                const after = await stored(doc._id);
                expect(after.content[0].attachment).toEqual({ contentType: 'application/pdf', data: SMALL });
                expect(after.extension[0].valueAttachment).toEqual({ contentType: 'application/pdf' });
                expect(after.meta).toEqual(doc.meta);
                expect(clients.live.uploadedData).toEqual({});
                expect(runner).toMatchObject({
                    attachmentsEmptyFileIdRemoved: 2, documentsSkippedNothingToDo: 0, documentsMigrated: 0, attachmentsSkippedMixed: 0, documentsFailed: 0
                });
            });

            test('a second run finds nothing to do', async () => {
                const doc = await documentWithEmptyFileIds(null);
                const first = S.buildRunner(clients);
                await first.processRecordAsync(doc, await S.livePass(first));
                const runner = S.buildRunner(clients);

                await runner.processRecordAsync(await stored(doc._id), await S.livePass(runner));

                expect(runner).toMatchObject({ documentsSkippedNothingToDo: 1, attachmentsEmptyFileIdRemoved: 0 });
            });

            test('a dry run counts the keys and removes nothing', async () => {
                const doc = await documentWithEmptyFileIds('');
                const runner = S.buildRunner(clients, { dryRun: true });

                await runner.processRecordAsync(doc, await S.livePass(runner));

                expect(await stored(doc._id)).toEqual(doc);
                expect(runner).toMatchObject({ attachmentsEmptyFileIdRemoved: 2, documentsMigrated: 0 });
            });

            test('removes the key of a modifierExtension attachment', async () => {
                const doc = await S.insertLive(S.buildDocument({ uuid: UUID, fileIds: { modifierExtension: [null] } }));
                const runner = S.buildRunner(clients);

                await runner.processRecordAsync(doc, await S.livePass(runner));

                expect((await stored(doc._id)).modifierExtension[0].valueAttachment).toEqual({ contentType: 'application/pdf' });
                expect(runner).toMatchObject({ attachmentsEmptyFileIdRemoved: 1, documentsFailed: 0 });
            });

            test('keeps the empty key of a document whose pointer is left as it is', async () => {
                const fileId = await S.putGridFsFile(BIG);
                const doc = await S.insertLive(S.buildDocument({ uuid: UUID, fileIds: { content: [fileId, null] } }));
                await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: doc._id }, { $set: { 'content.0.attachment.data': SMALL } });
                const before = await stored(doc._id);
                const runner = S.buildRunner(clients);

                await runner.processRecordAsync(before, await S.livePass(runner));

                expect(await stored(doc._id)).toEqual(before);
                expect(runner).toMatchObject({ attachmentsSkippedMixed: 1, attachmentsEmptyFileIdRemoved: 0 });
            });

            test('does not remove a value that became a pointer after the document was read', async () => {
                const doc = await S.insertLive(S.buildDocument({ uuid: UUID, fileIds: { content: [null] } }));
                const fileId = await S.putGridFsFile(BIG);
                await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: doc._id }, { $set: { 'content.0.attachment._file_id': fileId } });
                const runner = S.buildRunner(clients);

                await runner.processRecordAsync(doc, await S.livePass(runner));

                const after = await stored(doc._id);
                expect(after.content[0].attachment._file_id).toBeUndefined();
                expect(after.content[0].attachment._blobMeta).toBeDefined();
                expect(runner).toMatchObject({
                    documentsVersionConflictRetries: 1, attachmentsToCloudStorage: 1, attachmentsEmptyFileIdRemoved: 0, documentsFailed: 0
                });
            });

            test('removes the key of a document that has no meta', async () => {
                const inserted = await S.insertLive(S.buildDocument({ uuid: UUID, fileIds: { content: [null] } }));
                await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: inserted._id }, { $unset: { meta: '' } });
                const doc = await stored(inserted._id);
                const runner = S.buildRunner(clients);

                await runner.processRecordAsync(doc, await S.livePass(runner));

                const after = await stored(doc._id);
                expect(after.content[0].attachment).toEqual({ contentType: 'application/pdf' });
                expect(after.meta).toBeUndefined();
                expect(runner).toMatchObject({ attachmentsEmptyFileIdRemoved: 1, documentsFailed: 0 });
            });

            test('a dry run counts a pointer and an empty key of one document and writes nothing', async () => {
                const doc = await liveDocumentWith({ content: [BIG] });
                await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: doc._id }, {
                    $push: { content: { attachment: { contentType: 'application/pdf', _file_id: null } } }
                });
                const before = await stored(doc._id);
                const runner = S.buildRunner(clients, { dryRun: true });

                await runner.processRecordAsync(before, await S.livePass(runner));

                expect(await stored(doc._id)).toEqual(before);
                expect(clients.live.uploadedData).toEqual({});
                expect(runner).toMatchObject({
                    documentsMigrated: 1, attachmentsAboveThreshold: 1, attachmentsEmptyFileIdRemoved: 1, documentsFailed: 0
                });
            });

            test('reads the document again when it changed after it was read', async () => {
                const doc = await documentWithEmptyFileIds(null);
                await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: doc._id }, { $set: { 'meta.versionId': '2' } });
                const runner = S.buildRunner(clients);

                await runner.processRecordAsync(doc, await S.livePass(runner));

                const after = await stored(doc._id);
                expect(after.content[0].attachment._file_id).toBeUndefined();
                expect(after.meta.versionId).toBe('2');
                expect(runner).toMatchObject({ documentsVersionConflictRetries: 1, attachmentsEmptyFileIdRemoved: 2, documentsFailed: 0 });
            });
        });

        test('leaves an attachment whose GridFS file is missing and migrates the others', async () => {
            const doc = await liveDocumentWith({ content: [BIG] });
            const missing = '65f1a2b3c4d5e6f708192a3b';
            await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: doc._id }, {
                $push: { content: { attachment: { contentType: 'application/pdf', _file_id: missing } } }
            });
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(await stored(doc._id), await S.livePass(runner));

            const after = await stored(doc._id);
            expect(S.formsOf(after).content).toEqual(['cloud', 'gridfs']);
            expect(after.content[1].attachment._file_id).toBe(missing);
            expect(runner.attachmentsGridFsMissing).toBe(1);
        });

        test('never overwrites an object with other bytes at the key', async () => {
            const doc = await liveDocumentWith({ content: [BIG] });
            const hash = await computeContentHashAsync(BIG);
            const key = `DocumentReference_4_0_0/${UUID}/${hash}/${new Date('2024-01-01T00:00:00Z').getTime()}`;
            await clients.live.uploadAsync({ filePath: key, data: Buffer.from('other bytes') });
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(doc, await S.livePass(runner));

            expect(await stored(doc._id)).toEqual(doc);
            expect(clients.live.uploadedData[key]).toBe('other bytes');
            expect(runner.documentsSkippedKeyCollision).toBe(1);
        });

        test.each([
            ['the same bytes', BIG],
            ['other bytes', 'other bytes']
        ])('an existing object that cannot be read (%s) is a failure, not a key collision', async (_name, existingBytes) => {
            const doc = await liveDocumentWith({ content: [BIG] });
            const hash = await computeContentHashAsync(BIG);
            const key = `DocumentReference_4_0_0/${UUID}/${hash}/${new Date('2024-01-01T00:00:00Z').getTime()}`;
            await clients.live.uploadAsync({ filePath: key, data: Buffer.from(existingBytes) });
            jest.spyOn(clients.live, 'downloadAsync').mockRejectedValue(new Error('read timed out'));
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(doc, await S.livePass(runner));

            expect(await stored(doc._id)).toEqual(doc);
            expect(clients.live.uploadedData[key]).toBe(existingBytes);
            expect(runner).toMatchObject({ documentsFailed: 1, documentsSkippedKeyCollision: 0, documentsMigrated: 0 });
        });

        test('resumes over an object with the same bytes left by an interrupted run', async () => {
            const doc = await liveDocumentWith({ content: [BIG] });
            const hash = await computeContentHashAsync(BIG);
            const key = `DocumentReference_4_0_0/${UUID}/${hash}/${new Date('2024-01-01T00:00:00Z').getTime()}`;
            await clients.live.uploadAsync({ filePath: key, data: Buffer.from(BIG) });
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(doc, await S.livePass(runner));

            expect(S.formsOf(await stored(doc._id)).content).toEqual(['cloud']);
            expect(runner.documentsMigrated).toBe(1);
        });

        test('after losing a version conflict deletes its own upload, reads the document again and migrates it', async () => {
            const doc = await liveDocumentWith({ content: [BIG] });
            await (await S.mainDb()).collection(S.LIVE).updateOne({ _id: doc._id }, {
                $set: { 'meta.versionId': '2', status: 'superseded' }
            });
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(doc, await S.livePass(runner));

            const after = await stored(doc._id);
            expect(after.status).toBe('superseded');
            expect(S.formsOf(after).content).toEqual(['cloud']);
            expect(runner).toMatchObject({ documentsVersionConflictRetries: 1, orphanCleanups: 1, documentsMigrated: 1 });
            expect(Object.keys(clients.live.uploadedData)).toHaveLength(1);
        });

        test('a failed write keeps the live object it uploaded, because the write may have been applied', async () => {
            const doc = await liveDocumentWith({ content: [BIG] });
            const runner = S.buildRunner(clients);
            const ctx = await S.livePass(runner);
            jest.spyOn(ctx.collection, 'updateOne').mockRejectedValue(new Error('write failed'));

            await runner.processRecordAsync(doc, ctx);

            expect(Object.keys(clients.live.uploadedData)).toHaveLength(1);
            expect(await stored(doc._id)).toEqual(doc);
            expect(runner).toMatchObject({ documentsFailed: 1, documentsMigrated: 0, orphanCleanups: 0 });
        });

        test('a stale read after a write error does not lead to deleting the object', async () => {
            const doc = await liveDocumentWith({ content: [BIG] });
            const runner = S.buildRunner(clients);
            const ctx = await S.livePass(runner);
            const realUpdateOne = ctx.collection.updateOne.bind(ctx.collection);
            jest.spyOn(ctx.collection, 'updateOne').mockImplementation(async (...args) => {
                await realUpdateOne(...args);
                throw new Error('acknowledgement lost');
            });
            jest.spyOn(ctx.collection, 'findOne').mockResolvedValue(doc);

            await runner.processRecordAsync(doc, ctx);

            expect(Object.keys(clients.live.uploadedData)).toHaveLength(1);
            expect(S.formsOf(await stored(doc._id)).content).toEqual(['cloud']);
            expect(runner).toMatchObject({ documentsFailed: 1, orphanCleanups: 0 });
        });

        test('after losing the write to another run that uses the same object, keeps that object', async () => {
            const doc = await liveDocumentWith({ content: [BIG] });
            const runner = S.buildRunner(clients);
            const ctx = await S.livePass(runner);
            const hash = await computeContentHashAsync(BIG);
            const realUpdateOne = ctx.collection.updateOne.bind(ctx.collection);
            let first = true;
            jest.spyOn(ctx.collection, 'updateOne').mockImplementation(async (...args) => {
                if (first) {
                    first = false;
                    // the other run: same bytes, same key, its write lands first
                    await realUpdateOne({ _id: doc._id }, {
                        $set: { 'content.0.attachment._blobMeta': { hash, rawSize: Math.ceil(BIG.length / 1024), lastUpdated: doc.meta.lastUpdated } },
                        $unset: { 'content.0.attachment._file_id': '' }
                    });
                }
                return realUpdateOne(...args);
            });

            await runner.processRecordAsync(doc, ctx);

            expect(Object.keys(clients.live.uploadedData)).toHaveLength(1);
            expect(runner).toMatchObject({ orphanCleanups: 0, documentsFailed: 0 });
        });

        test('a write that was applied but reported an error keeps the live object and counts the document as migrated', async () => {
            const doc = await liveDocumentWith({ content: [BIG, SMALL] });
            const runner = S.buildRunner(clients);
            const ctx = await S.livePass(runner);
            const realUpdateOne = ctx.collection.updateOne.bind(ctx.collection);
            jest.spyOn(ctx.collection, 'updateOne').mockImplementation(async (...args) => {
                await realUpdateOne(...args);
                throw new Error('acknowledgement lost');
            });

            await runner.processRecordAsync(doc, ctx);

            const after = await stored(doc._id);
            expect(S.formsOf(after).content).toEqual(['cloud', 'inline']);
            expect(Object.keys(clients.live.uploadedData)).toHaveLength(1);
            expect(runner).toMatchObject({ documentsMigrated: 1, documentsFailed: 0, orphanCleanups: 0, attachmentsToCloudStorage: 1, attachmentsInlined: 1 });
        });

        test('a write error with an unreadable document keeps the live object and counts a failure', async () => {
            const doc = await liveDocumentWith({ content: [BIG] });
            const runner = S.buildRunner(clients);
            const ctx = await S.livePass(runner);
            const realUpdateOne = ctx.collection.updateOne.bind(ctx.collection);
            jest.spyOn(ctx.collection, 'updateOne').mockImplementation(async (...args) => {
                await realUpdateOne(...args);
                throw new Error('acknowledgement lost');
            });
            jest.spyOn(ctx.collection, 'findOne').mockRejectedValue(new Error('read failed'));

            await runner.processRecordAsync(doc, ctx);

            expect(Object.keys(clients.live.uploadedData)).toHaveLength(1);
            expect(runner).toMatchObject({ documentsFailed: 1, documentsMigrated: 0, orphanCleanups: 0 });
        });

        test('does not write a document that would pass 16 MB with its inline attachments', async () => {
            const doc = await liveDocumentWith({ content: ['x'.repeat(6 * 1024 * 1024), 'y'.repeat(6 * 1024 * 1024), 'z'.repeat(6 * 1024 * 1024)] });
            const runner = S.buildRunner(clients, { thresholdKB: 20 * 1024 });

            await runner.processRecordAsync(doc, await S.livePass(runner));

            expect(await stored(doc._id)).toEqual(doc);
            expect(clients.live.uploadedData).toEqual({});
            expect(runner.documentsTooLarge).toBe(1);
        });

        test('a dry run reports a document that would pass 16 MB and does not count it as migrated', async () => {
            const doc = await liveDocumentWith({ content: ['x'.repeat(6 * 1024 * 1024), 'y'.repeat(6 * 1024 * 1024), 'z'.repeat(6 * 1024 * 1024)] });
            const runner = S.buildRunner(clients, { thresholdKB: 20 * 1024, dryRun: true });

            await runner.processRecordAsync(doc, await S.livePass(runner));

            expect(runner).toMatchObject({ documentsTooLarge: 1, documentsMigrated: 0, attachmentsAboveThreshold: 0, attachmentsBelowThreshold: 0 });
        });

        test('a dry run counts attachments above and below the threshold and changes nothing', async () => {
            const doc = await liveDocumentWith({ content: [BIG, SMALL], extension: [BIG] });
            const runner = S.buildRunner(clients, { dryRun: true });

            await runner.processRecordAsync(doc, await S.livePass(runner));

            expect(await stored(doc._id)).toEqual(doc);
            expect(clients.live.uploadedData).toEqual({});
            expect(runner).toMatchObject({ attachmentsAboveThreshold: 2, attachmentsBelowThreshold: 1, bytesMoved: 2 * BIG.length + SMALL.length });
        });
    });

    describe('history documents', () => {
        const twoVersionsOfOneFile = async () => {
            const fileId = await S.putGridFsFile(BIG);
            const small = await S.putGridFsFile(SMALL);
            const versions = [];
            for (const versionId of ['1', '2']) {
                versions.push(await S.insertHistory(S.buildDocument({
                    uuid: UUID, fileIds: { content: [fileId, small] }, versionId, lastUpdated: new Date(`2024-01-0${versionId}T00:00:00Z`)
                })));
            }
            return versions;
        };
        const storedHistory = async (id) => (await S.historyDb()).collection(S.HISTORY).findOne({ _id: id });

        test.each([[null], [''], [false]])('removes the empty _file_id %p of a history version', async (emptyFileId) => {
            const version = await S.insertHistory(S.buildDocument({ uuid: UUID, fileIds: { content: [emptyFileId] } }));
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(version, await S.historyPass(runner));

            const after = await storedHistory(version._id);
            expect(after.resource.content[0].attachment).toEqual({ contentType: 'application/pdf' });
            expect(runner).toMatchObject({ attachmentsEmptyFileIdRemoved: 1, documentsFailed: 0 });
        });

        test.each([[null], [''], [false]])('removes the empty _file_id %p of a history version in the old format', async (emptyFileId) => {
            const version = await S.insertHistoryOldFormat(S.buildDocument({ uuid: UUID, fileIds: { content: [emptyFileId] } }));
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(version, await S.historyPass(runner));

            const after = await storedHistory(version._id);
            expect(after.resource).toBeUndefined();
            expect(after.content[0].attachment).toEqual({ contentType: 'application/pdf' });
            expect(runner).toMatchObject({ attachmentsEmptyFileIdRemoved: 1, documentsFailed: 0 });
        });

        test('two versions that share a GridFS file share one history object', async () => {
            const versions = await twoVersionsOfOneFile();
            const runner = S.buildRunner(clients);
            const ctx = await S.historyPass(runner);

            for (const version of versions) {
                await runner.processRecordAsync(version, ctx);
            }

            const hash = await computeContentHashAsync(BIG);
            expect(Object.keys(clients.history.uploadedData)).toEqual([`DocumentReference_4_0_0_History/${UUID}/${hash}`]);
            for (const version of versions) {
                const after = await storedHistory(version._id);
                expect(S.formsOf(after.resource).content).toEqual(['cloud', 'inline']);
                expect(after.resource.content[0].attachment._blobMeta).toEqual({
                    hash, rawSize: Math.ceil(BIG.length / 1024), lastUpdated: version.resource.meta.lastUpdated
                });
            }
            expect(clients.live.uploadedData).toEqual({});
        });

        test('migrates a version in the old format, where the resource is the document itself', async () => {
            const fileId = await S.putGridFsFile(BIG);
            const small = await S.putGridFsFile(SMALL);
            const version = await S.insertHistoryOldFormat(S.buildDocument({ uuid: UUID, fileIds: { content: [fileId, small] } }));
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(version, await S.historyPass(runner));

            const after = await storedHistory(version._id);
            const hash = await computeContentHashAsync(BIG);
            expect(after.resource).toBeUndefined();
            expect(S.formsOf(after).content).toEqual(['cloud', 'inline']);
            expect(after.content[0].attachment._blobMeta).toEqual({
                hash, rawSize: Math.ceil(BIG.length / 1024), lastUpdated: version.meta.lastUpdated
            });
            expect(Object.keys(clients.history.uploadedData)).toEqual([`DocumentReference_4_0_0_History/${UUID}/${hash}`]);
            expect(runner).toMatchObject({ documentsMigrated: 1, documentsFailed: 0 });
        });

        test('a failed write leaves the history object, which other versions may use', async () => {
            const [version] = await twoVersionsOfOneFile();
            const runner = S.buildRunner(clients);
            const ctx = await S.historyPass(runner);
            jest.spyOn(ctx.collection, 'updateOne').mockRejectedValue(new Error('write failed'));

            await runner.processRecordAsync(version, ctx);

            expect(Object.keys(clients.history.uploadedData)).toHaveLength(1);
            expect(runner.documentsFailed).toBe(1);
            expect(S.formsOf((await storedHistory(version._id)).resource).content).toEqual(['gridfs', 'gridfs']);
        });

        test('retries on a changed _file_id and migrates the other attachments', async () => {
            const [version] = await twoVersionsOfOneFile();
            await (await S.historyDb()).collection(S.HISTORY).updateOne({ _id: version._id }, {
                $set: { 'resource.content.0.attachment._file_id': '65f1a2b3c4d5e6f708192a3b' }
            });
            const runner = S.buildRunner(clients);

            await runner.processRecordAsync(version, await S.historyPass(runner));

            // the stale copy of the document no longer matches: it is read again, and the missing file is left alone
            expect(runner.documentsVersionConflictRetries).toBe(1);
            expect(runner.attachmentsGridFsMissing).toBe(1);
            expect(S.formsOf((await storedHistory(version._id)).resource).content).toEqual(['gridfs', 'inline']);
        });
    });
});
