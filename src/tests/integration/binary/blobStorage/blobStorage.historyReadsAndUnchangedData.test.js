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
const expectedBinaryHistoryListResponse = require('./fixtures/expected/expectedBinaryHistoryList.json');
const expectedBinaryTypeHistoryResponse = require('./fixtures/expected/expectedBinaryTypeHistory.json');
const {
    LARGE_DATA,
    SMALL_DATA,
    ALT_LARGE_DATA,
    buildBinary,
    buildExpectedBinary,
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

    // History/version reads pull each version's bytes from the HISTORY bucket (content-hash keyed
    // `{Type}/{uuid}/{hash}`), never the live bucket, and bypass the per-request stash so distinct
    // versions in one response don't cross-contaminate.
    describe('history reads — each version hydrates from the history bucket', () => {
        const historyKeyOf = (uuid, snapshot) => `Binary_4_0_0_History/${uuid}/${snapshot.resource._blobMeta.hash}`;
        // toHaveResponse walks `data` char-by-char and FHIR-validates the body — pathologically slow
        // on an 80 KB payload. Swap the real payloads for short, distinct placeholders on BOTH the
        // response and the fixture before the whole-response compare (the real bytes are asserted
        // separately with a direct string compare). `data` inside the stringified diagnostics is
        // swapped too, so the rehydrated patch value is verified against the fixture.
        const LARGE_PH = 'AAAA';
        const ALT_PH = 'CCCC';
        const withPlaceholders = (resp) => {
            resp.body = JSON.parse(
                JSON.stringify(resp.body).split(LARGE_DATA).join(LARGE_PH).split(ALT_LARGE_DATA).join(ALT_PH)
            );
            return resp;
        };
        const fillFixture = (fixture, subs) =>
            JSON.parse(Object.entries(subs).reduce((s, [k, v]) => s.split(k).join(v), JSON.stringify(fixture)));

        test('GET /_history/{vid} hydrates that version from the history bucket, not the live bucket', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const historyClient = container.historyResourceCloudStorageClient;
            const id = 'binary-hist-version';

            await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);
            await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: ALT_LARGE_DATA })).set(getHeaders()).expect(200);
            await drainPostRequest(container);

            const uuid = (await readBinaryFromMongo(container, id))._uuid;
            const v1 = (await readBinaryHistoryFromMongo(container)).find(
                d => d.resource._uuid === uuid && d.resource.meta.versionId === '1'
            );
            expect(v1.resource._blobMeta).toBeDefined();

            const liveSpy = jest.spyOn(liveClient, 'downloadAsync');
            const historySpy = jest.spyOn(historyClient, 'downloadAsync');
            try {
                const resp = await request.get(`/4_0_0/Binary/${id}/_history/1`).set(getHeaders()).expect(200);
                // Real bytes + history-bucket dispatch (observable only via the spies).
                expect(resp.body.data).toBe(LARGE_DATA);
                expect(historySpy).toHaveBeenCalledWith(historyKeyOf(uuid, v1));
                expect(liveSpy).not.toHaveBeenCalled();
                // Complete-response shape (data swapped for a placeholder; `_blobMeta` absent).
                withPlaceholders(resp);
                expect(resp).toHaveResponse(buildExpectedBinary({ id, data: LARGE_PH, versionId: '1' }));
            } finally {
                liveSpy.mockRestore();
                historySpy.mockRestore();
            }
        });

        test('GET /_history returns the complete versioned bundle, each version hydrated from history', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const historyClient = container.historyResourceCloudStorageClient;
            const id = 'binary-history-list'; // matches the fixture's embedded resource id

            await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);
            await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: ALT_LARGE_DATA })).set(getHeaders()).expect(200);
            await drainPostRequest(container);

            const uuid = (await readBinaryFromMongo(container, id))._uuid;

            const liveSpy = jest.spyOn(liveClient, 'downloadAsync');
            const historySpy = jest.spyOn(historyClient, 'downloadAsync');
            try {
                const resp = await request.get(`/4_0_0/Binary/${id}/_history`).set(getHeaders()).expect(200);
                expect(historySpy).toHaveBeenCalledTimes(2);
                expect(liveSpy).not.toHaveBeenCalled();
                // Complete response: both versions' data hydrated AND the v2 patch diagnostic
                // rehydrated from the `<data_value>` placeholder to the real payload.
                withPlaceholders(resp);
                expect(resp).toHaveResponse(fillFixture(expectedBinaryHistoryListResponse, {
                    __BINARY_UUID__: uuid,
                    __LARGE_DATA__: LARGE_PH,
                    __ALT_LARGE_DATA__: ALT_PH
                }));
            } finally {
                liveSpy.mockRestore();
                historySpy.mockRestore();
            }
        });

        test('GET /Binary/_history returns the complete type-level bundle, hydrated across Binaries', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const historyClient = container.historyResourceCloudStorageClient;
            const idA = 'binary-history-type-A'; // ids match the fixture
            const idB = 'binary-history-type-B';

            await request.put(`/4_0_0/Binary/${idA}`).send(buildBinary({ id: idA, data: LARGE_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);
            await request.put(`/4_0_0/Binary/${idB}`).send(buildBinary({ id: idB, data: ALT_LARGE_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);

            const uuidA = (await readBinaryFromMongo(container, idA))._uuid;
            const uuidB = (await readBinaryFromMongo(container, idB))._uuid;

            const liveSpy = jest.spyOn(liveClient, 'downloadAsync');
            const historySpy = jest.spyOn(historyClient, 'downloadAsync');
            try {
                const resp = await request.get('/4_0_0/Binary/_history').set(getHeaders()).expect(200);
                expect(historySpy).toHaveBeenCalledTimes(2);
                expect(liveSpy).not.toHaveBeenCalled();
                withPlaceholders(resp);
                expect(resp).toHaveResponse(fillFixture(expectedBinaryTypeHistoryResponse, {
                    __BINARY_A_UUID__: uuidA,
                    __BINARY_B_UUID__: uuidB,
                    __LARGE_DATA__: LARGE_PH,
                    __ALT_LARGE_DATA__: ALT_PH
                }));
            } finally {
                liveSpy.mockRestore();
                historySpy.mockRestore();
            }
        });
    });

    test('PUT with unchanged data, other field changed: zero downloads and the live key is kept', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-put-unchanged-v2';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);
        const seeded = await readBinaryFromMongo(container, id);
        const seededKey = liveKeyOf(seeded);

        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        const uploadSpy = jest.spyOn(liveClient, 'uploadAsync');
        try {
            await request
                .put(`/4_0_0/Binary/${id}`)
                .send({ ...buildBinary({ id, data: LARGE_DATA }), contentType: 'application/xml' })
                .set(getHeaders())
                .expect(200);
            expect(downloadSpy).not.toHaveBeenCalled();
            await drainPostRequest(container);
            const doc = await readBinaryFromMongo(container, id);
            expect(doc.contentType).toBe('application/xml');
            expect(doc.meta.versionId).toBe('2');
            expect(doc._blobMeta.lastUpdated).toBeInstanceOf(Date);
            expect(liveKeyOf(doc)).toBe(seededKey);
            expect(uploadSpy).not.toHaveBeenCalled();
            expect(liveClient.uploadedData[seededKey]).toBe(LARGE_DATA);
        } finally {
            downloadSpy.mockRestore();
            uploadSpy.mockRestore();
        }
    });

    test('PUT with changed data: zero downloads, real content persisted', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-put-changed-v2';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);

        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        try {
            await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: ALT_LARGE_DATA })).set(getHeaders()).expect(200);
            expect(downloadSpy).not.toHaveBeenCalled();
            await drainPostRequest(container);
            const doc = await readBinaryFromMongo(container, id);
            expect(liveClient.uploadedData[liveKeyOf(doc)]).toBe(ALT_LARGE_DATA);
        } finally {
            downloadSpy.mockRestore();
        }
    });

    test('PUT omitting data only, nothing else changed: zero downloads, write is NOT a no-op (removal)', async () => {
        // Regression guard for the fast-path skip: without it, this exact scenario would slip
        // through the naive deepEqual and incorrectly no-op instead of removing the data.
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-put-omit-only-v2';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);
        const seeded = await readBinaryFromMongo(container, id);
        const liveKey = liveKeyOf(seeded);

        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        try {
            const incomingWithoutData = buildBinary({ id, data: 'placeholder' });
            delete incomingWithoutData.data;
            await request.put(`/4_0_0/Binary/${id}`).send(incomingWithoutData).set(getHeaders()).expect(200);
            expect(downloadSpy).not.toHaveBeenCalled();
            await drainPostRequest(container);
            const doc = await readBinaryFromMongo(container, id);
            expect(doc.data).toBeUndefined();
            expect(doc._blobMeta).toBeUndefined();
            expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);
        } finally {
            downloadSpy.mockRestore();
        }
    });

    test('PUT omitting data, other field changed: persisted patches include an explicit remove entry', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-put-omit-mixed-v2';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);

        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        try {
            const incomingWithoutData = buildBinary({ id, data: 'placeholder' });
            delete incomingWithoutData.data;
            incomingWithoutData.contentType = 'application/xml';
            await request.put(`/4_0_0/Binary/${id}`).send(incomingWithoutData).set(getHeaders()).expect(200);
            expect(downloadSpy).not.toHaveBeenCalled();
            await drainPostRequest(container);

            const doc = await readBinaryFromMongo(container, id);
            expect(doc._blobMeta).toBeUndefined();
            expect(doc.contentType).toBe('application/xml');

            const historyDocs = await readBinaryHistoryFromMongo(container);
            const matched = historyDocs.filter(d => d.resource && d.resource._uuid === doc._uuid);
            expect(matched.length).toBeGreaterThan(0);
            for (const d of matched) {
                expect(d.response).toBeUndefined();
            }
        } finally {
            downloadSpy.mockRestore();
        }
    });

    test('$merge (smartMerge:false) omitting data, other field changed: data IS removed', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-merge-nonsmart-omit-v2';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);
        const seeded = await readBinaryFromMongo(container, id);
        const liveKey = liveKeyOf(seeded);

        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        try {
            const incomingWithoutData = buildBinary({ id, data: 'placeholder' });
            delete incomingWithoutData.data;
            incomingWithoutData.contentType = 'application/xml';
            await request
                .post('/4_0_0/Binary/$merge?smartMerge=false')
                .send(incomingWithoutData)
                .set(getHeaders())
                .expect(200);
            expect(downloadSpy).not.toHaveBeenCalled();
            await drainPostRequest(container);
            const doc = await readBinaryFromMongo(container, id);
            expect(doc.data).toBeUndefined();
            expect(doc._blobMeta).toBeUndefined();
            expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);
        } finally {
            downloadSpy.mockRestore();
        }
    });

    test('$merge (smartMerge:true default) omitting data, other field changed: data untouched, history TTL still refreshes', async () => {
        // The regression this design must not (re-)introduce: deepmerge keeps the old value for a
        // key the incoming object doesn't define, AND the history TTL refresh must survive without
        // ever downloading anything.
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const historyClient = container.historyResourceCloudStorageClient;
        const id = 'binary-merge-smart-omit-v2';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);
        const seeded = await readBinaryFromMongo(container, id);
        const liveKey = liveKeyOf(seeded);
        const historyKey = `Binary_4_0_0_History/${seeded._uuid}/${seeded._blobMeta.hash}`;

        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        const copySpy = jest.spyOn(historyClient, 'copyObjectAsync');
        try {
            const incomingWithoutData = buildBinary({ id, data: 'placeholder' });
            delete incomingWithoutData.data;
            incomingWithoutData.contentType = 'application/xml';
            await request
                .post('/4_0_0/Binary/$merge')
                .send(incomingWithoutData)
                .set(getHeaders())
                .expect(200);
            expect(downloadSpy).not.toHaveBeenCalled();
            // History writes (and the TTL-refresh copy) run via the post-request processor, not
            // synchronously within the request — drain it before checking copySpy, matching the
            // pattern the existing TTL-refresh test at blobStorage.test.js:790 already uses.
            await drainPostRequest(container);

            const doc = await readBinaryFromMongo(container, id);
            expect(doc._blobMeta).toBeDefined();
            expect(doc._blobMeta.hash).toBe(seeded._blobMeta.hash);
            expect(doc._blobMeta.lastUpdated).toEqual(seeded._blobMeta.lastUpdated);
            expect(doc.contentType).toBe('application/xml');
            expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);

            expect(copySpy).toHaveBeenCalledWith(expect.objectContaining({ sourcePath: historyKey, filePath: historyKey }));
        } finally {
            downloadSpy.mockRestore();
            copySpy.mockRestore();
        }
    });

    test('$merge with changed data: zero downloads', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-merge-changed-v2';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);

        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        try {
            await request.post('/4_0_0/Binary/$merge').send(buildBinary({ id, data: ALT_LARGE_DATA })).set(getHeaders()).expect(200);
            expect(downloadSpy).not.toHaveBeenCalled();
            await drainPostRequest(container);
            const doc = await readBinaryFromMongo(container, id);
            expect(liveClient.uploadedData[liveKeyOf(doc)]).toBe(ALT_LARGE_DATA);
        } finally {
            downloadSpy.mockRestore();
        }
    });

    test('PUT with inline (below-threshold) data unchanged: still a no-op, no exclusion logic engaged', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-put-inline-unchanged-v2';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: SMALL_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);

        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        try {
            const resp = await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: SMALL_DATA })).set(getHeaders()).expect(200);
            expect(downloadSpy).not.toHaveBeenCalled();
            expect(resp.body.data).toBe(SMALL_DATA);
            await drainPostRequest(container);
            const doc = await readBinaryFromMongo(container, id);
            expect(doc._blobMeta).toBeUndefined();
        } finally {
            downloadSpy.mockRestore();
        }
    });

    test('PUT with inline data omitted: real-value remove, no exclusion logic engaged', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'binary-put-inline-omit-v2';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: SMALL_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);

        const incomingWithoutData = buildBinary({ id, data: 'placeholder' });
        delete incomingWithoutData.data;
        await request.put(`/4_0_0/Binary/${id}`).send(incomingWithoutData).set(getHeaders()).expect(200);
        await drainPostRequest(container);

        const doc = await readBinaryFromMongo(container, id);
        expect(doc.data).toBeUndefined();
        expect(doc._blobMeta).toBeUndefined();
    });

    test('PUT with inline data crossing the threshold for the first time: externalizes on INSERT', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-put-inline-cross-v2';

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: SMALL_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);

        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(200);
        await drainPostRequest(container);

        const doc = await readBinaryFromMongo(container, id);
        expect(doc.data).toBeUndefined();
        expect(doc._blobMeta).toBeDefined();
        expect(liveClient.uploadedData[liveKeyOf(doc)]).toBe(LARGE_DATA);
    });
});
