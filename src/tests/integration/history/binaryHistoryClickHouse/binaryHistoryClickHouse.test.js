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
const { MockS3Client } = require('../../export/mocks/s3Client');
const { withNockSuspended } = require('../../testContainerUtils');
const { CLOUD_STORAGE_CLIENTS } = require('../../../../constants');
const { TABLES } = require('../../../../constants/clickHouseConstants');
const {
    MigrateToCloudStorageRunner
} = require('../../../../operations/history/script/migrateToCloudStorageRunner');
const { processDocsAsync } = require('../../../../admin/scripts/migrateHistoryToKafka');

// Above the 64 KB threshold: `data` is moved to S3 and only `_blobMeta` stays in the stored resource.
const LARGE_DATA = 'A'.repeat(80 * 1024);
const ALT_LARGE_DATA = 'C'.repeat(70 * 1024);
// Below the threshold: `data` stays inline in the stored resource (and in ClickHouse `raw`).
const SMALL_DATA = 'B'.repeat(1024);
const ALT_SMALL_DATA = 'D'.repeat(1024);

const LIVE_BUCKET = 'test-binary-ch-live-bucket';
const HISTORY_BUCKET = 'test-binary-ch-history-bucket';

const ENV = {
    ENABLE_CLICKHOUSE: '1',
    ENABLE_EVENTS_KAFKA_V2: '1',
    BASE64_FIELD_CLOUD_STORAGE_ENABLED: '1',
    BASE64_FIELD_CLOUD_STORAGE_CLIENT: CLOUD_STORAGE_CLIENTS.S3_CLIENT,
    RESOURCE_BUCKET_NAME: LIVE_BUCKET,
    HISTORY_RESOURCE_CLOUD_STORAGE_CLIENT: CLOUD_STORAGE_CLIENTS.S3_CLIENT,
    HISTORY_RESOURCE_BUCKET_NAME: HISTORY_BUCKET,
    BASE64_FIELD_DATA_THRESHOLD_KB: '64'
};
// Listing a type here makes its history Kafka-first and reads it from ClickHouse, so the tests leave it
// unset while writing and reading MongoDB history, and set it for the migration and the ClickHouse reads.
const ROUTING_LIST = 'RESOURCE_HISTORY_KAFKA_RESOURCES';

const buildBinary = ({ id, data, contentType = 'application/pdf' }) => ({
    resourceType: 'Binary',
    id,
    meta: {
        source: 'https://test.example.com/source',
        security: [
            { system: 'https://www.icanbwell.com/owner', code: 'test' },
            { system: 'https://www.icanbwell.com/access', code: 'test' },
            { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'test' }
        ]
    },
    contentType,
    data
});

/**
 * MongoDB and ClickHouse must return the same history for Binary, including the `data` held in S3.
 * Each scenario writes Binaries through the API (history is written to MongoDB and produced to the
 * mocked Kafka client), loads the produced rows into the ClickHouse test container as the ClickPipe
 * would, then reads every history route once from MongoDB and once from ClickHouse and compares.
 */
