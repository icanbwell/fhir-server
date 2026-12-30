const { Collection } = require('mongodb');
const { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } = require('@jest/globals');

const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeaders,
    getTestContainer,
    mockHttpContext
} = require('../../common');
const {
    applyBlobStorageEnv,
    restoreBlobStorageEnv,
    registerMockClients,
    resetMockBuckets,
    drainPostRequestAsync
} = require('../../binary/blobStorage/blobStorageTestSetup');

// A low threshold keeps the fixtures small; the BSON size of `section` is what is compared.
const THRESHOLD_BYTES = 4000;

const sectionOf = (key, count = 40) => ({
    title: `Section ${key}`,
    code: { text: key },
    text: { status: 'generated', div: `<div>${key.repeat(count)}</div>` }
});

const bigSection = (key) => sectionOf(key, 6000);
const smallSection = (key) => ({ title: `Section ${key}`, code: { text: key } });

const buildComposition = ({ id, sections }) => ({
    resourceType: 'Composition',
    id,
    meta: {
        source: 'https://test.example.com/source',
        security: [
            { system: 'https://www.icanbwell.com/owner', code: 'test' },
            { system: 'https://www.icanbwell.com/access', code: 'test' },
            { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'test' }
        ]
    },
    status: 'final',
    type: { text: 'Summary' },
    date: '2024-01-01T00:00:00.000Z',
    author: [{ reference: 'Practitioner/synthetic-author' }],
    title: 'Synthetic composition',
    section: sections
});

const readCompositionFromMongo = async (container, id) => {
    const db = await container.mongoDatabaseManager.getClientDbAsync();
    return db.collection('Composition_4_0_0').findOne({ id });
};

const readHistoryFromMongo = async (container, uuid) => {
    const db = await container.mongoDatabaseManager.getResourceHistoryDbAsync();
    return (await db.collection('Composition_4_0_0_History').find({}).toArray())
        .filter((doc) => doc.resource && doc.resource._uuid === uuid)
        .sort((a, b) => Number(a.resource.meta.versionId) - Number(b.resource.meta.versionId));
};

