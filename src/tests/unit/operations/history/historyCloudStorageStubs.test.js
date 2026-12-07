const { describe, expect, jest, test } = require('@jest/globals');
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
    test('names the MongoDB history collection of the type', () => {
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
