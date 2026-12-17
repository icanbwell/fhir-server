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
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeaders,
    getTestContainer,
    mockHttpContext
} = require('../../common');
const {
    LARGE_DATA,
    SMALL_DATA,
    ALT_LARGE_DATA,
    ALT_SMALL_DATA,
    buildBinary,
    applyBlobStorageEnv,
    restoreBlobStorageEnv,
    registerMockClients,
    resetMockBuckets,
    drainPostRequestAsync,
    readBinaryFromMongo,
    readBinaryHistoryFromMongo,
    liveKeyOf
} = require('./blobStorageTestSetup');

describe('Binary base64 S3 offload — write paths', () => {
    let savedEnv;

    beforeAll(() => {
        savedEnv = applyBlobStorageEnv();
    });

    afterAll(() => {
        restoreBlobStorageEnv(savedEnv);
    });

    let requestId;
    beforeEach(async () => {
        await commonBeforeEach();
        requestId = mockHttpContext();
        resetMockBuckets(getTestContainer());
    });

    const drainPostRequest = (container) => drainPostRequestAsync(container, requestId);

    afterEach(async () => {
        await commonAfterEach();
        jest.clearAllMocks();
    });

    test('Create with data above threshold offloads to live bucket', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-large-create';

        // Use PUT so the server preserves our id (POST always assigns a new UUID).
        // DB is dropped between tests, so this is a create → 201.
        const resp = await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);

        // Response should still carry the inline data (backward compat).
        expect(resp.body.data).toBe(LARGE_DATA);
        expect(resp.body._blobMeta).toBeUndefined();

        // Mongo doc should NOT have data inline and SHOULD have _blobMeta sidecar.
        const mongoDoc = await readBinaryFromMongo(container, id);
        expect(mongoDoc).toBeDefined();
        expect(mongoDoc.data).toBeUndefined();
        expect(mongoDoc._blobMeta).toBeDefined();
        // `hash` is the content hash (drives the history key + change detection), not the uuid.
        expect(typeof mongoDoc._blobMeta.hash).toBe('string');
        expect(mongoDoc._blobMeta.hash.length).toBeGreaterThan(0);
        expect(mongoDoc._blobMeta.rawSize).toBe(80);

        // Live S3 should have the payload at the timestamped key.
        expect(liveClient.uploadedData[liveKeyOf(mongoDoc)]).toBe(LARGE_DATA);
    });

    test('Create with data below threshold stays inline (no S3 traffic)', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-small-create';

        const resp = await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: SMALL_DATA }))
            .set(getHeaders())
            .expect(201);

        expect(resp.body.data).toBe(SMALL_DATA);

        const mongoDoc = await readBinaryFromMongo(container, id);
        expect(mongoDoc).toBeDefined();
        expect(mongoDoc.data).toBe(SMALL_DATA);
        expect(mongoDoc._blobMeta).toBeUndefined();
        // No object should have landed in the live bucket.
        expect(Object.keys(liveClient.uploadedData)).toHaveLength(0);
    });

    test('PUT update rotates the live key + appends a hash-keyed history object', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const historyClient = container.historyResourceCloudStorageClient;
        const id = 'binary-update-target';

        // Seed via PUT (preserves id) with an above-threshold payload.
        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const docV1 = await readBinaryFromMongo(container, id);
        const keyV1 = liveKeyOf(docV1);
        expect(liveClient.uploadedData[keyV1]).toBe(LARGE_DATA);

        // Now PUT with a different above-threshold payload.
        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: ALT_LARGE_DATA }))
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(container);

        const docV2 = await readBinaryFromMongo(container, id);
        const keyV2 = liveKeyOf(docV2);
        expect(keyV2).not.toBe(keyV1);
        expect(liveClient.uploadedData[keyV2]).toBe(ALT_LARGE_DATA);
        expect(liveClient.uploadedData[keyV1]).toBe(LARGE_DATA);

        // History bucket is content-addressed: `Binary_4_0_0_History/{uuid}/{hash}`. Two distinct
        // payloads (LARGE + ALT) => two distinct history objects; the suffix is a base64url hash,
        // not an epoch.
        const versionedKeys = Object.keys(historyClient.uploadedData)
            .filter(k => k.startsWith(`Binary_4_0_0_History/${docV1._uuid}/`));
        expect(versionedKeys.length).toBe(2);
        for (const key of versionedKeys) {
            const suffix = key.replace(`Binary_4_0_0_History/${docV1._uuid}/`, '');
            expect(suffix).toMatch(/^[A-Za-z0-9_-]+$/);
        }

        // History Mongo snapshots reference the content by `_blobMeta.hash`, carry no inline data.
        const historyDocs = await readBinaryHistoryFromMongo(container);
        const matchedSnapshots = historyDocs.filter(d => d.resource && d.resource._uuid === docV1._uuid);
        expect(matchedSnapshots.length).toBeGreaterThan(0);
        for (const entry of matchedSnapshots) {
            if (entry.resource._blobMeta) {
                expect(typeof entry.resource._blobMeta.hash).toBe('string');
                expect(entry.resource._blobMeta.lastUpdated).toBeDefined();
                expect(entry.resource.data).toBeUndefined();
            }
        }
    });

    test('PATCH /data writes history without a response block', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-patch-target';

        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const mongoDocAfterCreate = await readBinaryFromMongo(container, id);
        expect(mongoDocAfterCreate).toBeDefined();

        // Patch the data field with a new above-threshold payload.
        await request
            .patch(`/4_0_0/Binary/${id}`)
            .send([{ op: 'replace', path: '/data', value: ALT_LARGE_DATA }])
            .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })
            .expect(200);
        await drainPostRequest(container);

        // New content lives at the patched version's (rotated) timestamped live key.
        const docAfterPatch = await readBinaryFromMongo(container, id);
        expect(liveClient.uploadedData[liveKeyOf(docAfterPatch)]).toBe(ALT_LARGE_DATA);

        // New history rows carry no `response` block, so no patch diagnostics exist.
        const historyDocs = await readBinaryHistoryFromMongo(container);
        const matchedSnapshots = historyDocs.filter(d => d.resource && d.resource._uuid === mongoDocAfterCreate._uuid);
        expect(matchedSnapshots.length).toBeGreaterThan(0);
        for (const d of matchedSnapshots) {
            expect(d.response).toBeUndefined();
        }
    });

    test('PATCH /data below threshold writes history without a response block', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-patch-below-threshold-target';

        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: SMALL_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const mongoDocAfterCreate = await readBinaryFromMongo(container, id);
        expect(mongoDocAfterCreate).toBeDefined();
        expect(mongoDocAfterCreate._blobMeta).toBeUndefined();

        // Patch the data field with a different below-threshold payload — never uploaded to S3.
        await request
            .patch(`/4_0_0/Binary/${id}`)
            .send([{ op: 'replace', path: '/data', value: ALT_SMALL_DATA }])
            .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })
            .expect(200);
        await drainPostRequest(container);

        const docAfterPatch = await readBinaryFromMongo(container, id);
        expect(docAfterPatch.data).toBe(ALT_SMALL_DATA);
        expect(docAfterPatch._blobMeta).toBeUndefined();
        expect(Object.keys(liveClient.uploadedData)).toHaveLength(0);

        // New history rows carry no `response` block, so no patch diagnostics exist.
        const historyDocs = await readBinaryHistoryFromMongo(container);
        const matchedSnapshots = historyDocs.filter(d => d.resource && d.resource._uuid === mongoDocAfterCreate._uuid);
        expect(matchedSnapshots.length).toBeGreaterThan(0);
        for (const d of matchedSnapshots) {
            expect(d.response).toBeUndefined();
        }
    });

    test('$merge of a mixed Bundle only externalizes the large entry', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;

        const largeId = 'binary-merge-large';
        const smallId = 'binary-merge-small';
        const bundle = {
            resourceType: 'Bundle',
            type: 'collection',
            entry: [
                { resource: buildBinary({ id: largeId, data: LARGE_DATA }) },
                { resource: buildBinary({ id: smallId, data: SMALL_DATA }) }
            ]
        };

        await request
            .post('/4_0_0/Binary/$merge')
            .send(bundle)
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(container);

        const largeDoc = await readBinaryFromMongo(container, largeId);
        const smallDoc = await readBinaryFromMongo(container, smallId);

        // Large → externalized.
        expect(largeDoc.data).toBeUndefined();
        expect(largeDoc._blobMeta).toBeDefined();
        expect(liveClient.uploadedData[liveKeyOf(largeDoc)]).toBe(LARGE_DATA);

        // Small → inline; nothing landed in the live bucket for its uuid.
        expect(smallDoc.data).toBe(SMALL_DATA);
        expect(smallDoc._blobMeta).toBeUndefined();
        expect(Object.keys(liveClient.uploadedData).some(k => k.startsWith(`Binary_4_0_0/${smallDoc._uuid}/`))).toBe(false);
    });

    test('$merge changing the data rotates the live key AND retains the superseded live object', async () => {
        // The merged doc inherits the current version's `_blobMeta`, so the data-change upload
        // branch rotates to a fresh key. The superseded key must be deleted post-commit — the same
        // cleanup PUT/PATCH get, driven off the recorded previous key rather than `alwaysCreateNew`.
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-merge-change-cleanup';

        // Seed an externalized Binary.
        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const docV1 = await readBinaryFromMongo(container, id);
        const keyV1 = liveKeyOf(docV1);
        expect(liveClient.uploadedData[keyV1]).toBe(LARGE_DATA);

        // $merge a DIFFERENT above-threshold payload → data change on the existing resource.
        await request
            .post('/4_0_0/Binary/$merge')
            .send(buildBinary({ id, data: ALT_LARGE_DATA }))
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(container);

        const docV2 = await readBinaryFromMongo(container, id);
        const keyV2 = liveKeyOf(docV2);

        // New live object holds the new bytes at a fresh key...
        expect(keyV2).not.toBe(keyV1);
        expect(liveClient.uploadedData[keyV2]).toBe(ALT_LARGE_DATA);
        expect(liveClient.uploadedData[keyV1]).toBe(LARGE_DATA);
    });

    test('$merge self-heals when the referenced live object is missing: re-uploads incoming data instead of erroring', async () => {
        // A prior version externalized `data`, but its live object was lost from S3 (deleted out of
        // band / TTL expired). RETRIEVE of the current version can't find it — but the incoming
        // $merge carries fresh `data`, so it must NOT 500: log the miss and let INSERT re-upload.
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-merge-missing-live';

        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const docV1 = await readBinaryFromMongo(container, id);
        const keyV1 = liveKeyOf(docV1);
        expect(liveClient.uploadedData[keyV1]).toBe(LARGE_DATA);

        // Simulate the live object vanishing from S3.
        delete liveClient.uploadedData[keyV1];

        // $merge new above-threshold data — must succeed despite the missing current live object.
        await request
            .post('/4_0_0/Binary/$merge')
            .send(buildBinary({ id, data: ALT_LARGE_DATA }))
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(container);

        // Self-healed: fresh live object holds the incoming bytes, sidecar points at it, and the
        // stale (missing) key is not referenced.
        const docV2 = await readBinaryFromMongo(container, id);
        expect(docV2._blobMeta).toBeDefined();
        const keyV2 = liveKeyOf(docV2);
        expect(keyV2).not.toBe(keyV1);
        expect(liveClient.uploadedData[keyV2]).toBe(ALT_LARGE_DATA);
    });

    test('PUT without /data field retains the previous live S3 object and clears _blobMeta', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-put-remove-target';

        // Seed an externalized Binary.
        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const mongoDocAfterCreate = await readBinaryFromMongo(container, id);
        expect(mongoDocAfterCreate).toBeDefined();
        const liveKey = liveKeyOf(mongoDocAfterCreate);
        expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);

        // PUT a replacement that simply omits `data` — client intent is "no data".
        const incomingWithoutData = buildBinary({ id, data: 'placeholder' });
        delete incomingWithoutData.data;
        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(incomingWithoutData)
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(container);

        expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);

        // Mongo doc should have no data and no _blobMeta.
        const mongoDocAfterPut = await readBinaryFromMongo(container, id);
        expect(mongoDocAfterPut).toBeDefined();
        expect(mongoDocAfterPut.data).toBeUndefined();
        expect(mongoDocAfterPut._blobMeta).toBeUndefined();
    });

    test('PATCH removing /data retains the previous live S3 object', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-patch-remove-target';

        // Seed an externalized Binary.
        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const mongoDocAfterCreate = await readBinaryFromMongo(container, id);
        expect(mongoDocAfterCreate).toBeDefined();
        const liveKey = liveKeyOf(mongoDocAfterCreate);
        expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);

        // Patch out the data field entirely.
        await request
            .patch(`/4_0_0/Binary/${id}`)
            .send([{ op: 'remove', path: '/data' }])
            .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })
            .expect(200);
        await drainPostRequest(container);

        expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);

        // Mongo doc should have no data and no _blobMeta.
        const mongoDocAfterPatch = await readBinaryFromMongo(container, id);
        expect(mongoDocAfterPatch).toBeDefined();
        expect(mongoDocAfterPatch.data).toBeUndefined();
        expect(mongoDocAfterPatch._blobMeta).toBeUndefined();

        // History rows no longer carry patch diagnostics.
        const historyDocs = await readBinaryHistoryFromMongo(container);
        const matchedSnapshots = historyDocs.filter(h => h.resource && h.resource._uuid === mongoDocAfterCreate._uuid);
        expect(matchedSnapshots.length).toBeGreaterThan(0);
        for (const d of matchedSnapshots) {
            expect(d.response).toBeUndefined();
        }
    });

    test('shrink-below-threshold update after two versions sweeps the older key and retains the previous one', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-shrink-two-versions';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);
        const docV1 = await readBinaryFromMongo(container, id);
        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: ALT_LARGE_DATA })).set(getHeaders()).expect(200);
        await drainPostRequest(container);
        const docV2 = await readBinaryFromMongo(container, id);
        expect(liveClient.uploadedData[liveKeyOf(docV1)]).toBe(LARGE_DATA);
        expect(liveClient.uploadedData[liveKeyOf(docV2)]).toBe(ALT_LARGE_DATA);

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: SMALL_DATA })).set(getHeaders()).expect(200);
        await drainPostRequest(container);

        const docV3 = await readBinaryFromMongo(container, id);
        expect(docV3.data).toBe(SMALL_DATA);
        expect(docV3._blobMeta).toBeUndefined();
        expect(liveClient.uploadedData[liveKeyOf(docV1)]).toBeUndefined();
        expect(liveClient.uploadedData[liveKeyOf(docV2)]).toBe(ALT_LARGE_DATA);
    });

    test('shrink-below-threshold update retains the previous live S3 object', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-shrink-target';

        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const mongoDocAfterCreate = await readBinaryFromMongo(container, id);
        expect(mongoDocAfterCreate).toBeDefined();
        const liveKey = liveKeyOf(mongoDocAfterCreate);
        expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);

        // PUT with a small payload — the previous live S3 object is retained for stale readers.
        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: SMALL_DATA }))
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(container);

        expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);

        // Mongo doc should have inline data and no _blobMeta.
        const mongoDocAfterUpdate = await readBinaryFromMongo(container, id);
        expect(mongoDocAfterUpdate.data).toBe(SMALL_DATA);
        expect(mongoDocAfterUpdate._blobMeta).toBeUndefined();
    });
});
