const {
    afterAll,
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    test
} = require('@jest/globals');
const {
    createTestRequest,
    getHeaders,
    getTestContainer
} = require('../../common');
const {
    DATA_1,
    DATA_2,
    DATA_3,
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
        seed,
        readWhileWriting,
        READERS
    } = harness;

    beforeAll(harness.setUpEnv);

    afterAll(harness.restoreEnv);

    beforeEach(harness.beginTestAsync);

    afterEach(harness.endTestAsync);

    describe('stale reader one version behind', () => {
        test.each(Object.keys(READERS))('%s hydrates data while a PUT supersedes the key it holds', async (surface) => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = `binary-stale-${surface.replace(/\W/g, '')}`;
            await seed(container, request, id, DATA_1);

            const resp = await readWhileWriting({
                container,
                read: () => READERS[surface].read(request, id),
                write: async () => { await write(container, 'PUT', request, id, DATA_2); }
            });

            expect(resp.status).toBe(200);
            expect(READERS[surface].dataOf(resp.body)).toBe(DATA_1);
            const doc = await readMongo(container, id);
            expect(container.base64FieldCloudStorageClient.uploadedData[liveKeyOf(doc)]).toBe(DATA_2);
        });

        test.each(Object.keys(WRITERS))('GET by id hydrates data while a %s supersedes the key it holds', async (verb) => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = `binary-stale-writer-${verb.toLowerCase()}`;
            await seed(container, request, id, DATA_1);

            const resp = await readWhileWriting({
                container,
                read: () => READERS['GET by id'].read(request, id),
                write: async () => { await write(container, verb, request, id, DATA_2); }
            });

            expect(resp.status).toBe(200);
            expect(resp.body.data).toBe(DATA_1);
        });
    });

    describe('stale reader more than one version behind', () => {
        test('a reader two versions stale gets 200 with data omitted, never a 5xx', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-stale-two-versions';
            await seed(container, request, id, DATA_1);

            const resp = await readWhileWriting({
                container,
                read: () => READERS['GET by id'].read(request, id),
                write: async () => {
                    await write(container, 'PUT', request, id, DATA_2);
                    await write(container, 'PUT', request, id, DATA_3);
                }
            });

            expect(resp.status).toBe(200);
            expect(resp.body.data).toBeUndefined();
            expect(resp.body._blobMeta).toBeUndefined();
        });

        test('a reader one version stale after two writes still hydrates', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-stale-after-two-writes';
            await seed(container, request, id, DATA_1);
            await write(container, 'PUT', request, id, DATA_2);

            const resp = await readWhileWriting({
                container,
                read: () => READERS['GET by id'].read(request, id),
                write: async () => { await write(container, 'PUT', request, id, DATA_3); }
            });

            expect(resp.status).toBe(200);
            expect(resp.body.data).toBe(DATA_2);
        });
    });

    describe('stale reader across a data removal', () => {
        test('GET by id hydrates data while a PATCH removes the data the reader holds', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-stale-removal';
            await seed(container, request, id, DATA_1);

            const resp = await readWhileWriting({
                container,
                read: () => READERS['GET by id'].read(request, id),
                write: async () => {
                    newRequestId();
                    const patched = await request.patch(`/4_0_0/Binary/${id}`)
                        .send([{ op: 'remove', path: '/data' }])
                        .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' });
                    expect(patched.status).toBe(200);
                    await drain(container);
                }
            });

            expect(resp.status).toBe(200);
            expect(resp.body.data).toBe(DATA_1);
        });
    });

    describe('resource DELETE concurrent with a read', () => {
        test('the reader gets 200 and the live prefix is empty afterwards', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-retain-delete';
            const v1 = await seed(container, request, id, DATA_1);
            await write(container, 'PUT', request, id, DATA_2);

            const resp = await readWhileWriting({
                container,
                read: () => READERS['GET by id'].read(request, id),
                write: async () => {
                    newRequestId();
                    await request.delete(`/4_0_0/Binary/${id}`).set(getHeaders()).expect(204);
                    await drain(container);
                }
            });

            expect(resp.status).toBe(200);
            expect([DATA_1, DATA_2, undefined]).toContain(resp.body.data);
            expect(keysFor(container, v1._uuid)).toEqual([]);
            expect(await readMongo(container, id)).toBeUndefined();
        });
    });
});
