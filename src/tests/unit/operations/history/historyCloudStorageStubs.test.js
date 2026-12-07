const { beforeEach, describe, expect, jest, test } = require('@jest/globals');
// kept before the require so the mock applies whether or not it is hoisted
jest.mock('../../../../operations/common/logging', () => ({ logWarn: jest.fn() }));
const { logWarn } = require('../../../../operations/common/logging');
const {
    historyCloudStorageCollection,
    cloudStorageStubPath,
    downloadCloudStorageStubsAsync
} = require('../../../../operations/history/historyCloudStorageStubs');

const COLLECTION = 'Binary_4_0_0_History';
const STUB = { id: 'b1', resource: { _uuid: 'u1', meta: { versionId: '1' } }, _ref: 'f1' };
const INLINE = { id: 'b2', resource: { _uuid: 'u2', resourceType: 'Binary', meta: { versionId: '1' } } };
const STUB_PATH = 'Binary_4_0_0_History/u1/f1.json';

const fakeClient = () => ({
    downloadInBatchAsync: jest.fn().mockResolvedValue({ [STUB_PATH]: '{}' })
});

describe('historyCloudStorageCollection', () => {
    test('is the history-bucket prefix of the type, which equals its MongoDB history collection name', () => {
        expect(historyCloudStorageCollection('Binary')).toBe('Binary_4_0_0_History');
    });
});

describe('cloudStorageStubPath', () => {
    test.each([
        ['a stub', STUB, STUB_PATH],
        ['an entry without _ref', INLINE, null]
    ])('returns the cloud storage path of %s', (_name, entry, expected) => {
        expect(cloudStorageStubPath({ collectionName: COLLECTION, entry })).toBe(expected);
    });
});

describe('downloadCloudStorageStubsAsync', () => {
    test.each([
        ['no client', null, true, [STUB], {}, null],
        ['type not enabled', fakeClient(), false, [STUB], {}, null],
        ['no stubs', fakeClient(), true, [INLINE], {}, null],
        [
            'stubs',
            fakeClient(),
            true,
            [STUB, INLINE],
            { [STUB_PATH]: '{}' },
            { filePaths: [STUB_PATH], batch: 10 }
        ]
    ])('%s', async (_name, client, enabledForType, entries, expected, expectedCall) => {
        const result = await downloadCloudStorageStubsAsync({
            cloudStorageClient: client,
            enabledForType,
            batchSize: 10,
            collectionName: COLLECTION,
            entries
        });

        expect(result).toStrictEqual(expected);
        if (client) {
            if (expectedCall) {
                expect(client.downloadInBatchAsync).toHaveBeenCalledWith(expectedCall);
            } else {
                expect(client.downloadInBatchAsync).not.toHaveBeenCalled();
            }
        }
    });
});

describe('downloadCloudStorageStubsAsync missing entries', () => {
    const OTHER_STUB = { id: 'e3', resource: { _uuid: 'uuid-2' }, _ref: 'file-2' };
    const OTHER_PATH = `${COLLECTION}/uuid-2/file-2.json`;

    beforeEach(() => {
        logWarn.mockClear();
    });

    test.each([
        ['an absent path', { [STUB_PATH]: '{}' }],
        ['a null value', { [STUB_PATH]: '{}', [OTHER_PATH]: null }]
    ])('warns with the counts when %s is not found', async (_name, downloaded) => {
        const client = { downloadInBatchAsync: jest.fn().mockResolvedValue(downloaded) };

        await downloadCloudStorageStubsAsync({
            cloudStorageClient: client,
            enabledForType: true,
            batchSize: 10,
            collectionName: COLLECTION,
            entries: [STUB, OTHER_STUB]
        });

        expect(logWarn).toHaveBeenCalledWith('History cloud storage entries missing', {
            collectionName: COLLECTION,
            requested: 2,
            found: 1
        });
    });

    test('does not warn when every stub is found', async () => {
        const client = {
            downloadInBatchAsync: jest.fn().mockResolvedValue({ [STUB_PATH]: '{}', [OTHER_PATH]: '{}' })
        };

        await downloadCloudStorageStubsAsync({
            cloudStorageClient: client,
            enabledForType: true,
            batchSize: 10,
            collectionName: COLLECTION,
            entries: [STUB, OTHER_STUB]
        });

        expect(logWarn).not.toHaveBeenCalled();
    });
});