describe('Binary history read from ClickHouse matches MongoDB, including S3-held data', () => {
    let savedEnv;
    let requestId;

    beforeAll(() => {
        savedEnv = Object.fromEntries([...Object.keys(ENV), ROUTING_LIST].map((k) => [k, process.env[k]]));
        Object.assign(process.env, ENV);
        delete process.env[ROUTING_LIST];
    });

    afterAll(() => {
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });

    const registerMockClients = (c) => {
        c.register('base64FieldCloudStorageClient', (cc) => new MockS3Client({
            bucketName: cc.configManager.resourceBucketName,
            region: cc.configManager.awsRegion
        }));
        c.register('historyResourceCloudStorageClient', (cc) => new MockS3Client({
            bucketName: cc.configManager.historyResourceBucketName,
            region: cc.configManager.awsRegion
        }));
        return c;
    };

    beforeEach(async () => {
        await commonBeforeEach();
        requestId = mockHttpContext();
        const container = getTestContainer();
        if (container) {
            container.base64FieldCloudStorageClient.uploadedData = {};
            container.historyResourceCloudStorageClient.uploadedData = {};
            container.kafkaClientV2.clear();
            await withNockSuspended(() => container.clickHouseClientManager.queryAsync({
                query: `TRUNCATE TABLE IF EXISTS ${TABLES.RESOURCE_HISTORY}`
            }));
        }
    });

    afterEach(async () => {
        delete process.env[ROUTING_LIST];
        await commonAfterEach();
        jest.restoreAllMocks();
    });

    const drainAsync = async (container) => {
        await container.postRequestProcessor.waitTillDoneAsync({ requestId, timeoutInSeconds: 20 });
    };

    const putAsync = async (request, container, binary, status) => {
        await request.put(`/4_0_0/Binary/${binary.id}`).send(binary).set(getHeaders()).expect(status);
        await drainAsync(container);
    };

    const readUuidAsync = async (container, id) => {
        const db = await container.mongoDatabaseManager.getClientDbAsync();
        const doc = await db.collection('Binary_4_0_0').findOne({ id });
        return doc._uuid;
    };

    /**
     * Waits until the history of every version written so far has been produced (the produce runs in
     * a post-request task), then inserts the produced rows into the ClickHouse history table with the
     * loader settings the ClickPipe uses (no date inference on `raw`).
     * @param {Object} container
     * @param {number} expectedRows
     */
    const loadProducedHistoryIntoClickHouseAsync = async (container, expectedRows) => {
        const deadline = Date.now() + 20000;
        while (container.kafkaClientV2.getCloudEventMessages().length < expectedRows && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const messages = container.kafkaClientV2.getCloudEventMessages();
        expect(messages).toHaveLength(expectedRows);
        await withNockSuspended(() => container.clickHouseClientManager.insertAsync({
            table: TABLES.RESOURCE_HISTORY,
            values: messages.map((m) => JSON.parse(m.value)),
            format: 'JSONEachRow',
            clickhouse_settings: {
                // `_recorded` is an ISO 8601 string in the event
                date_time_input_format: 'best_effort',
                input_format_try_infer_datetimes: 0,
                input_format_try_infer_dates: 0
            }
        }));
    };

    const HISTORY_COLLECTION = 'Binary_4_0_0_History';

    const historyCollectionAsync = async (container) => {
        const db = await container.mongoDatabaseManager.getResourceHistoryDbAsync();
        return db.collection(HISTORY_COLLECTION);
    };

    /**
     * Moves every Binary history document from MongoDB to ClickHouse the way the migration job does.
     */
    const migrateBinaryHistoryAsync = async (container, { keepMongoHistory = false } = {}) => {
        container.kafkaClientV2.clear();
        const realCollection = await historyCollectionAsync(container);
        // The job deletes what it delivers. Tests that read MongoDB afterwards keep the documents.
        const collection = keepMongoHistory
            ? Object.create(realCollection, {
                deleteMany: { value: async (filter) => ({ deletedCount: await realCollection.countDocuments(filter) }) }
            })
            : realCollection;
        const docs = await collection.find({}).toArray();
        process.env[ROUTING_LIST] = 'Binary';
        let result;
        try {
            result = await processDocsAsync({
                docs,
                resourceType: 'Binary',
                collection,
                historyKafkaProducer: container.historyKafkaProducer,
                requestId: 'synthetic-migration',
                acceptsCloudStorageStubs: true
            });
        } finally {
            delete process.env[ROUTING_LIST];
        }
        expect(result.failed).toBe(0);
        await loadProducedHistoryIntoClickHouseAsync(container, docs.length);
    };

    /**
     * Fields that legitimately differ between two reads of the same history: the Bundle's own id and
     * timestamp, and its paging links (ClickHouse pages by `_historyCursor`).
     */
    const comparable = (body) => {
        if (body?.resourceType !== 'Bundle') {
            return body;
        }
        const { id, timestamp, link, meta, ...rest } = body;
        return rest;
    };

    const getAsync = (request, url) => withNockSuspended(() => request.get(url).set(getHeaders()));

    /**
     * Stub paths a version read (vread) downloaded one by one from the history bucket (not the
     * S3-held `data` of a version, which has no `.json` file id).
     */
    const stubDownloadsOf = (historySpy) => historySpy.mock.calls
        .map(([path]) => path)
        .filter((path) => path.endsWith('.json'));

    /**
     * Reads `url` from MongoDB.
     * @return {Promise<{status: number, body: Object, historyDownloads: number, stubPaths: string[]}>}
     */
    const readFromMongoAsync = async (request, container, url) => {
        delete process.env[ROUTING_LIST];
        const historySpy = jest.spyOn(container.historyResourceCloudStorageClient, 'downloadAsync');
        const stubSpy = jest.spyOn(container.historyResourceCloudStorageClient, 'downloadInBatchAsync');
        try {
            const { status, body } = await getAsync(request, url);
            return {
                status,
                body,
                historyDownloads: historySpy.mock.calls.length,
                stubPaths: [
                    ...stubSpy.mock.calls.flatMap(([{ filePaths }]) => filePaths),
                    ...stubDownloadsOf(historySpy)
                ]
            };
        } finally {
            historySpy.mockRestore();
            stubSpy.mockRestore();
        }
    };

    /**
     * Reads `url` from ClickHouse and checks the read was served by ClickHouse and downloaded nothing
     * from the live bucket.
     * @return {Promise<{status: number, body: Object, historyDownloads: number, stubPaths: string[]}>}
     */
    const readFromClickHouseAsync = async (request, container, url) => {
        process.env[ROUTING_LIST] = 'Binary';
        const liveSpy = jest.spyOn(container.base64FieldCloudStorageClient, 'downloadAsync');
        const historySpy = jest.spyOn(container.historyResourceCloudStorageClient, 'downloadAsync');
        const stubSpy = jest.spyOn(container.historyResourceCloudStorageClient, 'downloadInBatchAsync');
        const pageSpy = jest.spyOn(container.historyClickHouseRepository, 'findPageAsync');
        const versionSpy = jest.spyOn(container.historyClickHouseRepository, 'findVersionAsync');
        try {
            const { status, body } = await getAsync(request, url);
            // the flagged read was served by ClickHouse, not MongoDB
            expect(pageSpy.mock.calls.length + versionSpy.mock.calls.length).toBe(1);
            expect(liveSpy).not.toHaveBeenCalled();
            return {
                status,
                body,
                historyDownloads: historySpy.mock.calls.length,
                stubPaths: [
                    ...stubSpy.mock.calls.flatMap(([{ filePaths }]) => filePaths),
                    ...stubDownloadsOf(historySpy)
                ]
            };
        } finally {
            liveSpy.mockRestore();
            historySpy.mockRestore();
            stubSpy.mockRestore();
            pageSpy.mockRestore();
            versionSpy.mockRestore();
            delete process.env[ROUTING_LIST];
        }
    };

    /**
     * Reads `url` from MongoDB, then from ClickHouse, and checks both return the same status and body.
     * @return {Promise<{mongo: Object, clickHouse: Object, historyDownloads: number}>}
     */
    const readFromBothStoresAsync = async (request, container, url) => {
        const mongo = await readFromMongoAsync(request, container, url);
        const clickHouse = await readFromClickHouseAsync(request, container, url);
        expect({ url, status: clickHouse.status }).toStrictEqual({ url, status: mongo.status });
        expect(comparable(clickHouse.body)).toStrictEqual(comparable(mongo.body));
        return { mongo, clickHouse, historyDownloads: clickHouse.historyDownloads };
    };

    const historyDataOf = (response) => response.body.entry.map((e) => e.resource.data);

    /**
     * Write scenarios. Each returns the Binary id and the `data` of each version, newest first, as the
     * `_history` Bundle must return it.
     */
    const scenarios = [
        [
            'data above the threshold, changed on update (held in S3)',
            async ({ request, container, id }) => {
                await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
                await putAsync(request, container, buildBinary({ id, data: ALT_LARGE_DATA }), 200);
                return { rows: 2, data: [ALT_LARGE_DATA, LARGE_DATA] };
            }
        ],
        [
            'data below the threshold (inline in raw)',
            async ({ request, container, id }) => {
                await putAsync(request, container, buildBinary({ id, data: SMALL_DATA }), 201);
                await putAsync(request, container, buildBinary({ id, data: ALT_SMALL_DATA }), 200);
                return { rows: 2, data: [ALT_SMALL_DATA, SMALL_DATA] };
            }
        ],
        [
            'data moving between S3 and inline (large, small, large again)',
            async ({ request, container, id }) => {
                await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
                await putAsync(request, container, buildBinary({ id, data: SMALL_DATA }), 200);
                await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 200);
                return { rows: 3, data: [LARGE_DATA, SMALL_DATA, LARGE_DATA] };
            }
        ],
        [
            'data unchanged, other field changed (versions share one S3 object)',
            async ({ request, container, id }) => {
                await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
                await putAsync(
                    request, container, buildBinary({ id, data: LARGE_DATA, contentType: 'application/xml' }), 200
                );
                return { rows: 2, data: [LARGE_DATA, LARGE_DATA] };
            }
        ],
        [
            'PATCH replacing data',
            async ({ request, container, id }) => {
                await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
                await request
                    .patch(`/4_0_0/Binary/${id}`)
                    .send([{ op: 'replace', path: '/data', value: ALT_LARGE_DATA }])
                    .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })
                    .expect(200);
                await drainAsync(container);
                return { rows: 2, data: [ALT_LARGE_DATA, LARGE_DATA] };
            }
        ],
        [
            '$merge with unchanged data and with changed data',
            async ({ request, container, id }) => {
                await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
                await request
                    .post('/4_0_0/Binary/$merge')
                    .send(buildBinary({ id, data: LARGE_DATA, contentType: 'application/xml' }))
                    .set(getHeaders())
                    .expect(200);
                await drainAsync(container);
                await request
                    .post('/4_0_0/Binary/$merge')
                    .send(buildBinary({ id, data: ALT_LARGE_DATA, contentType: 'application/xml' }))
                    .set(getHeaders())
                    .expect(200);
                await drainAsync(container);
                return { rows: 3, data: [ALT_LARGE_DATA, LARGE_DATA, LARGE_DATA] };
            }
        ]
    ];

    test.each(scenarios)('%s: instance, version and type-level history match', async (_name, writeAsync) => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'binary-ch-history';

        const { rows, data } = await writeAsync({ request, container, id });
        const uuid = await readUuidAsync(container, id);
        await migrateBinaryHistoryAsync(container, { keepMongoHistory: true });

        const instance = await readFromBothStoresAsync(request, container, `/4_0_0/Binary/${uuid}/_history`);
        expect(instance.clickHouse.status).toBe(200);
        expect(historyDataOf(instance.clickHouse)).toStrictEqual(data);
        // one history-bucket download per version whose data is held in S3
        expect(instance.historyDownloads).toBe(data.filter((d) => d.length > 64 * 1024).length);

        for (let version = 1; version <= rows; version++) {
            const vread = await readFromBothStoresAsync(request, container, `/4_0_0/Binary/${uuid}/_history/${version}`);
            expect(vread.clickHouse.status).toBe(200);
            expect(vread.clickHouse.body.data).toBe(data[rows - version]);
            expect(vread.clickHouse.body._blobMeta).toBeUndefined();
        }

        const typeLevel = await readFromBothStoresAsync(request, container, '/4_0_0/Binary/_history');
        expect(historyDataOf(typeLevel.clickHouse)).toStrictEqual(data);

        const byId = await readFromBothStoresAsync(request, container, `/4_0_0/Binary/_history?_id=${uuid}`);
        expect(historyDataOf(byId.clickHouse)).toStrictEqual(data);
    });

    test('several Binaries: type-level history interleaves them with each one\'s own S3 data', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();

        await putAsync(request, container, buildBinary({ id: 'binary-ch-a', data: LARGE_DATA }), 201);
        await putAsync(request, container, buildBinary({ id: 'binary-ch-b', data: ALT_LARGE_DATA }), 201);
        await putAsync(request, container, buildBinary({ id: 'binary-ch-a', data: SMALL_DATA }), 200);
        await migrateBinaryHistoryAsync(container, { keepMongoHistory: true });

        const typeLevel = await readFromBothStoresAsync(request, container, '/4_0_0/Binary/_history');
        expect(historyDataOf(typeLevel.clickHouse)).toStrictEqual([SMALL_DATA, ALT_LARGE_DATA, LARGE_DATA]);
    });

    test('deleted Binary: history keeps the S3 data of every version', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'binary-ch-deleted';

        await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
        await putAsync(request, container, buildBinary({ id, data: ALT_LARGE_DATA }), 200);
        const uuid = await readUuidAsync(container, id);
        await request.delete(`/4_0_0/Binary/${id}`).set(getHeaders()).expect(204);
        await drainAsync(container);
        await migrateBinaryHistoryAsync(container, { keepMongoHistory: true });

        const instance = await readFromBothStoresAsync(request, container, `/4_0_0/Binary/${uuid}/_history`);
        expect(instance.clickHouse.status).toBe(200);
        expect(instance.clickHouse.body.entry).toHaveLength(3);
        expect(historyDataOf(instance.clickHouse).slice(1)).toStrictEqual([ALT_LARGE_DATA, LARGE_DATA]);

        const vread = await readFromBothStoresAsync(request, container, `/4_0_0/Binary/${uuid}/_history/1`);
        expect(vread.clickHouse.body.data).toBe(LARGE_DATA);
    });

    test('S3 object of a version is gone (expired): both stores respond the same way', async () => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'binary-ch-expired';

        await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
        await putAsync(request, container, buildBinary({ id, data: ALT_LARGE_DATA }), 200);
        const uuid = await readUuidAsync(container, id);
        await migrateBinaryHistoryAsync(container, { keepMongoHistory: true });

        const historyClient = container.historyResourceCloudStorageClient;
        const v1Hash = JSON.parse(container.kafkaClientV2.getCloudEventMessages()
            .map((m) => m.value)
            .find((v) => JSON.parse(v).version_id === '1')).raw.resource._blobMeta.hash;
        delete historyClient.uploadedData[`Binary_4_0_0_History/${uuid}/${v1Hash}`];

        await readFromBothStoresAsync(request, container, `/4_0_0/Binary/${uuid}/_history`);
        await readFromBothStoresAsync(request, container, `/4_0_0/Binary/${uuid}/_history/1`);
        // the version whose object is still there is unaffected
        const v2 = await readFromBothStoresAsync(request, container, `/4_0_0/Binary/${uuid}/_history/2`);
        expect(v2.clickHouse.body.data).toBe(ALT_LARGE_DATA);
    });

    test.each([
        ['tenant access scope', 'user/*.read access/test.read'],
        ['patient scope', 'patient/*.read']
    ])('%s: history is refused by both stores', async (_name, scope) => {
        const request = await createTestRequest(registerMockClients);
        const container = getTestContainer();
        const id = 'binary-ch-scope';

        await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
        const uuid = await readUuidAsync(container, id);
        await migrateBinaryHistoryAsync(container, { keepMongoHistory: true });

        for (const flag of [undefined, 'Binary']) {
            if (flag) {
                process.env[ROUTING_LIST] = flag;
            } else {
                delete process.env[ROUTING_LIST];
            }
            const resp = await withNockSuspended(
                () => request.get(`/4_0_0/Binary/${uuid}/_history`).set(getHeaders(scope))
            );
            expect({ flag, status: resp.status }).toStrictEqual({ flag, status: 403 });
        }
    });

    /**
     * MongoDB history documents moved to the history bucket by MigrateToCloudStorageRunner (`_ref`
     * stubs), then moved to ClickHouse as they are by migrateHistoryToKafka.
     */
    describe('_ref stubs migrated by migrateHistoryToKafka', () => {
        /**
         * Replaces the matching history documents with `_ref` stubs, uploading each whole document to
         * the history bucket. Calls processRecordAsync directly since processAsync skips recent docs.
         * @return {Promise<string[]>} history bucket paths of the stubbed documents
         */
        const convertHistoryToStubsAsync = async ({ container, filter }) => {
            const collection = await historyCollectionAsync(container);
            const docs = await collection.find(filter).toArray();
            expect(docs.length).toBeGreaterThan(0);
            const runner = new MigrateToCloudStorageRunner({
                mongoDatabaseManager: container.mongoDatabaseManager,
                collectionName: HISTORY_COLLECTION,
                batchSize: 100,
                limit: 0,
                historyResourceCloudStorageClient: container.historyResourceCloudStorageClient,
                configManager: container.configManager
            });
            const operations = (await Promise.all(docs.map((doc) => runner.processRecordAsync(doc))))
                .filter((op) => op !== null);
            expect(operations).toHaveLength(docs.length);
            await collection.bulkWrite(operations);
            return operations.map(
                ({ replaceOne: { replacement } }) =>
                    `${HISTORY_COLLECTION}/${replacement.resource._uuid}/${replacement._ref}.json`
            );
        };

        /**
         * History URLs to compare for these resources, each with the uuids whose history it returns.
         * A version read (vread) also carries the uuid and version it reads.
         * @param {string[]} uuids
         * @param {Object<string, string[]>} versions version ids of each uuid
         * @return {{url: string, uuids: string[], version?: string}[]}
         */
        const historyUrls = (uuids, versions) => [
            ...uuids.map((uuid) => ({ url: `/4_0_0/Binary/${uuid}/_history`, uuids: [uuid] })),
            { url: '/4_0_0/Binary/_history', uuids },
            { url: `/4_0_0/Binary/_history?_id=${uuids.join(',')}`, uuids },
            ...uuids.flatMap((uuid) => versions[uuid].map((version) => ({
                url: `/4_0_0/Binary/${uuid}/_history/${version}`,
                uuids: [uuid],
                version
            })))
        ];

        const stubPathsOf = (stubPaths, uuids) =>
            stubPaths.filter((path) => uuids.some((uuid) => path.includes(`/${uuid}/`))).sort();

        /**
         * Stub paths a read of `urlSpec` must download: those of its uuids, or for a vread only
         * the one of its version.
         */
        const expectedStubPaths = ({ stubPaths, stubPathByVersion }, { uuids, version }) =>
            version === undefined
                ? stubPathsOf(stubPaths, uuids)
                : [stubPathByVersion[`${uuids[0]}/${version}`]].filter(Boolean);

        /**
         * Each scenario writes Binaries and returns the versions written per id and the versions to
         * turn into stubs per id.
         */
        const stubScenarios = [
            [
                'stubs only',
                async ({ request, container }) => {
                    const id = 'binary-ch-stub-a';
                    await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
                    await putAsync(request, container, buildBinary({ id, data: SMALL_DATA }), 200);
                    await putAsync(request, container, buildBinary({ id, data: ALT_LARGE_DATA }), 200);
                    return { written: { [id]: ['1', '2', '3'] }, stubbed: { [id]: ['1', '2', '3'] } };
                }
            ],
            [
                '_blobMeta only',
                async ({ request, container }) => {
                    const id = 'binary-ch-stub-a';
                    await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
                    await putAsync(request, container, buildBinary({ id, data: ALT_LARGE_DATA }), 200);
                    return { written: { [id]: ['1', '2'] }, stubbed: {} };
                }
            ],
            [
                'inline only',
                async ({ request, container }) => {
                    const id = 'binary-ch-stub-a';
                    await putAsync(request, container, buildBinary({ id, data: SMALL_DATA }), 201);
                    await putAsync(request, container, buildBinary({ id, data: ALT_SMALL_DATA }), 200);
                    return { written: { [id]: ['1', '2'] }, stubbed: {} };
                }
            ],
            [
                'mix in one Bundle',
                async ({ request, container }) => {
                    const a = 'binary-ch-stub-a';
                    const b = 'binary-ch-stub-b';
                    await putAsync(request, container, buildBinary({ id: a, data: LARGE_DATA }), 201);
                    await putAsync(request, container, buildBinary({ id: b, data: SMALL_DATA }), 201);
                    await putAsync(request, container, buildBinary({ id: a, data: SMALL_DATA }), 200);
                    await putAsync(request, container, buildBinary({ id: b, data: ALT_LARGE_DATA }), 200);
                    await putAsync(request, container, buildBinary({ id: a, data: ALT_LARGE_DATA }), 200);
                    return {
                        written: { [a]: ['1', '2', '3'], [b]: ['1', '2'] },
                        stubbed: { [a]: ['1'], [b]: ['2'] }
                    };
                }
            ]
        ];

        test.each(stubScenarios)('%s: ClickHouse _history matches the MongoDB read', async (_name, writeAsync) => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();

            const { written, stubbed } = await writeAsync({ request, container });
            const ids = Object.keys(written);
            const uuids = [];
            const versions = {};
            for (const id of ids) {
                const uuid = await readUuidAsync(container, id);
                uuids.push(uuid);
                versions[uuid] = written[id];
            }
            const stubPaths = [];
            const stubPathByVersion = {};
            for (const [id, versionIds] of Object.entries(stubbed)) {
                const uuid = uuids[ids.indexOf(id)];
                for (const versionId of versionIds) {
                    const [path] = await convertHistoryToStubsAsync({
                        container,
                        filter: { 'resource._uuid': uuid, 'resource.meta.versionId': versionId }
                    });
                    stubPaths.push(path);
                    stubPathByVersion[`${uuid}/${versionId}`] = path;
                }
            }
            const stubs = { stubPaths, stubPathByVersion };

            const urls = historyUrls(uuids, versions);
            const baseline = {};
            for (const urlSpec of urls) {
                const { url } = urlSpec;
                baseline[url] = await readFromMongoAsync(request, container, url);
                expect({ url, status: baseline[url].status }).toStrictEqual({ url, status: 200 });
                // the MongoDB read resolved the same stubs from the history bucket
                expect([...baseline[url].stubPaths].sort()).toStrictEqual(expectedStubPaths(stubs, urlSpec));
            }

            await migrateBinaryHistoryAsync(container);

            for (const urlSpec of urls) {
                const { url } = urlSpec;
                const clickHouse = await readFromClickHouseAsync(request, container, url);
                expect({ url, status: clickHouse.status }).toStrictEqual({ url, status: baseline[url].status });
                expect(comparable(clickHouse.body)).toStrictEqual(comparable(baseline[url].body));
                expect([...clickHouse.stubPaths].sort()).toStrictEqual(expectedStubPaths(stubs, urlSpec));
                const entries = urlSpec.version === undefined
                    ? clickHouse.body.entry
                    : [{ resource: clickHouse.body }];
                for (const entry of entries) {
                    for (const field of ['_ref', '_blobMeta', '_recorded']) {
                        expect({ url, field, inEntry: field in entry, inResource: field in entry.resource })
                            .toStrictEqual({ url, field, inEntry: false, inResource: false });
                    }
                }
            }
        });

        test('deleted Binary stubbed before entries carried _recorded: the DELETE entry is kept', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-ch-stub-deleted';

            await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
            await putAsync(request, container, buildBinary({ id, data: SMALL_DATA }), 200);
            const uuid = await readUuidAsync(container, id);
            await request.delete(`/4_0_0/Binary/${id}`).set(getHeaders()).expect(204);
            await drainAsync(container);
            await convertHistoryToStubsAsync({ container, filter: { 'resource._uuid': uuid } });
            const collection = await historyCollectionAsync(container);
            // stubs made before history entries carried `_recorded` have neither it nor `request`
            await collection.updateMany({ 'resource._uuid': uuid }, { $unset: { _recorded: '' } });
            const mongoDocs = await collection.countDocuments({ 'resource._uuid': uuid });
            expect(mongoDocs).toBe(3);

            const urls = [`/4_0_0/Binary/${uuid}/_history`, `/4_0_0/Binary/_history?_id=${uuid}`];
            const baseline = {};
            for (const url of urls) {
                baseline[url] = await readFromMongoAsync(request, container, url);
                expect({ url, status: baseline[url].status }).toStrictEqual({ url, status: 200 });
                expect({ url, entries: baseline[url].body.entry.length }).toStrictEqual({ url, entries: 3 });
            }

            await migrateBinaryHistoryAsync(container);

            const [{ count }] = await withNockSuspended(() => container.clickHouseClientManager.queryAsync({
                query: `SELECT count() AS count FROM ${TABLES.RESOURCE_HISTORY} FINAL ` +
                    'WHERE resource_type = {resourceType:String} AND _uuid = {uuid:String}',
                query_params: { resourceType: 'Binary', uuid }
            }));
            expect(Number(count)).toBe(mongoDocs);
            for (const url of urls) {
                const clickHouse = await readFromClickHouseAsync(request, container, url);
                expect({ url, status: clickHouse.status }).toStrictEqual({ url, status: 200 });
                expect(comparable(clickHouse.body)).toStrictEqual(comparable(baseline[url].body));
                expect(clickHouse.body.entry.map((e) => e.request.method)).toContain('DELETE');
            }
        });

        test('S3 object of a stub is missing: both stores return the stub without data', async () => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-ch-stub-missing';

            await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
            await putAsync(request, container, buildBinary({ id, data: SMALL_DATA }), 200);
            const uuid = await readUuidAsync(container, id);
            const [stubPath] = await convertHistoryToStubsAsync({
                container,
                filter: { 'resource._uuid': uuid, 'resource.meta.versionId': '1' }
            });
            delete container.historyResourceCloudStorageClient.uploadedData[stubPath];

            const urls = [`/4_0_0/Binary/${uuid}/_history`, `/4_0_0/Binary/${uuid}/_history/1`];
            const mongoReads = [];
            for (const url of urls) {
                mongoReads.push(await readFromMongoAsync(request, container, url));
            }
            await migrateBinaryHistoryAsync(container);

            for (const [i, url] of urls.entries()) {
                const mongo = mongoReads[i];
                const clickHouse = await readFromClickHouseAsync(request, container, url);

                expect(clickHouse.status).toBe(mongo.status);
                expect(comparable(clickHouse.body)).toStrictEqual(comparable(mongo.body));
                // the deleted object was looked up, and was absent
                expect(clickHouse.stubPaths).toContain(stubPath);
                const v1 = clickHouse.body.entry
                    ? clickHouse.body.entry.find((e) => e.resource.meta.versionId === '1').resource
                    : clickHouse.body;
                expect(v1.resourceType).toBe('Binary');
                expect(v1.data).toBeUndefined();
            }
        });

        test.each([
            ['_history', '/_history', 'findPageAsync'],
            ['vread', '/_history/1', 'findVersionAsync']
        ])('history bucket download fails: ClickHouse %s returns 500', async (_name, suffix, repoMethod) => {
            const request = await createTestRequest(registerMockClients);
            const container = getTestContainer();
            const id = 'binary-ch-stub-error';

            await putAsync(request, container, buildBinary({ id, data: LARGE_DATA }), 201);
            await putAsync(request, container, buildBinary({ id, data: SMALL_DATA }), 200);
            const uuid = await readUuidAsync(container, id);
            await convertHistoryToStubsAsync({
                container,
                filter: { 'resource._uuid': uuid, 'resource.meta.versionId': '1' }
            });
            await migrateBinaryHistoryAsync(container);

            const client = container.historyResourceCloudStorageClient;
            const batchSpy = jest.spyOn(client, 'downloadInBatchAsync')
                .mockRejectedValue(new Error('synthetic S3 failure'));
            const singleSpy = jest.spyOn(client, 'downloadAsync')
                .mockRejectedValue(new Error('synthetic S3 failure'));
            const repoSpy = jest.spyOn(container.historyClickHouseRepository, repoMethod);
            process.env[ROUTING_LIST] = 'Binary';
            try {
                const resp = await getAsync(request, `/4_0_0/Binary/${uuid}${suffix}`);
                expect(resp.status).toBe(500);
                // the failure came from the ClickHouse read path
                expect(repoSpy).toHaveBeenCalledTimes(1);
            } finally {
                delete process.env[ROUTING_LIST];
                batchSpy.mockRestore();
                singleSpy.mockRestore();
                repoSpy.mockRestore();
            }
        });
    });
});
