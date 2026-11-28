'use strict';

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

const UUID = '3f2b8c1e-5d4a-4e7b-9c6d-1a2b3c4d5e6f';
const OTHER_UUID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const FOLDER = `DocumentReference_4_0_0/${UUID}/`;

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

// The folder of a resource holds keys of two forms: {uuid}/{ms} (a value that is not in an array,
// and what was written before objects were kept per attachment) and {uuid}/{path}/{ms}. Whatever
// lists that folder has to read both, and to leave alone what it does not recognise.
describe('Base64DataManager reads both forms of live key', () => {
    test('deleting a resource removes the keys of both forms up to its timestamp', async () => {
        const { manager, live } = makeManager();
        const removed = [
            `${FOLDER}100`,
            `${FOLDER}content/0/attachment/100`,
            `${FOLDER}content/1/attachment/250`,
            `${FOLDER}extension/0/valueAttachment/200`,
            `${FOLDER}modifierExtension/2/valueAttachment/50`
        ];
        const kept = [
            `${FOLDER}300`,
            `${FOLDER}content/0/attachment/300`,
            `DocumentReference_4_0_0/${OTHER_UUID}/content/0/attachment/100`,
            `${FOLDER}content/0/../x/100`,
            `${FOLDER}extension/0/extension/0/valueAttachment/100`,
            `${FOLDER}content/0/attachment/not-a-number`
        ];
        for (const key of [...removed, ...kept]) {
            live.uploadedData[key] = 'x';
        }

        await manager.deleteLiveObjectAsync('DocumentReference', UUID, new Date(250));

        expect(Object.keys(live.uploadedData).sort()).toStrictEqual([...kept].sort());
    });

    test('the key of another resource is never taken for a key of this one', () => {
        const { manager } = makeManager();

        expect(manager._parseLiveKey(
            `DocumentReference_4_0_0/${OTHER_UUID}/content/0/attachment/100`,
            'DocumentReference', UUID
        )).toBeNull();
    });

    test.each([
        ['the earlier form', `${FOLDER}123`, { path: null, ms: 123 }],
        ['an attachment', `${FOLDER}content/4/attachment/456`,
            { path: 'content/4/attachment', ms: 456 }],
        ['an extension attachment', `${FOLDER}extension/0/valueAttachment/789`,
            { path: 'extension/0/valueAttachment', ms: 789 }]
    ])('reads the path and timestamp of %s', (name, key, expected) => {
        const { manager } = makeManager();

        expect(manager._parseLiveKey(key, 'DocumentReference', UUID)).toStrictEqual(expected);
    });
});
