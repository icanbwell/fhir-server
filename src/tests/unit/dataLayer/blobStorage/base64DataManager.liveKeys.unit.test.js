'use strict';

const {
    afterEach, beforeEach, describe, expect, jest: jestObj, test
} = require('@jest/globals');

// Not hoisted (aliased `jest`, as in the other unit tests that mock logging): it has to come
// before the manager is required, which takes its log functions at load
jestObj.mock('../../../../operations/common/logging', () => ({
    ...jestObj.requireActual('../../../../operations/common/logging'),
    logWarn: jestObj.fn()
}));

const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { MockS3Client } = require('../../../integration/export/mocks/s3Client');
const { ConfigManager } = require('../../../../utils/configManager');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');
const { BLOB_OP } = require('../../../../constants');
const { InvalidLiveObjectPathError } = require('../../../../utils/liveObjectKey');
const { logWarn } = require('../../../../operations/common/logging');

const ENV_KEYS = [
    'BASE64_FIELD_CLOUD_STORAGE_ENABLED',
    'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED',
    'BASE64_FIELD_DATA_THRESHOLD_KB'
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const UUID = '3f2b8c1e-5d4a-4e7b-9c6d-1a2b3c4d5e6f';
const MS = 1700000000123;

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
    return { manager, live, history };
}

beforeEach(() => {
    logWarn.mockClear();
});

afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
});

describe('Base64DataManager live keys', () => {
    // Before and after the keys were built by the resolver: the key a value that is not in an array
    // has always had, and the folder every key of a resource sits in
    test.each([
        ['Binary', 'Binary', 'Binary_4_0_0'],
        ['DocumentReference, no attachment path', 'DocumentReference', 'DocumentReference_4_0_0']
    ])('%s keeps the key {Type}_4_0_0/{uuid}/{ms}', (name, resourceType, folderOfType) => {
        const { manager } = makeManager();

        expect(manager._buildLiveKey(resourceType, UUID, MS)).toBe(`${folderOfType}/${UUID}/${MS}`);
        expect(manager._buildLiveFolderKey(resourceType, UUID)).toBe(`${folderOfType}/${UUID}/`);
    });

    test.each([
        ['a type that has no configured paths', 'Patient', UUID, MS],
        ['a uuid that would leave the folder', 'Binary', `${UUID}/../x`, MS],
        ['a timestamp that is not one', 'Binary', UUID, null]
    ])('does not build a key for %s', (name, resourceType, uuid, ms) => {
        const { manager } = makeManager();

        expect(() => manager._buildLiveKey(resourceType, uuid, ms))
            .toThrow(InvalidLiveObjectPathError);
    });

    describe('a sidecar with no usable lastUpdated', () => {
        test('RETRIEVE reads the leaf without data and does not fail', async () => {
            const { manager, live } = makeManager();
            const binary = {
                resourceType: 'Binary', id: 'b1', _uuid: UUID, meta: {},
                _blobMeta: { hash: 'h', rawSize: 1 }
            };

            const result = await manager.transformAsync(binary, BLOB_OP.RETRIEVE);

            expect(result.data).toBeUndefined();
            expect(Object.keys(live.uploadedData)).toStrictEqual([]);
        });

        test('the warning names the resource and the reason, and carries no data', async () => {
            const { manager } = makeManager();
            const binary = {
                resourceType: 'Binary', id: 'b1', _uuid: UUID, meta: {},
                data: 'QUJD', _blobMeta: { hash: 'hash-of-the-payload', rawSize: 1 }
            };

            await manager.transformAsync({ ...binary, data: undefined }, BLOB_OP.RETRIEVE);

            expect(logWarn).toHaveBeenCalledTimes(1);
            const [, args] = logWarn.mock.calls[0];
            expect(Object.keys(args).sort())
                .toStrictEqual(['reason', 'resourceType', 'source', 'uuid']);
            expect(JSON.stringify(logWarn.mock.calls[0])).not.toContain(binary.data);
        });

        test('DELETE does not fail: the bytes are taken as gone', async () => {
            const { manager } = makeManager();
            const binary = {
                resourceType: 'Binary', id: 'b1', _uuid: UUID, meta: {},
                _blobMeta: { hash: 'h', rawSize: 1 }
            };

            await expect(manager.transformAsync(binary, BLOB_OP.DELETE)).resolves.toBe(binary);
        });
    });
});
