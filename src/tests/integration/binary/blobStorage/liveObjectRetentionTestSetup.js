const { jest, expect } = require('@jest/globals');
const {
    commonBeforeEach, commonAfterEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const { MockS3Client } = require('../../export/mocks/s3Client');
const { CLOUD_STORAGE_CLIENTS } = require('../../../../constants');

const DATA_1 = 'QQ==';
const DATA_2 = 'Qg==';
const DATA_3 = 'Qw==';
const DATA_4 = 'RA==';
const DATA_5 = 'RQ==';
const LIVE_BUCKET = 'test-live-retention-live-bucket';
const HISTORY_BUCKET = 'test-live-retention-history-bucket';

const buildBinary = (id, data) => ({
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
    contentType: 'application/pdf',
    data
});

const graphDefinition = {
    resourceType: 'GraphDefinition',
    id: 'binary-graph',
    name: 'binary_graph',
    status: 'active',
    start: 'Binary',
    link: []
};

/**
 * Build the per-file harness for the live-object retention specs: env setup and restore, mock S3
 * client registration, per-test request id handling, and the write, read and gating helpers.
 */
const createRetentionHarness = () => {
    let savedEnv;
    let requestId;
    let requestSequence = 0;

    const setUpEnv = () => {
        savedEnv = { ...process.env };
        process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
        process.env.BASE64_FIELD_CLOUD_STORAGE_CLIENT = CLOUD_STORAGE_CLIENTS.S3_CLIENT;
        process.env.RESOURCE_BUCKET_NAME = LIVE_BUCKET;
        process.env.HISTORY_RESOURCE_CLOUD_STORAGE_CLIENT = CLOUD_STORAGE_CLIENTS.S3_CLIENT;
        process.env.HISTORY_RESOURCE_BUCKET_NAME = HISTORY_BUCKET;
        process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '0';
        process.env.STREAM_RESPONSE = '0';
    };

    const restoreEnv = () => {
        process.env = savedEnv;
    };

    const registerMockClients = (c) => {
        c.register('base64FieldCloudStorageClient', (cc) => new MockS3Client({
            bucketName: cc.configManager.resourceBucketName, region: cc.configManager.awsRegion
        }));
        c.register('historyResourceCloudStorageClient', (cc) => new MockS3Client({
            bucketName: cc.configManager.historyResourceBucketName, region: cc.configManager.awsRegion
        }));
        return c;
    };

    const beginTestAsync = async () => {
        await commonBeforeEach();
        requestId = mockHttpContext();
        const container = getTestContainer();
        if (container) {
            container.base64FieldCloudStorageClient.uploadedData = {};
            container.historyResourceCloudStorageClient.uploadedData = {};
        }
    };

    const endTestAsync = async () => {
        await commonAfterEach();
        jest.restoreAllMocks();
    };

    const newRequestId = () => {
        requestSequence += 1;
        requestId = mockHttpContext({ systemGeneratedRequestId: `retention-request-${requestSequence}` });
    };

    const drain = async (container) => {
        await container.postRequestProcessor.waitTillDoneAsync({ requestId, timeoutInSeconds: 20 });
    };

    const readMongo = async (container, id) => {
        const db = await container.mongoDatabaseManager.getClientDbAsync();
        return (await db.collection('Binary_4_0_0').find({ id }).toArray())[0];
    };

    const liveKeyOf = (doc) => `Binary_4_0_0/${doc._uuid}/${doc._blobMeta.lastUpdated.getTime()}`;

    const keysFor = (container, uuid) => Object.keys(container.base64FieldCloudStorageClient.uploadedData)
        .filter((key) => key.startsWith(`Binary_4_0_0/${uuid}/`))
        .sort();

    const WRITERS = {
        PUT: (request, id, data) => {
            newRequestId();
            return request.put(`/4_0_0/Binary/${id}`).send(buildBinary(id, data)).set(getHeaders());
        },
        PATCH: (request, id, data) => {
            newRequestId();
            return request.patch(`/4_0_0/Binary/${id}`)
                .send([{ op: 'replace', path: '/data', value: data }])
                .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' });
        },
        MERGE: (request, id, data) => {
            newRequestId();
            return request.post('/4_0_0/Binary/$merge').send(buildBinary(id, data)).set(getHeaders());
        }
    };

    const write = async (container, verb, request, id, data) => {
        const resp = await WRITERS[verb](request, id, data);
        expect(resp.status).toBeLessThan(300);
        await drain(container);
    };

    const seed = async (container, request, id, data) => {
        newRequestId();
        await request.put(`/4_0_0/Binary/${id}`).send(buildBinary(id, data)).set(getHeaders()).expect(201);
        await drain(container);
        return readMongo(container, id);
    };

    const gateFirstDownload = (liveClient) => {
        const original = liveClient.downloadAsync.bind(liveClient);
        let signalEntered;
        let release;
        const entered = new Promise((resolve) => { signalEntered = resolve; });
        const released = new Promise((resolve) => { release = resolve; });
        let first = true;
        jest.spyOn(liveClient, 'downloadAsync').mockImplementation(async (key) => {
            if (first) {
                first = false;
                signalEntered();
                await released;
            }
            return original(key);
        });
        return { entered, release };
    };

    const readWhileWriting = async ({ container, read, write: writeFn }) => {
        const gate = gateFirstDownload(container.base64FieldCloudStorageClient);
        const reading = read().then((resp) => resp);
        await gate.entered;
        await writeFn();
        gate.release();
        return reading;
    };

    const READERS = {
        'GET by id': {
            read: (request, id) => request.get(`/4_0_0/Binary/${id}`).set(getHeaders()),
            dataOf: (body) => body.data
        },
        'search bundle': {
            read: (request, id) => request.get(`/4_0_0/Binary?_bundle=1&_count=10&id=${id}`).set(getHeaders()),
            dataOf: (body) => body.entry[0].resource.data
        },
        $graph: {
            read: (request, id) => request.post(`/4_0_0/Binary/$graph?id=${id}&contained=true`)
                .send(graphDefinition).set(getHeaders()),
            dataOf: (body) => body.entry[0].resource.data
        }
    };

    return {
        setUpEnv,
        restoreEnv,
        registerMockClients,
        beginTestAsync,
        endTestAsync,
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
    };
};

module.exports = {
    DATA_1,
    DATA_2,
    DATA_3,
    DATA_4,
    DATA_5,
    buildBinary,
    graphDefinition,
    createRetentionHarness
};
