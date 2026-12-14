const {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    jest,
    test
} = require('@jest/globals');
const {
    createTestRequest,
    getHeaders,
    getTestContainer,
    getTestRequestInfo
} = require('../../common');
const { BLOB_OP } = require('../../../../constants');
const {
    DATA_1,
    DATA_2,
    DATA_3,
    buildBinary,
    createRetentionHarness
} = require('./liveObjectRetentionTestSetup');

describe('Live-object retention: superseded keys survive for stale readers', () => {
    const harness = createRetentionHarness();
    const {
        registerMockClients,
        newRequestId,
        drain,
        readMongo,
        liveKeyOf,
        keysFor,
        WRITERS,
        write,
        seed
    } = harness;

    beforeAll(harness.setUpEnv);

    afterAll(harness.restoreEnv);

    beforeEach(harness.beginTestAsync);

    afterEach(harness.endTestAsync);

    describe('sweep safety', () => {
        test('keys that are not a pure timestamp are never deleted', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-retain-foreign-keys';
            const v1 = await seed(container, request, id, DATA_1);
            const liveData = container.base64FieldCloudStorageClient.uploadedData;
            const foreignKeys = [
                `Binary_4_0_0/${v1._uuid}/not-a-number`,
                `Binary_4_0_0/${v1._uuid}/12abc`,
                `Binary_4_0_0/${v1._uuid}/1/nested`
            ];
            foreignKeys.forEach((key) => { liveData[key] = 'foreign'; });

            await write(container, 'PUT', request, id, DATA_2);
            await write(container, 'PUT', request, id, DATA_3);

            foreignKeys.forEach((key) => expect(liveData[key]).toBe('foreign'));
            expect(liveData[liveKeyOf(v1)]).toBeUndefined();
        });

        test('a list failure during the sweep deletes nothing and does not fail the write', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const id = 'binary-retain-list-failure';
            const v1 = await seed(container, request, id, DATA_1);
            await write(container, 'PUT', request, id, DATA_2);
            const v2 = await readMongo(container, id);
            const keysBefore = keysFor(container, v1._uuid);

            jest.spyOn(liveClient, 'listObjectsAsync').mockRejectedValue(new Error('list unavailable'));
            const deleteSpy = jest.spyOn(liveClient, 'deleteAsync');
            const deleteObjectsSpy = jest.spyOn(liveClient, 'deleteObjectsAsync');

            const resp = await WRITERS.PUT(request, id, DATA_3);
            expect(resp.status).toBe(200);
            await drain(container);

            expect(deleteSpy).not.toHaveBeenCalled();
            expect(deleteObjectsSpy).not.toHaveBeenCalled();
            const v3 = await readMongo(container, id);
            expect(keysFor(container, v1._uuid)).toEqual([...keysBefore, liveKeyOf(v3)].sort());
            expect(liveClient.uploadedData[liveKeyOf(v2)]).toBe(DATA_2);
            expect(liveClient.uploadedData[liveKeyOf(v3)]).toBe(DATA_3);
        });

        test('a same-millisecond collision bumps the new key and the sweep keeps both keys', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const id = 'binary-retain-collision';
            const v1 = await seed(container, request, id, DATA_1);

            const realUpload = liveClient.uploadAsync.bind(liveClient);
            let collided = false;
            jest.spyOn(liveClient, 'uploadAsync').mockImplementation((args) => {
                if (!collided && args.ifNoneMatch) {
                    collided = true;
                    return null;
                }
                return realUpload(args);
            });

            await write(container, 'PUT', request, id, DATA_2);

            expect(collided).toBe(true);
            const v2 = await readMongo(container, id);
            expect(liveClient.uploadedData[liveKeyOf(v2)]).toBe(DATA_2);
            expect(keysFor(container, v1._uuid)).toEqual([liveKeyOf(v1), liveKeyOf(v2)].sort());
        });
    });

    describe('write failure after upload, before commit', () => {
        test('the rollback deletes only the uploaded key and retains the previous keys', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-retain-rollback';
            const v1 = await seed(container, request, id, DATA_1);
            await write(container, 'PUT', request, id, DATA_2);
            const v2 = await readMongo(container, id);
            const keysBefore = keysFor(container, v1._uuid);

            const requestInfo = getTestRequestInfo({ requestId: 'retain-rollback-req' });
            const plain = { ...v2, data: DATA_3 };
            delete plain._id;
            delete plain._blobMeta;
            const incoming = plain;
            await container.base64DataManager.transformAsync(incoming, BLOB_OP.INSERT, requestInfo);
            const uploadedKey = liveKeyOf({ _uuid: incoming._uuid, _blobMeta: incoming._blobMeta });
            expect(container.base64FieldCloudStorageClient.uploadedData[uploadedKey]).toBe(DATA_3);

            jest.spyOn(container.resourceMerger, 'fastMergeResourceAsync').mockRejectedValue(new Error('write failed'));
            const manager = container.databaseUpdateFactory.createFastDatabaseUpdateManager({
                resourceType: 'Binary', base_version: '4_0_0'
            });
            await expect(manager.replaceOneAsync({
                base_version: '4_0_0', requestInfo, doc: incoming
            })).rejects.toBeDefined();

            expect(keysFor(container, v1._uuid)).toEqual(keysBefore);
            const committed = await readMongo(container, id);
            expect(liveKeyOf(committed)).toBe(liveKeyOf(v2));
            expect(committed.meta.versionId).toBe(v2.meta.versionId);
        });
    });

    describe('removal sweeps older keys and retains the previous one', () => {
        const REMOVERS = {
            'PUT omitting data': async (request, id) => {
                const body = buildBinary(id, DATA_1);
                delete body.data;
                return request.put(`/4_0_0/Binary/${id}`).send(body).set(getHeaders());
            },
            'PATCH removing /data': async (request, id) => request.patch(`/4_0_0/Binary/${id}`)
                .send([{ op: 'remove', path: '/data' }])
                .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' }),
            '$merge smartMerge=false omitting data': async (request, id) => {
                const body = { ...buildBinary(id, DATA_1), contentType: 'application/xml' };
                delete body.data;
                return request.post('/4_0_0/Binary/$merge?smartMerge=false').send(body).set(getHeaders());
            }
        };

        test.each(Object.keys(REMOVERS))('%s', async (label) => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = `binary-removal-${label.replace(/\W+/g, '-').toLowerCase()}`;
            const v1 = await seed(container, request, id, DATA_1);
            await write(container, 'PUT', request, id, DATA_2);
            const v2 = await readMongo(container, id);
            expect(keysFor(container, v1._uuid)).toEqual([liveKeyOf(v1), liveKeyOf(v2)].sort());

            newRequestId();
            const resp = await REMOVERS[label](request, id);
            expect(resp.status).toBeLessThan(300);
            await drain(container);

            const after = await readMongo(container, id);
            expect(after.data).toBeUndefined();
            expect(after._blobMeta).toBeUndefined();
            expect(keysFor(container, v1._uuid)).toEqual([liveKeyOf(v2)]);
            expect(container.base64FieldCloudStorageClient.uploadedData[liveKeyOf(v2)]).toBe(DATA_2);
        });
    });

    describe('version conflict retry', () => {
        const buildIncoming = async (container, base, data, incomingRequestId) => {
            const requestInfo = getTestRequestInfo({ requestId: incomingRequestId });
            const incoming = { ...base, data };
            delete incoming._id;
            await container.base64DataManager.transformAsync(incoming, BLOB_OP.INSERT, requestInfo);
            return { incoming, requestInfo };
        };

        const replace = (container, { incoming, requestInfo }) => container.databaseUpdateFactory
            .createFastDatabaseUpdateManager({ resourceType: 'Binary', base_version: '4_0_0' })
            .replaceOneAsync({ base_version: '4_0_0', requestInfo, doc: incoming });

        test('a concurrent $merge that conflicts and falls back to the one-by-one path keeps every version since its first read', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const id = 'binary-merge-conflict-fallback';
            const v1 = await seed(container, request, id, DATA_1);

            const realUpload = liveClient.uploadAsync.bind(liveClient);
            let signalUploaded;
            let release;
            const uploaded = new Promise((resolve) => { signalUploaded = resolve; });
            const released = new Promise((resolve) => { release = resolve; });
            jest.spyOn(liveClient, 'uploadAsync').mockImplementation(async (args) => {
                const response = await realUpload(args);
                if (args.data.toString('utf-8') === DATA_3) {
                    signalUploaded();
                    await released;
                }
                return response;
            });

            const mergeWriter = WRITERS.MERGE(request, id, DATA_3).then((resp) => resp);
            await uploaded;
            await write(container, 'PUT', request, id, DATA_2);
            const listSpy = jest.spyOn(liveClient, 'listObjectsAsync');
            release();
            const mergeResp = await mergeWriter;
            expect(mergeResp.status).toBe(200);
            await drain(container);
            expect(listSpy).toHaveBeenCalledTimes(1);

            const committed = await readMongo(container, id);
            const liveData = liveClient.uploadedData;
            expect(liveData[liveKeyOf(committed)]).toBeDefined();
            const keys = keysFor(container, v1._uuid);
            expect(keys.map((key) => liveData[key])).toContain(DATA_1);
            expect(keys.map((key) => liveData[key])).toContain(DATA_2);
            expect(keys.map((key) => liveData[key])).toContain(liveData[liveKeyOf(committed)]);
        });

        test.each([
            ['different content', DATA_2, DATA_3],
            ['identical content', DATA_2, DATA_2]
        ])('two writers racing from the same version with %s leave a committed key with matching bytes', async (_label, dataA, dataB) => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveData = container.base64FieldCloudStorageClient.uploadedData;
            const id = `binary-race-${dataA === dataB ? 'identical' : 'different'}`;
            const v1 = await seed(container, request, id, DATA_1);

            const writerA = await buildIncoming(container, v1, dataA, 'race-writer-a');
            const writerB = await buildIncoming(container, v1, dataB, 'race-writer-b');
            await Promise.all([replace(container, writerA), replace(container, writerB)]);

            const committed = await readMongo(container, id);
            const committedBytes = liveData[liveKeyOf(committed)];
            expect([dataA, dataB]).toContain(committedBytes);
            expect(committed._blobMeta.hash).toBe(
                await require('../../../../utils/contentHash').computeContentHashAsync(committedBytes)
            );
            expect(liveData[liveKeyOf(v1)]).toBe(DATA_1);
        });
    });
});
