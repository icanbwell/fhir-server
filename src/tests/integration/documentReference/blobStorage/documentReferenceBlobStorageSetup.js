const { afterAll, afterEach, beforeAll, beforeEach, jest } = require('@jest/globals');
const supertest = require('supertest');
const { commonBeforeEach, commonAfterEach, createTestApp, getTestContainer, mockHttpContext } = require('../../common');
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

const DOCUMENT_REFERENCE_FLAG = 'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED';

const attachmentExtensions = (url, datas) => datas.map((data) => ({
    url,
    valueAttachment: { contentType: 'application/pdf', data }
}));

/**
 * @param {{id: string, datas: Array<string|undefined>, extension?: string[], modifierExtension?: string[]}} args
 * `datas`: `content[].attachment.data`; `extension` / `modifierExtension`: root `valueAttachment.data`
 */
const buildDocumentReference = ({ id, datas, extension, modifierExtension }) => ({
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
    content: datas.map((data) => ({ attachment: { contentType: 'application/pdf', data } })),
    ...(extension ? { extension: attachmentExtensions('https://example.com/extension', extension) } : {}),
    ...(modifierExtension
        ? { modifierExtension: attachmentExtensions('https://example.com/modifier-extension', modifierExtension) }
        : {})
});

const ATTACHMENTS_AT = {
    content: (resource) => (resource.content || []).map((content) => content.attachment),
    extension: (resource) => (resource.extension || []).map((extension) => extension.valueAttachment),
    modifierExtension: (resource) => (resource.modifierExtension || []).map((extension) => extension.valueAttachment)
};

const byAttachmentPath = (resource, fn) => Object.fromEntries(
    Object.entries(ATTACHMENTS_AT).map(([path, attachmentsOf]) => [path, attachmentsOf(resource).map(fn)])
);

/**
 * @param {Object} resource
 * @returns {{content: string[], extension: string[], modifierExtension: string[]}} label of each attachment `data`
 */
const attachmentLabels = (resource) => byAttachmentPath(resource, (attachment) => labelOf(attachment && attachment.data));

/**
 * How each attachment of a stored document keeps its data: `gridfs` (`_file_id`), `live` (`_blobMeta`),
 * `inline` (`data`), `none`; any other combination lists the fields found.
 * @param {Object} stored Mongo document
 * @returns {{content: string[], extension: string[], modifierExtension: string[]}}
 */
const storedForms = (stored) => byAttachmentPath(stored, (attachment) => {
    const found = ['_file_id', '_blobMeta', 'data'].filter((field) => attachment[field] !== undefined);
    const forms = { _file_id: 'gridfs', _blobMeta: 'live', data: 'inline' };
    return found.length === 0 ? 'none' : found.length === 1 ? forms[found[0]] : found.join('+');
});

/**
 * @returns {Promise<{id: string, filename: string, active: boolean}[]>} the GridFS files, sorted by filename
 */
const gridFsFiles = async () => {
    const fhirDb = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    const files = await fhirDb.collection('fs.files').find({}).sort({ filename: 1 }).toArray();
    return files.map((file) => ({
        id: String(file._id),
        filename: file.filename,
        active: file.metadata && file.metadata.active
    }));
};

/**
 * Mock buckets shared by the apps of {@link createRequestWithFlag}.
 * @returns {{live: MockS3Client, history: MockS3Client}}
 */
const createSharedMockClients = () => ({
    live: new MockS3Client({ bucketName: LIVE_BUCKET, region: 'us-east-1' }),
    history: new MockS3Client({ bucketName: HISTORY_BUCKET, region: 'us-east-1' })
});

/**
 * A new app with the DocumentReference flag on or off and the given buckets. `Base64DataManager`
 * reads the flags when the container builds it and `createTestRequest` keeps its first app, so a
 * flag change inside a test needs a new app.
 * @param {boolean} enabled
 * @param {{live: MockS3Client, history: MockS3Client}} clients
 * @param {(c: SimpleContainer) => void} [fnUpdateContainer] more registrations for this app
 * @returns {import('supertest').SuperTest}
 */
const createRequestWithFlag = (enabled, { live, history }, fnUpdateContainer) => {
    process.env[DOCUMENT_REFERENCE_FLAG] = enabled ? '1' : '0';
    return supertest(createTestApp((c) => {
        c.register('base64FieldCloudStorageClient', () => live);
        c.register('historyResourceCloudStorageClient', () => history);
        if (fnUpdateContainer) {
            fnUpdateContainer(c);
        }
        return c;
    }));
};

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
    attachmentLabels,
    buildDocumentReference,
    contentLabels,
    countLiveObjectsWith,
    createRequestWithFlag,
    createSharedMockClients,
    drainPostRequest,
    gridFsFiles,
    labelOf,
    largeData,
    readDocumentReferenceFromMongo,
    registerMockClients,
    setUpDocumentReferenceBlobStorage,
    storedForms
};
