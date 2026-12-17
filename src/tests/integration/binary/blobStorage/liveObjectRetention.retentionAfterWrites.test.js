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
    DATA_4,
    DATA_5,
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

    describe('retention after writes', () => {
        test.each(Object.keys(WRITERS))('%s keeps the previous and new keys and deletes everything older', async (verb) => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = `binary-retain-${verb.toLowerCase()}`;
            const v1 = await seed(container, request, id, DATA_1);

            await write(container, verb, request, id, DATA_2);
            const v2 = await readMongo(container, id);
            expect(keysFor(container, v1._uuid)).toEqual([liveKeyOf(v1), liveKeyOf(v2)].sort());

            await write(container, verb, request, id, DATA_3);
            const v3 = await readMongo(container, id);
            const liveData = container.base64FieldCloudStorageClient.uploadedData;
            expect(keysFor(container, v1._uuid)).toEqual([liveKeyOf(v2), liveKeyOf(v3)].sort());
            expect(liveData[liveKeyOf(v2)]).toBe(DATA_2);
            expect(liveData[liveKeyOf(v3)]).toBe(DATA_3);
            expect(liveData[liveKeyOf(v1)]).toBeUndefined();
        });

        test('five rapid writes leave exactly the last two keys and the committed bytes are intact', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-retain-rapid';
            const v1 = await seed(container, request, id, DATA_1);

            for (const data of [DATA_2, DATA_3, DATA_4, DATA_5]) {
                await write(container, 'PUT', request, id, data);
            }

            const committed = await readMongo(container, id);
            const keys = keysFor(container, v1._uuid);
            expect(keys).toHaveLength(2);
            expect(keys).toContain(liveKeyOf(committed));
            expect(container.base64FieldCloudStorageClient.uploadedData[liveKeyOf(committed)]).toBe(DATA_5);
        });

        test('a PATCH of an unrelated field with identical data still retains previous and new keys', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-retain-identical';
            const v1 = await seed(container, request, id, DATA_1);

            newRequestId();
            await request.patch(`/4_0_0/Binary/${id}`)
                .send([{ op: 'replace', path: '/contentType', value: 'application/xml' }])
                .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })
                .expect(200);
            await drain(container);

            const v2 = await readMongo(container, id);
            expect(liveKeyOf(v2)).not.toBe(liveKeyOf(v1));
            expect(keysFor(container, v1._uuid)).toEqual([liveKeyOf(v1), liveKeyOf(v2)].sort());
            expect(container.base64FieldCloudStorageClient.uploadedData[liveKeyOf(v2)]).toBe(DATA_1);
        });

        test('a $merge that does not change data leaves the live keys untouched', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-retain-merge-same';
            const v1 = await seed(container, request, id, DATA_1);

            await write(container, 'MERGE', request, id, DATA_1);

            const doc = await readMongo(container, id);
            expect(liveKeyOf(doc)).toBe(liveKeyOf(v1));
            expect(keysFor(container, v1._uuid)).toEqual([liveKeyOf(v1)]);
        });
    });
});
