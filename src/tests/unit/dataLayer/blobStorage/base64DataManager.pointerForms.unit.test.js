'use strict';

const { afterEach, describe, expect, test } = require('@jest/globals');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { MockS3Client } = require('../../../integration/export/mocks/s3Client');
const { ConfigManager } = require('../../../../utils/configManager');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');
const { BLOB_OP } = require('../../../../constants');

const ENV_KEYS = [
    'BASE64_FIELD_CLOUD_STORAGE_ENABLED',
    'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED',
    'BASE64_FIELD_DATA_THRESHOLD_KB'
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const UUID = '3f2b8c1e-5d4a-4e7b-9c6d-1a2b3c4d5e6f';
const STAMP = new Date('2026-03-04T05:06:07.123Z');

function makeManager() {
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '0';
    process.env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED = '1';
    const live = new MockS3Client({ bucketName: 'live', region: 'us-east-1' });
    const history = new MockS3Client({ bucketName: 'history', region: 'us-east-1' });
    const manager = new Base64DataManager({
        base64FieldCloudStorageClient: live,
        historyResourceCloudStorageClient: history,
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

// A pointer kept with the flag off and copied by a JSON patch holds its timestamp as text
describe('Base64DataManager reads a pointer whose lastUpdated is text', () => {
    test.each([
        ['a date', STAMP],
        ['an ISO string', STAMP.toISOString()]
    ])('the object of a pointer with %s is read', async (_name, lastUpdated) => {
        const { manager, live } = makeManager();
        const key = `DocumentReference_4_0_0/${UUID}/content/0/attachment/${STAMP.getTime()}`;
        live.uploadedData[key] = 'THE-BYTES';
        const document = {
            resourceType: 'DocumentReference', id: 'd1', _uuid: UUID, meta: {},
            content: [{
                attachment: {
                    _blobMeta: { hash: 'h', rawSize: 1, lastUpdated, path: 'content/0/attachment' }
                }
            }]
        };

        await manager.transformAsync(document, BLOB_OP.RETRIEVE, { requestId: 'pointer-forms' });

        expect(document.content[0].attachment.data).toBe('THE-BYTES');
    });

    test('a pointer with text for lastUpdated that is no date is read without data', async () => {
        const { manager } = makeManager();
        const document = {
            resourceType: 'DocumentReference', id: 'd1', _uuid: UUID, meta: {},
            content: [{
                attachment: {
                    _blobMeta: {
                        hash: 'h', rawSize: 1, lastUpdated: 'not a date',
                        path: 'content/0/attachment'
                    }
                }
            }]
        };

        await manager.transformAsync(document, BLOB_OP.RETRIEVE, { requestId: 'pointer-forms' });

        expect(document.content[0].attachment.data).toBeUndefined();
    });
});
