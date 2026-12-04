const { afterAll, afterEach, beforeAll, beforeEach, jest } = require('@jest/globals');
const { commonBeforeEach, commonAfterEach, getTestContainer, mockHttpContext } = require('../../common');
const { MockS3Client } = require('../../export/mocks/s3Client');
const { CLOUD_STORAGE_CLIENTS } = require('../../../../constants');

const LIVE_BUCKET = 'test-document-reference-live-bucket';
const HISTORY_BUCKET = 'test-document-reference-history-bucket';

const ENV = {
    BASE64_FIELD_CLOUD_STORAGE_ENABLED: '1',
    BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED: '1',
    BASE64_FIELD_CLOUD_STORAGE_CLIENT: CLOUD_STORAGE_CLIENTS.S3_CLIENT,
    RESOURCE_BUCKET_NAME: LIVE_BUCKET,
    HISTORY_RESOURCE_CLOUD_STORAGE_CLIENT: CLOUD_STORAGE_CLIENTS.S3_CLIENT,
    HISTORY_RESOURCE_BUCKET_NAME: HISTORY_BUCKET,
    BASE64_FIELD_DATA_THRESHOLD_KB: '64'
};

/**
 * Synthetic attachment payload above the 64 KB threshold: 80 KB of one base64 character.
 * @param {string} char
 * @returns {string}
 */
const largeData = (char) => char.repeat(80 * 1024);

/**
 * Short label for a payload, so a failed comparison prints `Ax81920` instead of 80 KB.
 * @param {string|undefined} data
 * @returns {string}
 */
const labelOf = (data) => (typeof data === 'string' ? `${data[0]}x${data.length}` : String(data));

/**
 * @param {Object} resource
 * @returns {string[]} label of each `content[].attachment.data`, in order
 */
const contentLabels = (resource) => (resource.content || []).map((c) => labelOf(c.attachment && c.attachment.data));

const buildDocumentReference = ({ id, datas }) => ({
    resourceType: 'DocumentReference',
    id,
    meta: {
        source: 'https://test.example.com/source',
        security: [
            { system: 'https://www.icanbwell.com/owner', code: 'test' },
            { system: 'https://www.icanbwell.com/access', code: 'test' },
            { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'test' }
        ]
    },
    status: 'current',
    content: datas.map((data) => ({ attachment: { contentType: 'application/pdf', data } }))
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

/**
 * Registers the env, container reset and Mongo cleanup hooks for a DocumentReference
 * cloud-storage suite. Call once at the top of a `describe`.
 * @returns {{getRequestId: () => string}}
 */
const setUpDocumentReferenceBlobStorage = () => {
    let savedEnv;
    let requestId;
    beforeAll(() => {
        savedEnv = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
        Object.assign(process.env, ENV);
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
    beforeEach(async () => {
        await commonBeforeEach();
        requestId = mockHttpContext();
        // The container (and its mock buckets) is cached across tests; start each test empty.
        const container = getTestContainer();
        if (container) {
            container.base64FieldCloudStorageClient.uploadedData = {};
            container.historyResourceCloudStorageClient.uploadedData = {};
        }
    });
    afterEach(async () => {
        await commonAfterEach();
        jest.clearAllMocks();
    });
    return { getRequestId: () => requestId };
};

const drainPostRequest = async (requestId) => {
    await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId, timeoutInSeconds: 20 });
};

const readDocumentReferenceFromMongo = async (id) => {
    const fhirDb = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    return fhirDb.collection('DocumentReference_4_0_0').findOne({ id });
};

/**
 * @param {string} data
 * @returns {number} how many live-bucket objects hold exactly `data`
 */
const countLiveObjectsWith = (data) => Object.values(
    getTestContainer().base64FieldCloudStorageClient.uploadedData
).filter((stored) => stored === data).length;

module.exports = {
    buildDocumentReference,
    contentLabels,
    countLiveObjectsWith,
    drainPostRequest,
    labelOf,
    largeData,
    readDocumentReferenceFromMongo,
    registerMockClients,
    setUpDocumentReferenceBlobStorage
};
