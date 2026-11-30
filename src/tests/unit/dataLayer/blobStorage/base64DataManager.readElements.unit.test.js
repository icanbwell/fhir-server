'use strict';

// A PUT remembers what it read at each position of an attachment array, in the cache of its own
// request: nothing of it is left once the request is cleaned up, and another request starts empty.

const { afterEach, describe, expect, test } = require('@jest/globals');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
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
const CACHE_NAME = 'base64DataManager.readElement';

function makeManager (documentReferenceFlag) {
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '1';
    if (documentReferenceFlag) {
        process.env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED = '1';
    } else {
        delete process.env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED;
    }
    const requestSpecificCache = new RequestSpecificCache();
    const manager = new Base64DataManager({
        base64FieldCloudStorageClient: new MockS3Client({
            bucketName: 'live', region: 'us-east-1'
        }),
        historyResourceCloudStorageClient: new MockS3Client({
            bucketName: 'history', region: 'us-east-1'
        }),
        configManager: new ConfigManager(),
        requestSpecificCache,
        preSaveManager: new PreSaveManager({ preSaveHandlers: [] })
    });
    return { manager, requestSpecificCache };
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

const pointer = {
    hash: 'synthetic-hash', rawSize: 2, lastUpdated: new Date('2026-07-10T00:00:01.000Z')
};
// the second element holds no attachment: its position is remembered too
const stored = {
    resourceType: 'DocumentReference', id: 'd1', _uuid: 'uuid-d1',
    content: [
        { attachment: { contentType: 'text/plain', title: 'a', _blobMeta: pointer } },
        { format: { code: 'synthetic' } }
    ]
};
const contentKeys = (map) => [...map.keys()].filter((key) => key.includes('|content/'));

describe('the elements a PUT read', () => {
    test('are remembered by position for its request and gone after its clean-up', async () => {
        const { manager, requestSpecificCache } = makeManager(true);

        await manager.rememberReadElementsAsync(stored, { requestId: 'put-1' });
        const read = requestSpecificCache.getMap({ requestId: 'put-1', name: CACHE_NAME });
        const other = requestSpecificCache.getMap({ requestId: 'put-2', name: CACHE_NAME });
        const remembered = contentKeys(read);
        const otherSize = other.size;
        await requestSpecificCache.clearAsync({ requestId: 'put-1' });

        expect(remembered).toStrictEqual([
            'uuid-d1|content/0/attachment/data', 'uuid-d1|content/1/attachment/data'
        ]);
        expect(read.get(remembered[0])).toStrictEqual(expect.any(String));
        expect(read.get(remembered[0])).not.toBe(read.get(remembered[1]));
        expect(otherSize).toBe(0);
        expect(requestSpecificCache.getRequestIds()).not.toContain('put-1');
    });

    test('are not remembered with the DocumentReference flag off', async () => {
        const { manager, requestSpecificCache } = makeManager(false);

        await manager.rememberReadElementsAsync(stored, { requestId: 'put-1' });

        expect(requestSpecificCache.getRequestIds()).not.toContain('put-1');
    });
});
