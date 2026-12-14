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
    getHeadersNdJson,
    getGraphQLHeaders,
    getTestContainer,
    getTestRequestInfo,
    mockHttpContext
} = require('../../common');
const { BLOB_OP } = require('../../../../constants');
const {
    LARGE_DATA,
    SMALL_DATA,
    ALT_LARGE_DATA,
    DATA_PLACEHOLDER,
    buildBinary,
    buildExpectedBinary,
    applyBlobStorageEnv,
    restoreBlobStorageEnv,
    registerMockClients,
    resetMockBuckets,
    drainPostRequestAsync,
    readBinaryFromMongo,
    liveKeyOf,
    historyKeysFor,
    historySnapshotsFor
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

    test('concurrency-retry replaceOneAsync on an externalized Binary keeps content + _blobMeta consistent', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-retry-target';

        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const dbDoc = await readBinaryFromMongo(container, id);
        expect(dbDoc._blobMeta).toBeDefined();
        expect(dbDoc.data).toBeUndefined();
        const liveKey = liveKeyOf(dbDoc);
        expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);

        // Simulate the one-by-one concurrency retry input: the already-externalized doc
        // (data stripped, _blobMeta set) with a metadata-only change.
        const retryDoc = { ...dbDoc, contentType: 'application/xml' };
        delete retryDoc._id;

        const updateManager = container.databaseUpdateFactory.createFastDatabaseUpdateManager({
            resourceType: 'Binary',
            base_version: '4_0_0'
        });
        const requestInfo = getTestRequestInfo({ requestId: 'retry-req' });
        const { savedResource } = await updateManager.replaceOneAsync({
            base_version: '4_0_0',
            requestInfo,
            doc: retryDoc
        });

        // Retry must produce a valid state: metadata change applied, _blobMeta intact,
        // and the live object (which holds the payload) untouched — no data loss.
        expect(savedResource).toBeDefined();
        expect(savedResource.contentType).toBe('application/xml');
        expect(typeof savedResource._blobMeta.hash).toBe('string');
        expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);
    });

    test('payload-only concurrent update is forced through on retry (not silently dropped)', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const b64 = container.base64DataManager;
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-payload-only';

        // Seed v1 with a payload.
        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const dbDoc = await readBinaryFromMongo(container, id);

        // Build the retry input: an externalized write that changes ONLY the base64 payload
        // (same contentType/meta) — the case where the FHIR diff can't see the change.
        const requestInfo = getTestRequestInfo({ requestId: 'payload-only-req' });
        const incoming = { ...dbDoc, data: ALT_LARGE_DATA };
        delete incoming._id;
        await b64.transformAsync(incoming, BLOB_OP.INSERT, requestInfo); // externalize: S3[U]=ALT, stash changed:true
        expect(incoming.data).toBeUndefined();
        expect(incoming._blobMeta).toBeDefined();

        const updateManager = container.databaseUpdateFactory.createFastDatabaseUpdateManager({
            resourceType: 'Binary',
            base_version: '4_0_0'
        });
        const { savedResource } = await updateManager.replaceOneAsync({
            base_version: '4_0_0',
            requestInfo,
            doc: incoming
        });

        // Must NOT be dropped: forced through as a new version, with the payload committed.
        expect(savedResource).not.toBeNull();
        expect(savedResource).toBeDefined();
        expect(savedResource.meta.versionId).toBe('2');

        const finalDoc = await readBinaryFromMongo(container, id);
        expect(finalDoc.meta.versionId).toBe('2');
        expect(typeof finalDoc._blobMeta.hash).toBe('string');
        expect(liveClient.uploadedData[liveKeyOf(finalDoc)]).toBe(ALT_LARGE_DATA);
    });

    test('payload-only concurrent update is forced through on the PUT (non-fast) retry path', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const b64 = container.base64DataManager;
        const liveClient = container.base64FieldCloudStorageClient;
        const id = 'binary-payload-only-put';

        // Seed v1 with a payload.
        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const dbDoc = await readBinaryFromMongo(container, id);

        // Build a plain-object incoming write (as the PUT path uses) that changes ONLY the
        // payload; externalize it so it mirrors the doc reaching FastDatabaseUpdateManager on retry.
        const requestInfo = getTestRequestInfo({ requestId: 'payload-only-put-req' });
        const plain = { ...dbDoc, data: ALT_LARGE_DATA };
        delete plain._id;
        delete plain._blobMeta; // a fresh inline write carries no sidecar
        const incoming = plain;
        await b64.transformAsync(incoming, BLOB_OP.INSERT, requestInfo);
        expect(incoming.data).toBeUndefined();
        expect(incoming._blobMeta).toBeDefined();

        const updateManager = container.databaseUpdateFactory.createFastDatabaseUpdateManager({
            resourceType: 'Binary',
            base_version: '4_0_0'
        });
        const { savedResource } = await updateManager.replaceOneAsync({
            base_version: '4_0_0',
            requestInfo,
            doc: incoming
        });

        // Must NOT be dropped: forced through as a new version, with the payload committed.
        expect(savedResource).not.toBeNull();
        expect(savedResource).toBeDefined();
        expect(savedResource.meta.versionId).toBe('2');

        const finalDoc = await readBinaryFromMongo(container, id);
        expect(finalDoc.meta.versionId).toBe('2');
        expect(typeof finalDoc._blobMeta.hash).toBe('string');
        expect(liveClient.uploadedData[liveKeyOf(finalDoc)]).toBe(ALT_LARGE_DATA);
    });

    test('retry reconciliation: caller data (A) overwrites a concurrent B and re-uploads A even though its original key was deleted', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const b64 = container.base64DataManager;
        const id = 'binary-merge-retry-rebase';

        // v1: caller R's data A externalized → key K_A.
        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
        await drainPostRequest(container);
        const v1 = await readBinaryFromMongo(container, id);
        const keyA = liveKeyOf(v1);
        const hashA = v1._blobMeta.hash;
        expect(liveClient.uploadedData[keyA]).toBe(LARGE_DATA);

        // Concurrent writer W commits data B (v2 → K_B); K_A is then lost from S3 out of band.
        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: ALT_LARGE_DATA })).set(getHeaders()).expect(200);
        await drainPostRequest(container);
        const v2 = await readBinaryFromMongo(container, id);
        expect(liveClient.uploadedData[liveKeyOf(v2)]).toBe(ALT_LARGE_DATA);
        expect(liveClient.uploadedData[keyA]).toBe(LARGE_DATA);
        await liveClient.deleteAsync(keyA);
        expect(liveClient.uploadedData[keyA]).toBeUndefined();

        // R now reaches the version-checked manager: it read v1 and re-sends data A. R hash-skipped
        // the upload (data matched what it read), so its sidecar still points at the now-deleted
        // K_A and it never uploaded A itself. Its bytes survive only in the request stash
        // (currentData captured at RETRIEVE). Drive replaceOneAsync against the concurrently-moved DB.
        const requestInfo = getTestRequestInfo({ requestId: 'merge-retry-rebase-R' });
        const rDoc = { ...v1 };
        delete rDoc._id;
        const dataSegments = ['data'];
        b64._stashCurrentData(requestInfo, rDoc._uuid, dataSegments, [], { content: LARGE_DATA, lastUpdated: v1._blobMeta.lastUpdated });
        b64._stashOriginalData(requestInfo, rDoc._uuid, dataSegments, [], { hash: hashA, changed: false });

        const mgr = container.databaseUpdateFactory.createFastDatabaseUpdateManager({ resourceType: 'Binary', base_version: '4_0_0' });
        const { savedResource } = await mgr.replaceOneAsync({ base_version: '4_0_0', requestInfo, doc: rDoc });
        expect(savedResource).not.toBeNull();

        // R's data A must WIN over the concurrent B, and it must live at a VALID (re-uploaded) key —
        // never a dangling reference to the deleted K_A.
        const committed = await readBinaryFromMongo(container, id);
        expect(committed._blobMeta.hash).toBe(hashA);
        const committedKey = liveKeyOf(committed);
        expect(committedKey).not.toBe(keyA); // fresh key — K_A was deleted, so A had to be re-uploaded
        expect(liveClient.uploadedData[committedKey]).toBe(LARGE_DATA);
    });

    test('unchanged-data $merge reuses the history object (hash-dedup) and refreshes its TTL', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const historyClient = container.historyResourceCloudStorageClient;
        const id = 'binary-reuse-target';

        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const docV1 = await readBinaryFromMongo(container, id);
        const uuid = docV1._uuid;
        expect(typeof docV1._blobMeta.hash).toBe('string');
        const v1Stamp = docV1._blobMeta.lastUpdated;
        expect(v1Stamp).toBeDefined();
        // Stored as a BSON Date in Mongo, matching meta.lastUpdated.
        expect(v1Stamp).toBeInstanceOf(Date);
        const histKeysV1 = historyKeysFor(historyClient, uuid);
        expect(histKeysV1.length).toBe(1);
        const v1HistoryKey = histKeysV1[0];
        historyClient.copyCalls = [];

        // Metadata-only $merge: same payload, different contentType. $merge uses the hash-skip path
        // (data unchanged), which keeps the content stamp stable and refreshes the existing history
        // object's TTL via copy-onto-self — unlike PUT/PATCH, which always rotate to a fresh key.
        await request
            .post(`/4_0_0/Binary/$merge`)
            .send({ ...buildBinary({ id, data: LARGE_DATA }), contentType: 'application/xml' })
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(container);

        // No NEW history object (same hash); the existing one had its TTL refreshed via copy-onto-self.
        expect(historyKeysFor(historyClient, uuid)).toEqual(histKeysV1);
        expect(historyClient.copyCalls).toContain(v1HistoryKey);

        // $merge kept the content stamp stable (data unchanged).
        const docV2 = await readBinaryFromMongo(container, id);
        expect(docV2._blobMeta.lastUpdated).toEqual(v1Stamp);
        expect(docV2.contentType).toBe('application/xml');

        // History collection: one snapshot per version, both pinned to the same content stamp,
        // neither carrying inline data.
        const snapshots = await historySnapshotsFor(container, uuid);
        expect(snapshots.map(s => s.meta.versionId)).toEqual(['1', '2']);
        for (const snap of snapshots) {
            expect(snap._blobMeta.lastUpdated).toEqual(v1Stamp);
            expect(snap.data).toBeUndefined();
        }
    });

    test('changed-data update creates a new versioned history object', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;
        const historyClient = container.historyResourceCloudStorageClient;
        const id = 'binary-change-target';

        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const docV1 = await readBinaryFromMongo(container, id);
        const uuid = docV1._uuid;
        const v1Stamp = docV1._blobMeta.lastUpdated;
        expect(historyKeysFor(historyClient, uuid).length).toBe(1);

        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: ALT_LARGE_DATA }))
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(container);

        // Two distinct history objects now (one per content, hash-keyed); the live key rotated to
        // the new version's timestamped object holding the new bytes.
        expect(historyKeysFor(historyClient, uuid).length).toBe(2);
        const docV2 = await readBinaryFromMongo(container, id);
        expect(liveClient.uploadedData[liveKeyOf(docV2)]).toBe(ALT_LARGE_DATA);
        expect(docV2._blobMeta.lastUpdated).not.toEqual(v1Stamp);

        // History collection: two snapshots, each pinned to its own content object
        // (distinct lastUpdated stamps), neither carrying inline data.
        const snapshots = await historySnapshotsFor(container, uuid);
        expect(snapshots.map(s => s.meta.versionId)).toEqual(['1', '2']);
        expect(snapshots[0]._blobMeta.lastUpdated).toEqual(v1Stamp);
        expect(snapshots[1]._blobMeta.lastUpdated).toEqual(docV2._blobMeta.lastUpdated);
        expect(snapshots[0]._blobMeta.lastUpdated).not.toEqual(snapshots[1]._blobMeta.lastUpdated);
        for (const snap of snapshots) {
            expect(snap.data).toBeUndefined();
        }
    });

    test('unchanged-data $merge re-uploads when the history object has expired', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const historyClient = container.historyResourceCloudStorageClient;
        const id = 'binary-expired-target';

        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const docV1 = await readBinaryFromMongo(container, id);
        const uuid = docV1._uuid;
        const v1HistoryKey = historyKeysFor(historyClient, uuid)[0];

        // Simulate the 12-month TTL having deleted the history object.
        delete historyClient.uploadedData[v1HistoryKey];
        historyClient.copyCalls = [];

        // Metadata-only $merge (data unchanged) → hash-skip path attempts the copy-onto-self TTL
        // refresh; the source is gone, so it falls back to re-uploading the payload to the same key.
        await request
            .post(`/4_0_0/Binary/$merge`)
            .send({ ...buildBinary({ id, data: LARGE_DATA }), contentType: 'application/xml' })
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(container);

        // Copy was attempted (and failed), so the payload was re-uploaded to the same key.
        expect(historyClient.copyCalls).toContain(v1HistoryKey);
        expect(historyClient.uploadedData[v1HistoryKey]).toBe(LARGE_DATA);
    });

    test('content stamp stays stable across multiple unchanged $merge updates (chain integrity)', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const historyClient = container.historyResourceCloudStorageClient;
        const id = 'binary-chain-target';

        await request
            .put(`/4_0_0/Binary/${id}`)
            .send(buildBinary({ id, data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(container);

        const docV1 = await readBinaryFromMongo(container, id);
        const uuid = docV1._uuid;
        const v1Stamp = docV1._blobMeta.lastUpdated;

        // $merge keeps the content stamp stable when data is unchanged (hash-skip reuse), so the
        // history chain stays pinned to one object across metadata-only versions.
        for (const contentType of ['application/xml', 'text/plain']) {
            await request
                .post(`/4_0_0/Binary/$merge`)
                .send({ ...buildBinary({ id, data: LARGE_DATA }), contentType })
                .set(getHeaders())
                .expect(200);
            await drainPostRequest(container);
        }

        // Still exactly one history object, stamp never advanced.
        expect(historyKeysFor(historyClient, uuid).length).toBe(1);
        const docFinal = await readBinaryFromMongo(container, id);
        expect(docFinal._blobMeta.lastUpdated).toEqual(v1Stamp);

        // Three history snapshots (v1..v3), all pinned to the same reused history object.
        const snapshots = await historySnapshotsFor(container, uuid);
        expect(snapshots.map(s => s.meta.versionId)).toEqual(['1', '2', '3']);
        for (const snap of snapshots) {
            expect(snap._blobMeta.lastUpdated).toEqual(v1Stamp);
        }
    });

    test('POST create with data above threshold offloads to S3 and returns hydrated resource', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const liveClient = container.base64FieldCloudStorageClient;

        // POST (unlike PUT) assigns a server-generated UUID as the id.
        const createResp = await request
            .post('/4_0_0/Binary')
            .send(buildBinary({ data: LARGE_DATA }))
            .set(getHeaders())
            .expect(201);

        const createdId = createResp.body.id;

        // Mongo doc is offloaded: no inline data, _blobMeta sidecar present, payload in live bucket.
        const mongoDoc = await readBinaryFromMongo(container, createdId);
        expect(mongoDoc).toBeDefined();
        expect(mongoDoc.data).toBeUndefined();
        expect(mongoDoc._blobMeta).toBeDefined();
        expect(typeof mongoDoc._blobMeta.hash).toBe('string');
        expect(mongoDoc._blobMeta.rawSize).toBe(80);
        const liveKey = liveKeyOf(mongoDoc);
        expect(liveClient.uploadedData[liveKey]).toBe(LARGE_DATA);

        // Response carries the hydrated inline data (asserted directly) and no _blobMeta sidecar.
        expect(createResp.body.data).toBe(LARGE_DATA);
        // Whole-resource verification of the rest of the shape (data swapped for the placeholder
        // on both sides to keep the matcher fast — see DATA_PLACEHOLDER).
        createResp.body.data = DATA_PLACEHOLDER;
        expect(createResp).toHaveResponse(buildExpectedBinary({ id: createdId, data: DATA_PLACEHOLDER }));

        // Cold read on a fresh request scope (stash cleared by drainPostRequest) must hit S3
        // to hydrate — verify the same again and that a download actually ran.
        await drainPostRequest(container);
        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        try {
            const getResp = await request
                .get(`/4_0_0/Binary/${createdId}`)
                .set(getHeaders())
                .expect(200);
            expect(getResp.body.data).toBe(LARGE_DATA);
            getResp.body.data = DATA_PLACEHOLDER;
            expect(getResp).toHaveResponse(buildExpectedBinary({ id: createdId, data: DATA_PLACEHOLDER }));
            expect(downloadSpy).toHaveBeenCalledWith(liveKey);
        } finally {
            downloadSpy.mockRestore();
        }
    });

    // Read-path hydration: every read surface must inline `data` back from the live bucket on a
    // COLD read (a fresh request scope — the seed's request stash is cleared by drainPostRequest —
    // so `data` can only appear if S3 RETRIEVE actually ran). Keys are timestamped (`liveKeyOf`).
    describe('read paths — cold reads hydrate Binary.data from S3', () => {
        test('GET below-threshold Binary returns inline data without touching S3', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const id = 'binary-read-small';

            await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: SMALL_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);

            const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
            try {
                const getResp = await request.get(`/4_0_0/Binary/${id}`).set(getHeaders()).expect(200);
                expect(getResp.body.data).toBe(SMALL_DATA);
                expect(downloadSpy).not.toHaveBeenCalled();
            } finally {
                downloadSpy.mockRestore();
            }
        });

        test('search bundle (non-streaming) hydrates only the externalized entry', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const largeId = 'binary-searchbundle-large';
            const smallId = 'binary-searchbundle-small';

            await request.put(`/4_0_0/Binary/${largeId}`).send(buildBinary({ id: largeId, data: LARGE_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);
            await request.put(`/4_0_0/Binary/${smallId}`).send(buildBinary({ id: smallId, data: SMALL_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);

            const largeDoc = await readBinaryFromMongo(container, largeId);

            // Force the non-streaming SearchBundleOperation path (jest defaults to streaming).
            const originalStreamResponse = process.env.STREAM_RESPONSE;
            process.env.STREAM_RESPONSE = '0';
            const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
            try {
                const searchResp = await request
                    .get(`/4_0_0/Binary?_bundle=1&_count=10&id=${largeId},${smallId}`)
                    .set(getHeaders())
                    .expect(200);
                expect(searchResp.body.resourceType).toBe('Bundle');
                const entries = searchResp.body.entry || [];
                const largeEntry = entries.find(e => e.resource && e.resource.id === largeId);
                const smallEntry = entries.find(e => e.resource && e.resource.id === smallId);
                expect(largeEntry.resource.data).toBe(LARGE_DATA);
                expect(largeEntry.resource._blobMeta).toBeUndefined();
                expect(smallEntry.resource.data).toBe(SMALL_DATA);
                expect(downloadSpy).toHaveBeenCalledTimes(1);
                expect(downloadSpy).toHaveBeenCalledWith(liveKeyOf(largeDoc));
            } finally {
                downloadSpy.mockRestore();
                if (originalStreamResponse === undefined) {
                    delete process.env.STREAM_RESPONSE;
                } else {
                    process.env.STREAM_RESPONSE = originalStreamResponse;
                }
            }
        });

        test('streaming search (NDJSON) hydrates Binary.data via MongoReadableStream', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const largeId = 'binary-stream-large';
            const smallId = 'binary-stream-small';

            await request.put(`/4_0_0/Binary/${largeId}`).send(buildBinary({ id: largeId, data: LARGE_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);
            await request.put(`/4_0_0/Binary/${smallId}`).send(buildBinary({ id: smallId, data: SMALL_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);

            const largeDoc = await readBinaryFromMongo(container, largeId);

            const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
            try {
                const searchResp = await request
                    .get(`/4_0_0/Binary?_count=10&id=${largeId},${smallId}`)
                    .set(getHeadersNdJson())
                    .expect(200);
                expect(searchResp.headers['content-type']).toBe('application/fhir+ndjson');

                const resources = searchResp.text
                    .split('\n')
                    .map(line => line.trim())
                    .filter(line => line.length > 0)
                    .map(line => JSON.parse(line));
                const largeEntry = resources.find(r => r.resourceType === 'Binary' && r.id === largeId);
                const smallEntry = resources.find(r => r.resourceType === 'Binary' && r.id === smallId);
                expect(largeEntry.data).toBe(LARGE_DATA);
                expect(largeEntry._blobMeta).toBeUndefined();
                expect(smallEntry.data).toBe(SMALL_DATA);
                expect(downloadSpy).toHaveBeenCalledTimes(1);
                expect(downloadSpy).toHaveBeenCalledWith(liveKeyOf(largeDoc));
            } finally {
                downloadSpy.mockRestore();
            }
        });

        test('GraphQL v1 returns Binary.data hydrated from S3', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const id = 'binary-graphql-v1';

            await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);
            const mongoDoc = await readBinaryFromMongo(container, id);

            const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
            try {
                const query = `query { binary(_id: { value: "${id}" }) { entry { resource { id contentType data } } } }`;
                const resp = await request
                    .post('/$graphql')
                    .send({ operationName: null, variables: {}, query })
                    .set(getGraphQLHeaders())
                    .expect(200);
                const entries = (resp.body && resp.body.data && resp.body.data.binary && resp.body.data.binary.entry) || [];
                expect(entries).toHaveLength(1);
                expect(entries[0].resource.id).toBe(id);
                expect(entries[0].resource.data).toBe(LARGE_DATA);
                expect(downloadSpy).toHaveBeenCalledWith(liveKeyOf(mongoDoc));
            } finally {
                downloadSpy.mockRestore();
            }
        });

        test('GraphQL v2 returns Binary.data hydrated from S3', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const id = 'binary-graphql-v2';

            await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);
            const mongoDoc = await readBinaryFromMongo(container, id);

            const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
            try {
                const query = `query { binaries(id: { value: "${id}" }) { entry { resource { id contentType data } } } }`;
                const resp = await request
                    .post('/4_0_0/$graphqlv2')
                    .send({ operationName: null, variables: {}, query })
                    .set(getGraphQLHeaders())
                    .expect(200);
                const entries = (resp.body && resp.body.data && resp.body.data.binaries && resp.body.data.binaries.entry) || [];
                expect(entries).toHaveLength(1);
                // v2 surfaces _uuid in the id field (consistent with other v2 fixtures).
                expect(entries[0].resource.id).toBe(mongoDoc._uuid);
                expect(entries[0].resource.data).toBe(LARGE_DATA);
                expect(downloadSpy).toHaveBeenCalledWith(liveKeyOf(mongoDoc));
            } finally {
                downloadSpy.mockRestore();
            }
        });

        test('$graph hydrates the Binary start resource from S3', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const binaryId = 'binary-graph-start';

            await request.put(`/4_0_0/Binary/${binaryId}`).send(buildBinary({ id: binaryId, data: LARGE_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);
            const mongoDoc = await readBinaryFromMongo(container, binaryId);

            const graphDefinition = {
                resourceType: 'GraphDefinition', id: 'binary-only', name: 'binary_only', status: 'active', start: 'Binary'
            };
            const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
            try {
                const resp = await request
                    .post(`/4_0_0/Binary/$graph?id=${binaryId}&contained=false`)
                    .send(graphDefinition)
                    .set(getHeaders())
                    .expect(200);
                expect(resp.body.resourceType).toBe('Bundle');
                const binaryEntry = (resp.body.entry || []).find(e => e.resource && e.resource.resourceType === 'Binary');
                expect(binaryEntry.resource.id).toBe(binaryId);
                expect(binaryEntry.resource.data).toBe(LARGE_DATA);
                expect(binaryEntry.resource._blobMeta).toBeUndefined();
                expect(downloadSpy).toHaveBeenCalledWith(liveKeyOf(mongoDoc));
            } finally {
                downloadSpy.mockRestore();
            }
        });

        test('$everything hydrates a Binary owned by the patient through securityContext', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const patientId = 'patient-everything-binary';
            const binaryId = 'binary-everything-target';

            const baseMeta = {
                source: 'https://test.example.com/source',
                security: [
                    { system: 'https://www.icanbwell.com/owner', code: 'test' },
                    { system: 'https://www.icanbwell.com/access', code: 'test' },
                    { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'test' }
                ]
            };
            await request.post('/4_0_0/Patient/$merge')
                .send({ resourceType: 'Patient', id: patientId, meta: baseMeta, birthDate: '2000-01-01', gender: 'female' })
                .set(getHeaders()).expect(200);
            await request.put(`/4_0_0/Binary/${binaryId}`)
                .send({ ...buildBinary({ id: binaryId, data: LARGE_DATA }), securityContext: { reference: `Patient/${patientId}` } })
                .set(getHeaders()).expect(201);
            await drainPostRequest(container);
            const mongoDoc = await readBinaryFromMongo(container, binaryId);

            const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
            try {
                const resp = await request.get(`/4_0_0/Patient/${patientId}/$everything`).set(getHeaders()).expect(200);
                expect(resp.body.resourceType).toBe('Bundle');
                const binaryEntry = (resp.body.entry || []).find(e => e.resource && e.resource.resourceType === 'Binary');
                expect(binaryEntry.resource.data).toBe(LARGE_DATA);
                expect(binaryEntry.resource._blobMeta).toBeUndefined();
                expect(downloadSpy).toHaveBeenCalledWith(liveKeyOf(mongoDoc));
            } finally {
                downloadSpy.mockRestore();
            }
        });

        test('cold read returns the resource without data (no 5xx) when the live object is missing', async () => {
            // New behavior (vs the old "fail with 5xx"): RETRIEVE logs the missing object and skips
            // hydration rather than throwing, so a read never surfaces a 500 for a lost payload.
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const liveClient = container.base64FieldCloudStorageClient;
            const id = 'binary-cold-read-missing';

            await request.put(`/4_0_0/Binary/${id}`).send(buildBinary({ id, data: LARGE_DATA })).set(getHeaders()).expect(201);
            await drainPostRequest(container);
            const mongoDoc = await readBinaryFromMongo(container, id);

            // The sidecar remains but the live object is gone.
            delete liveClient.uploadedData[liveKeyOf(mongoDoc)];

            const resp = await request.get(`/4_0_0/Binary/${id}`).set(getHeaders()).expect(200);
            expect(resp.body.resourceType).toBe('Binary');
            expect(resp.body.data).toBeUndefined();
            expect(resp.body._blobMeta).toBeUndefined();
        });
    });
});
