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
    RESOURCE_HISTORY_KAFKA_RESOURCES: 'Binary',
    BASE64_FIELD_CLOUD_STORAGE_ENABLED: '1',
    BASE64_FIELD_CLOUD_STORAGE_CLIENT: CLOUD_STORAGE_CLIENTS.S3_CLIENT,
    RESOURCE_BUCKET_NAME: LIVE_BUCKET,
    HISTORY_RESOURCE_CLOUD_STORAGE_CLIENT: CLOUD_STORAGE_CLIENTS.S3_CLIENT,
    HISTORY_RESOURCE_BUCKET_NAME: HISTORY_BUCKET,
    BASE64_FIELD_DATA_THRESHOLD_KB: '64'
};
const READ_FLAG = 'RESOURCE_HISTORY_CLICKHOUSE_READ_RESOURCES';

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
        savedEnv = Object.fromEntries([...Object.keys(ENV), READ_FLAG].map((k) => [k, process.env[k]]));
        Object.assign(process.env, ENV);
        delete process.env[READ_FLAG];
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
        delete process.env[READ_FLAG];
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
     * Reads `url` from MongoDB, then from ClickHouse, and checks both return the same status and body.
     * For a successful ClickHouse read it also checks every S3 download came from the history bucket.
     * @return {Promise<{mongo: Object, clickHouse: Object}>}
     */
    const readFromBothStoresAsync = async (request, container, url) => {
        delete process.env[READ_FLAG];
        const mongo = await getAsync(request, url);

        process.env[READ_FLAG] = 'Binary';
        const liveSpy = jest.spyOn(container.base64FieldCloudStorageClient, 'downloadAsync');
        const historySpy = jest.spyOn(container.historyResourceCloudStorageClient, 'downloadAsync');
        const pageSpy = jest.spyOn(container.historyClickHouseRepository, 'findPageAsync');
        const versionSpy = jest.spyOn(container.historyClickHouseRepository, 'findVersionAsync');
        try {
            const clickHouse = await getAsync(request, url);
            // the flagged read was served by ClickHouse, not MongoDB
            expect(pageSpy.mock.calls.length + versionSpy.mock.calls.length).toBe(1);
            expect({ url, status: clickHouse.status }).toStrictEqual({ url, status: mongo.status });
            expect(comparable(clickHouse.body)).toStrictEqual(comparable(mongo.body));
            expect(liveSpy).not.toHaveBeenCalled();
            return { mongo, clickHouse, historyDownloads: historySpy.mock.calls.length };
        } finally {
            liveSpy.mockRestore();
            historySpy.mockRestore();
            pageSpy.mockRestore();
            versionSpy.mockRestore();
            delete process.env[READ_FLAG];
        }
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
        await loadProducedHistoryIntoClickHouseAsync(container, rows);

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
        await loadProducedHistoryIntoClickHouseAsync(container, 3);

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
        await loadProducedHistoryIntoClickHouseAsync(container, 3);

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
        await loadProducedHistoryIntoClickHouseAsync(container, 2);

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
        await loadProducedHistoryIntoClickHouseAsync(container, 1);

        for (const flag of [undefined, 'Binary']) {
            if (flag) {
                process.env[READ_FLAG] = flag;
            } else {
                delete process.env[READ_FLAG];
            }
            const resp = await withNockSuspended(
                () => request.get(`/4_0_0/Binary/${uuid}/_history`).set(getHeaders(scope))
            );
            expect({ flag, status: resp.status }).toStrictEqual({ flag, status: 403 });
        }
    });
});