describe('Composition section offload: write paths', () => {
    let savedEnv;
    let savedComposition;
    let requestId;

    beforeAll(() => {
        savedEnv = applyBlobStorageEnv();
        savedComposition = {
            COMPOSITION_SECTION_OFFLOAD_ENABLED: process.env.COMPOSITION_SECTION_OFFLOAD_ENABLED,
            COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES: process.env.COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES
        };
        process.env.COMPOSITION_SECTION_OFFLOAD_ENABLED = '1';
        process.env.COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES = String(THRESHOLD_BYTES);
    });

    afterAll(() => {
        restoreBlobStorageEnv(savedEnv);
        restoreBlobStorageEnv(savedComposition);
    });

    beforeEach(async () => {
        await commonBeforeEach();
        requestId = mockHttpContext();
        resetMockBuckets(getTestContainer());
    });

    afterEach(async () => {
        await commonAfterEach();
        jest.clearAllMocks();
    });

    const drain = () => drainPostRequestAsync(getTestContainer(), requestId);

    const put = async (request, id, sections, expected = [200, 201]) => {
        const resp = await request
            .put(`/4_0_0/Composition/${id}`)
            .send(buildComposition({ id, sections }))
            .set(getHeaders());
        expect(expected).toContain(resp.status);
        await drain();
        return resp;
    };

    const merge = async (request, id, sections) => {
        const resp = await request
            .post('/4_0_0/Composition/$merge')
            .send(buildComposition({ id, sections }))
            .set(getHeaders())
            .expect(200);
        await drain();
        return resp;
    };

    const get = async (request, id) => (await request.get(`/4_0_0/Composition/${id}`).set(getHeaders()).expect(200)).body;

    const titles = (resource) => (resource.section || []).map((s) => s.title);

    test('create over the threshold stores _blobMeta with no inline section and reads back in full', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-create-large';
        const sections = [bigSection('a'), bigSection('b')];

        const resp = await put(request, id, sections, [201]);

        expect(titles(resp.body)).toStrictEqual(['Section a', 'Section b']);
        expect(resp.body._blobMeta).toBeUndefined();
        const stored = await readCompositionFromMongo(container, id);
        expect(stored.section).toBeUndefined();
        expect(stored._blobMeta.hash).toBeTruthy();
        expect(Object.keys(container.base64FieldCloudStorageClient.uploadedData)).toHaveLength(1);
        expect(await get(request, id)).toMatchObject({ section: sections });
    });

    test('create under the threshold stays inline', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-create-small';

        await put(request, id, [smallSection('a')], [201]);

        const stored = await readCompositionFromMongo(container, id);
        expect(stored.section).toHaveLength(1);
        expect(stored._blobMeta).toBeUndefined();
        expect(Object.keys(container.base64FieldCloudStorageClient.uploadedData)).toHaveLength(0);
    });

    test('PUT keeps an offloaded section offloaded even when the new value is small (sticky)', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-put-sticky';
        await put(request, id, [bigSection('a')], [201]);

        await put(request, id, [smallSection('z')]);

        const stored = await readCompositionFromMongo(container, id);
        expect(stored.section).toBeUndefined();
        expect(stored._blobMeta.hash).toBeTruthy();
        expect(titles(await get(request, id))).toStrictEqual(['Section z']);
    });

    test('PATCH of an offloaded section stores the result offloaded and reads it back', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-patch';
        await put(request, id, [bigSection('a'), bigSection('b')], [201]);

        await request
            .patch(`/4_0_0/Composition/${id}`)
            .send([{ op: 'replace', path: '/section/1/title', value: 'Renamed' }])
            .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })
            .expect(200);
        await drain();

        const stored = await readCompositionFromMongo(container, id);
        expect(stored.section).toBeUndefined();
        expect(stored._blobMeta.hash).toBeTruthy();
        expect(titles(await get(request, id))).toStrictEqual(['Section a', 'Renamed']);
    });

    test('partial $merge keeps omitted sections, appends new ones and offloads only the merged result', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-merge-partial';
        await put(request, id, [bigSection('a'), bigSection('b')], [201]);
        const uploadsBefore = Object.keys(container.base64FieldCloudStorageClient.uploadedData).length;

        await merge(request, id, [smallSection('c')]);

        const stored = await readCompositionFromMongo(container, id);
        expect(stored.section).toBeUndefined();
        expect(titles(await get(request, id))).toStrictEqual(['Section a', 'Section b', 'Section c']);
        expect(Object.keys(container.base64FieldCloudStorageClient.uploadedData).length).toBe(uploadsBefore + 1);
    });

    test('$merge of identical content does a hash-skip with no upload', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-merge-identical';
        const sections = [bigSection('a'), bigSection('b')];
        await put(request, id, sections, [201]);
        const before = { ...container.base64FieldCloudStorageClient.uploadedData };

        await merge(request, id, sections);

        expect(Object.keys(container.base64FieldCloudStorageClient.uploadedData)).toStrictEqual(Object.keys(before));
        expect(titles(await get(request, id))).toStrictEqual(['Section a', 'Section b']);
    });

    test('$merge without a section keeps the offloaded section and downloads nothing', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-merge-omitted';
        await put(request, id, [bigSection('a')], [201]);
        const downloads = jest.spyOn(container.base64FieldCloudStorageClient, 'downloadAsync');

        const resource = buildComposition({ id, sections: undefined });
        delete resource.section;
        resource.title = 'Changed title';
        await request.post('/4_0_0/Composition/$merge').send(resource).set(getHeaders()).expect(200);
        await drain();

        expect(downloads).not.toHaveBeenCalled();
        const stored = await readCompositionFromMongo(container, id);
        expect(stored._blobMeta.hash).toBeTruthy();
        const read = await get(request, id);
        expect(read.title).toBe('Changed title');
        expect(titles(read)).toStrictEqual(['Section a']);
    });

    test('history keeps _blobMeta without the inline section and reads back the full section', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-history';
        await put(request, id, [bigSection('a')], [201]);
        await put(request, id, [bigSection('b')]);
        const uuid = (await readCompositionFromMongo(container, id))._uuid;

        const history = await readHistoryFromMongo(container, uuid);

        expect(history).toHaveLength(2);
        for (const entry of history) {
            expect(entry.resource.section).toBeUndefined();
            expect(entry.resource._blobMeta.hash).toBeTruthy();
        }
        const bundle = (await request.get(`/4_0_0/Composition/${id}/_history`).set(getHeaders()).expect(200)).body;
        const sectionTitles = bundle.entry.map((e) => titles(e.resource)).sort();
        expect(sectionTitles).toStrictEqual([['Section a'], ['Section b']]);
        const vread = (await request.get(`/4_0_0/Composition/${id}/_history/1`).set(getHeaders()).expect(200)).body;
        expect(titles(vread)).toStrictEqual(['Section a']);
    });

    test('a failed upload fails the write and leaves the stored resource unchanged', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-upload-fails';
        await put(request, id, [bigSection('a')], [201]);
        const spy = jest.spyOn(container.base64FieldCloudStorageClient, 'uploadAsync')
            .mockRejectedValueOnce(new Error('synthetic upload failure'));

        const resp = await request
            .put(`/4_0_0/Composition/${id}`)
            .send(buildComposition({ id, sections: [bigSection('c')] }))
            .set(getHeaders());
        spy.mockRestore();

        expect(resp.status).toBeGreaterThanOrEqual(400);
        await drain();
        expect(titles(await get(request, id))).toStrictEqual(['Section a']);
    });
    test('a version conflict reconciles: the concurrent change and this request both survive', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-conflict';
        await put(request, id, [bigSection('a'), bigSection('b')], [201]);
        const v1 = await readCompositionFromMongo(container, id);
        // another writer commits between this request's read and its versioned write
        const original = Collection.prototype.bulkWrite;
        let pending = true;
        const spy = jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (...args) {
            if (pending && this.collectionName === 'Composition_4_0_0') {
                pending = false;
                await this.updateOne({ id }, {
                    $set: { confidentiality: 'R', 'meta.versionId': String(Number(v1.meta.versionId) + 1) }
                });
            }
            return original.apply(this, args);
        });

        let resp;
        try {
            resp = await request.post('/4_0_0/Composition/$merge')
                .send(buildComposition({ id, sections: [smallSection('c')] })).set(getHeaders());
        } finally {
            spy.mockRestore();
        }
        await drain();

        expect(pending).toBe(false);
        expect(resp.status).toBe(200);
        const read = await get(request, id);
        expect(read.confidentiality).toBe('R');
        expect(titles(read)).toStrictEqual(['Section a', 'Section b', 'Section c']);
        const stored = await readCompositionFromMongo(container, id);
        expect(stored.section).toBeUndefined();
        expect(stored._blobMeta.hash).toBeTruthy();
    });

    test('a section too large for a MongoDB document (over 16 MiB) is created, read and history-read', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'comp-over-16-mib';
        const sections = Array.from({ length: 18 }, (_, i) => ({
            title: `Section ${i}`,
            text: { status: 'generated', div: `<div>${String(i % 10).repeat(1024 * 1024)}</div>` }
        }));

        await put(request, id, sections, [201]);

        const stored = await readCompositionFromMongo(container, id);
        expect(stored.section).toBeUndefined();
        expect(stored._blobMeta.rawSize).toBeGreaterThan(16 * 1024);
        const read = await get(request, id);
        expect(read.section).toHaveLength(18);
        expect(read.section[17].text.div.length).toBe(1024 * 1024 + 11);
        const vread = (await request.get(`/4_0_0/Composition/${id}/_history/1`).set(getHeaders()).expect(200)).body;
        expect(vread.section).toHaveLength(18);
    });
});
