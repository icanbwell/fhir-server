'use strict';

// A write that fails after the matching has moved what the request stashed to other positions
// deletes only the objects the request uploaded: the exact keys it stashed, never the object an
// attachment of the request still points to because it was sent unchanged.

const { afterEach, describe, expect, test } = require('@jest/globals');
const deepcopy = require('deepcopy');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { computeContentHashAsync } = require('../../../../utils/contentHash');
const { MockS3Client } = require('../../../integration/export/mocks/s3Client');
const { ConfigManager } = require('../../../../utils/configManager');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');

const ENV_KEYS = [
    'BASE64_FIELD_CLOUD_STORAGE_ENABLED',
    'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED',
    'BASE64_FIELD_DATA_THRESHOLD_KB'
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const UUID = '7a1c2e3d-4b5f-4a6e-8d7c-9b0a1f2e3d4c';
const FOLDER = `DocumentReference_4_0_0/${UUID}/`;
const REQUEST = { requestId: 'rollback-after-match' };
const DATA_SEGMENTS = ['content', '[]', 'attachment', 'data'];
const bytesOf = (n) => String.fromCharCode(65 + n).repeat(64);

function makeManager () {
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '0';
    process.env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED = '1';
    const live = new MockS3Client({ bucketName: 'live', region: 'us-east-1' });
    const manager = new Base64DataManager({
        base64FieldCloudStorageClient: live,
        historyResourceCloudStorageClient: new MockS3Client({ bucketName: 'h', region: 'r' }),
        configManager: new ConfigManager(),
        requestSpecificCache: new RequestSpecificCache(),
        preSaveManager: new PreSaveManager({ preSaveHandlers: [] })
    });
    return { manager, live };
}

afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
});

const pointerTo = async (n, ms, path) => ({
    hash: await computeContentHashAsync(bytesOf(n)), rawSize: 1, lastUpdated: new Date(ms), path
});
const attachment = async (title, n, ms, path) => ({
    attachment: { contentType: 'text/plain', title, _blobMeta: await pointerTo(n, ms, path) }
});
const documentOf = (...content) => ({
    resourceType: 'DocumentReference', id: 'd1', _uuid: UUID, meta: {}, content
});
const fingerprintOf = (manager, element) => manager._fingerprintLeafElementAsync(
    { content: [element] }, DATA_SEGMENTS, [0], '_blobMeta'
);

describe('a write that fails after the matching moved the stash', () => {
    test('deletes the object the request uploaded and keeps the one it sent unchanged',
        async () => {
        const { manager, live } = makeManager();
        // stored: one attachment, its object committed under content/0
        const committedKey = `${FOLDER}content/0/attachment/1000`;
        live.uploadedData[committedKey] = bytesOf(1);
        const kept = await attachment('kept', 1, 1000, 'content/0/attachment');
        const current = documentOf(deepcopy(kept));
        // the request: a new attachment first (uploaded under content/0 at 5000), then the stored
        // one sent again unchanged (its pointer is the committed object)
        const ownKey = `${FOLDER}content/0/attachment/5000`;
        live.uploadedData[ownKey] = bytesOf(2);
        const added = await attachment('added', 2, 5000, 'content/0/attachment');
        const requestDocument = documentOf(deepcopy(added), deepcopy(kept));
        manager._stashOriginalData(REQUEST, UUID, DATA_SEGMENTS, [0], {
            hash: added.attachment._blobMeta.hash, content: bytesOf(2), changed: true,
            rawSize: 1, lastUpdated: new Date(5000), path: 'content/0/attachment',
            bodyFingerprint: await fingerprintOf(manager, added)
        });
        manager._stashOriginalData(REQUEST, UUID, DATA_SEGMENTS, [1], {
            hash: kept.attachment._blobMeta.hash, content: bytesOf(1), changed: false,
            rawSize: 1, lastUpdated: new Date(1000), path: 'content/0/attachment',
            bodyFingerprint: await fingerprintOf(manager, kept)
        });
        // the merge puts the stored attachment first and the new one after it
        const merged = documentOf(deepcopy(kept), deepcopy(added));
        await manager.resolveWriteForExternalizedDataChange(
            merged, current, REQUEST, (stored) => deepcopy(stored)
        );

        // the write then fails: the rollback gets the document of the request
        await manager.deleteOwnUploadedLiveObjectsAsync(requestDocument, REQUEST);

        expect(Object.keys(live.uploadedData)).toContain(committedKey);
        expect(Object.keys(live.uploadedData)).not.toContain(ownKey);
    });
});
