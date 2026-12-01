'use strict';

// What a request stashed for the leaves of one resource is found without going through what it
// stashed for the other resources of the same request (a $merge of many resources).

const { afterEach, describe, expect, test } = require('@jest/globals');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { MockS3Client } = require('../../../integration/export/mocks/s3Client');
const { ConfigManager } = require('../../../../utils/configManager');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');

const ENV_KEYS = [
    'BASE64_FIELD_CLOUD_STORAGE_ENABLED',
    'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED'
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const REQUEST = { requestId: 'stash-index' };
const CONTENT = ['content', '[]', 'attachment', 'data'];
const EXTENSION = ['extension', '[]', 'valueAttachment', 'data'];

function makeManager () {
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED = '1';
    const requestSpecificCache = new RequestSpecificCache();
    const manager = new Base64DataManager({
        base64FieldCloudStorageClient: new MockS3Client({ bucketName: 'l', region: 'r' }),
        historyResourceCloudStorageClient: new MockS3Client({ bucketName: 'h', region: 'r' }),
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

const indicesOf = (manager, uuid, segments) => manager
    ._stashedLeavesOf(REQUEST, uuid, segments)
    .map(({ indices, stashed }) => [indices[0], stashed.hash]);

describe('the stash of one resource of a request', () => {
    test('holds only its own leaves of that path, in document order', () => {
        const { manager } = makeManager();
        for (const index of [10, 2, 0]) {
            manager._stashOriginalData(REQUEST, 'u1', CONTENT, [index], { hash: `u1-${index}` });
        }
        manager._stashOriginalData(REQUEST, 'u2', CONTENT, [1], { hash: 'u2-1' });
        manager._stashOriginalData(REQUEST, 'u1', EXTENSION, [0], { hash: 'u1-extension' });

        expect(indicesOf(manager, 'u1', CONTENT))
            .toStrictEqual([[0, 'u1-0'], [2, 'u1-2'], [10, 'u1-10']]);
        expect(indicesOf(manager, 'u2', CONTENT)).toStrictEqual([[1, 'u2-1']]);
        expect(indicesOf(manager, 'u1', EXTENSION)).toStrictEqual([[0, 'u1-extension']]);
        expect(indicesOf(manager, 'u3', CONTENT)).toStrictEqual([]);
    });

    test('follows a leaf the matching moves, and keeps no position that is gone', () => {
        const { manager } = makeManager();
        manager._stashOriginalData(REQUEST, 'u1', CONTENT, [0], { hash: 'moved' });
        const requestLeaf = manager._stashedLeavesOf(REQUEST, 'u1', CONTENT)[0];

        manager._moveStashToMatches(REQUEST, [
            { dataSegments: CONTENT, requestLeaf, target: { indices: [3] }, act: false }
        ]);

        expect(indicesOf(manager, 'u1', CONTENT)).toStrictEqual([[3, 'moved']]);
    });

    test('is empty once the request cache is cleared', async () => {
        const { manager, requestSpecificCache } = makeManager();
        manager._stashOriginalData(REQUEST, 'u1', CONTENT, [0], { hash: 'h' });

        await requestSpecificCache.clearAsync({ requestId: REQUEST.requestId });

        expect(indicesOf(manager, 'u1', CONTENT)).toStrictEqual([]);
    });
});
