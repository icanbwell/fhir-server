const { MockS3Client } = require('../../export/mocks/s3Client');
const { CLOUD_STORAGE_CLIENTS } = require('../../../../constants');

// 80 KB string — exceeds the 64 KB default threshold and triggers S3 offload.
const LARGE_DATA = 'A'.repeat(80 * 1024);
// 1 KB string — stays inline.
const SMALL_DATA = 'B'.repeat(1024);
// 70 KB replacement payload — also above threshold, used to test PUT-overwriting an externalized Binary.
const ALT_LARGE_DATA = 'C'.repeat(70 * 1024);
// 1 KB replacement payload — also below threshold, used to test PATCH on a never-externalized Binary.
const ALT_SMALL_DATA = 'D'.repeat(1024);
// Short, valid base64 stand-in swapped over the real `data` before a whole-resource
// toHaveResponse comparison. The matcher walks the `data` string char-by-char and
// FHIR-validates the body, which is pathologically slow on an 80 KB payload; the real
// content is asserted separately with a direct string compare.
const DATA_PLACEHOLDER = 'AAAA';

/**
 * Build a Binary resource fixture with deterministic id + access tag so we can identify it in Mongo.
 */
const buildBinary = ({ id, data }) => ({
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

/**
 * Whole-resource shape the server returns for a Binary created by `buildBinary` above.
 * `id` is injected per-test (server-generated on POST); `meta.lastUpdated` is stripped by
 * the toHaveResponse matcher. The `meta.security` tag ids are the deterministic UUIDv5
 * values preSave derives from system|code, so they are stable across runs.
 */
const buildExpectedBinary = ({ id, data, versionId = '1' }) => ({
    resourceType: 'Binary',
    id,
    meta: {
        versionId,
        source: 'https://test.example.com/source',
        security: [
            { id: '393b248d-39c0-5a90-8833-2ba9ad8e78fc', system: 'https://www.icanbwell.com/owner', code: 'test' },
            { id: 'ef7e6bf0-3950-5433-b871-0fc6a7e1573e', system: 'https://www.icanbwell.com/access', code: 'test' },
            { id: '48850590-7eb6-51cd-8556-5c574aad2782', system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'test' }
        ]
    },
    contentType: 'application/pdf',
    data
});

const LIVE_BUCKET = 'test-base64-live-bucket';
const HISTORY_BUCKET = 'test-base64-history-bucket';

/**
 * Point the process env at the mock S3 live and history buckets with the default 64 KB threshold,
 * returning the previous values so they can be restored with `restoreBlobStorageEnv`.
 */
const applyBlobStorageEnv = () => {
    const savedEnv = {
        BASE64_FIELD_CLOUD_STORAGE_ENABLED: process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED,
        BASE64_FIELD_CLOUD_STORAGE_CLIENT: process.env.BASE64_FIELD_CLOUD_STORAGE_CLIENT,
        RESOURCE_BUCKET_NAME: process.env.RESOURCE_BUCKET_NAME,
        HISTORY_RESOURCE_CLOUD_STORAGE_CLIENT: process.env.HISTORY_RESOURCE_CLOUD_STORAGE_CLIENT,
        HISTORY_RESOURCE_BUCKET_NAME: process.env.HISTORY_RESOURCE_BUCKET_NAME,
        BASE64_FIELD_DATA_THRESHOLD_KB: process.env.BASE64_FIELD_DATA_THRESHOLD_KB
    };
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.BASE64_FIELD_CLOUD_STORAGE_CLIENT = CLOUD_STORAGE_CLIENTS.S3_CLIENT;
    process.env.RESOURCE_BUCKET_NAME = LIVE_BUCKET;
    process.env.HISTORY_RESOURCE_CLOUD_STORAGE_CLIENT = CLOUD_STORAGE_CLIENTS.S3_CLIENT;
    process.env.HISTORY_RESOURCE_BUCKET_NAME = HISTORY_BUCKET;
    process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '64';
    return savedEnv;
};

/**
 * Restore the env values captured by `applyBlobStorageEnv`.
 */
const restoreBlobStorageEnv = (savedEnv) => {
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
};

/**
 * Container registration callback that swaps the live and history cloud storage clients for in-process MockS3Clients.
 */
const registerMockClients = (c) => {
    c.register('base64FieldCloudStorageClient', (cc) => {
        if (cc.configManager.base64FieldCloudStorageClient === CLOUD_STORAGE_CLIENTS.S3_CLIENT) {
            return new MockS3Client({
                bucketName: cc.configManager.resourceBucketName,
                region: cc.configManager.awsRegion
            });
        }
        return null;
    });
    c.register('historyResourceCloudStorageClient', (cc) => {
        if (cc.configManager.historyResourceCloudStorageClient === CLOUD_STORAGE_CLIENTS.S3_CLIENT) {
            return new MockS3Client({
                bucketName: cc.configManager.historyResourceBucketName,
                region: cc.configManager.awsRegion
            });
        }
        return null;
    });
    return c;
};

/**
 * The container (and therefore the MockS3Client instances) is cached across tests.
 * Reset the in-memory uploadedData maps so each test starts with empty buckets.
 */
const resetMockBuckets = (container) => {
    if (container) {
        const liveClient = container.base64FieldCloudStorageClient;
        const historyClient = container.historyResourceCloudStorageClient;
        if (liveClient) { liveClient.uploadedData = {}; liveClient.copyCalls = []; }
        if (historyClient) { historyClient.uploadedData = {}; historyClient.copyCalls = []; }
    }
};

/**
 * Drain the post-request processor before the next HTTP request runs in the same test.
 * Because `mockHttpContext` reuses a fixed requestId, two consecutive writes (PUT + PATCH,
 * or PUT + PUT) would otherwise share one post-request queue — and the still-running
 * loop from the first request swallows the second request's history task before its
 * scheduling closure adds the new entry. Awaiting the processor to fully drain between
 * writes restores the per-request isolation the live server gets naturally.
 */
const drainPostRequestAsync = async (container, requestId) => {
    await container.postRequestProcessor.waitTillDoneAsync({ requestId, timeoutInSeconds: 20 });
};

const readBinaryFromMongo = async (container, idOrUuid) => {
    const fhirDb = await container.mongoDatabaseManager.getClientDbAsync();
    const docs = await fhirDb
        .collection('Binary_4_0_0')
        .find({ $or: [{ id: idOrUuid }, { _uuid: idOrUuid }] })
        .toArray();
    return docs[0];
};

const readBinaryHistoryFromMongo = async (container) => {
    const historyDb = await container.mongoDatabaseManager.getResourceHistoryDbAsync();
    return historyDb.collection('Binary_4_0_0_History').find({}).toArray();
};

// Live-bucket key for a Binary doc: `{ResourceType}_4_0_0/{uuid}/{lastUpdatedEpochMs}`. The live
// key is timestamped (not a bare uuid) and rotates on every PUT/PATCH, so it must be derived
// from the doc's current `_blobMeta.lastUpdated` rather than hardcoded.
const liveKeyOf = (doc) => `Binary_4_0_0/${doc._uuid}/${doc._blobMeta.lastUpdated.getTime()}`;

const historyKeysFor = (historyClient, uuid) =>
    Object.keys(historyClient.uploadedData).filter(k => k.startsWith(`Binary_4_0_0_History/${uuid}/`));

// History-collection snapshots for a uuid, sorted ascending by versionId.
const historySnapshotsFor = async (container, uuid) => {
    const docs = await readBinaryHistoryFromMongo(container);
    return docs
        .filter(d => d.resource && d.resource._uuid === uuid)
        .map(d => d.resource)
        .sort((a, b) => parseInt(a.meta.versionId, 10) - parseInt(b.meta.versionId, 10));
};

module.exports = {
    LARGE_DATA,
    SMALL_DATA,
    ALT_LARGE_DATA,
    ALT_SMALL_DATA,
    DATA_PLACEHOLDER,
    buildBinary,
    buildExpectedBinary,
    LIVE_BUCKET,
    HISTORY_BUCKET,
    applyBlobStorageEnv,
    restoreBlobStorageEnv,
    registerMockClients,
    resetMockBuckets,
    drainPostRequestAsync,
    readBinaryFromMongo,
    readBinaryHistoryFromMongo,
    liveKeyOf,
    historyKeysFor,
    historySnapshotsFor
};
