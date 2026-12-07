const { beforeEach, describe, expect, jest, test } = require('@jest/globals');
// kept before the require so the mock applies whether or not it is hoisted
jest.mock('../../../../operations/common/logging', () => ({ logWarn: jest.fn() }));
jest.mock('../../../../utils/metrics', () => ({
    recordHistoryStubDownload: jest.fn(),
    recordHistoryStubDownloadError: jest.fn()
}));
const { logWarn } = require('../../../../operations/common/logging');
const metrics = require('../../../../utils/metrics');
const {
    historyCloudStoragePrefix,
    cloudStorageStubPath,
    downloadCloudStorageStubsAsync,
    downloadStubAsync,
    isCloudStorageHistoryEnabled,
    isCloudStorageStubType
} = require('../../../../operations/history/historyCloudStorageStubs');

const PREFIX = 'Binary_4_0_0_History';
// synthetic ids in the shape real stubs carry: `_uuid` and `_ref` are both UUIDs
const UUID_1 = '0b6f1d2e-3c4a-4b5d-8e6f-7a8b9c0d1e2f';
const UUID_2 = '1c7a2e3f-4d5b-4c6e-9f7a-8b9c0d1e2f3a';
const FILE_1 = '2d8b3f4a-5e6c-4d7f-8a8b-9c0d1e2f3a4b';
const FILE_2 = '3e9c4a5b-6f7d-4e8a-9b9c-0d1e2f3a4b5c';
const STUB = { id: 'b1', resource: { _uuid: UUID_1, meta: { versionId: '1' } }, _ref: FILE_1 };
const INLINE = { id: 'b2', resource: { _uuid: UUID_2, resourceType: 'Binary', meta: { versionId: '1' } } };
const STUB_PATH = `Binary_4_0_0_History/${UUID_1}/${FILE_1}.json`;

const fakeClient = () => ({
    downloadInBatchAsync: jest.fn().mockResolvedValue({ [STUB_PATH]: '{}' })
});

const download = (client, entries) =>
    downloadCloudStorageStubsAsync({
        cloudStorageClient: client,
        batchSize: 10,
        resourceType: 'Binary',
        cloudStoragePrefix: PREFIX,
        entries
    });

beforeEach(() => {
    jest.clearAllMocks();
});

describe('historyCloudStoragePrefix', () => {
    test('is the history-bucket prefix of the type, which equals its MongoDB history collection name', () => {
        expect(historyCloudStoragePrefix('Binary')).toBe('Binary_4_0_0_History');
    });
});

describe('cloudStorageStubPath', () => {
    test.each([
        ['a stub', STUB, STUB_PATH],
        ['a stub whose _ref is not a uuid but is a safe name', { ...STUB, _ref: 'file_1.v2' },
            `${PREFIX}/${UUID_1}/file_1.v2.json`],
        ['an entry without _ref', INLINE, null],
        ['a stub without resource._uuid', { id: 'b3', resource: { meta: {} }, _ref: FILE_1 }, null],
        ['a stub without resource', { id: 'b4', _ref: FILE_1 }, null],
        ['a stub with an empty _ref', { ...STUB, _ref: '' }, null],
        ['a stub with an empty _uuid', { ...STUB, resource: { _uuid: '' } }, null],
        ['a stub whose _uuid is not a uuid', { ...STUB, resource: { _uuid: 'u1' } }, null],
        ['a stub whose _uuid holds a uuid and a path', { ...STUB, resource: { _uuid: `../${UUID_1}` } }, null],
        ['a stub whose _ref has a slash', { ...STUB, _ref: 'a/b' }, null],
        ['a stub whose _ref has ..', { ...STUB, _ref: '..' }, null],
        ['a stub whose _ref has .. inside a name', { ...STUB, _ref: 'a..b' }, null],
        ['a stub whose _ref is not a string', { ...STUB, _ref: 42 }, null]
    ])('returns the cloud storage path of %s', (_name, entry, expected) => {
        expect(cloudStorageStubPath({ cloudStoragePrefix: PREFIX, entry })).toBe(expected);
    });
});

describe('downloadCloudStorageStubsAsync', () => {
    test.each([
        ['no client and no stubs', null, [INLINE], {}, null],
        ['no stubs', fakeClient(), [INLINE], {}, null],
        [
            'stubs',
            fakeClient(),
            [STUB, INLINE],
            { [STUB_PATH]: '{}' },
            { filePaths: [STUB_PATH], batch: 10 }
        ]
    ])('%s', async (_name, client, entries, expected, expectedCall) => {
        const result = await download(client, entries);

        expect(result).toStrictEqual(expected);
        if (client) {
            if (expectedCall) {
                expect(client.downloadInBatchAsync).toHaveBeenCalledWith(expectedCall);
            } else {
                expect(client.downloadInBatchAsync).not.toHaveBeenCalled();
            }
        }
    });

    test('returns {} when the client returns no response at all', async () => {
        const client = { downloadInBatchAsync: jest.fn().mockResolvedValue(null) };

        const result = await download(client, [STUB]);

        expect(result).toStrictEqual({});
        expect(metrics.recordHistoryStubDownload).toHaveBeenCalledWith('Binary', 1, 0, expect.any(Number));
    });

    test('does not record the metric when nothing is downloaded', async () => {
        await download(fakeClient(), [INLINE]);

        expect(metrics.recordHistoryStubDownload).not.toHaveBeenCalled();
    });
});

describe('downloadCloudStorageStubsAsync missing entries', () => {
    const OTHER_STUB = { id: 'e3', resource: { _uuid: UUID_2 }, _ref: FILE_2 };
    const OTHER_PATH = `${PREFIX}/${UUID_2}/${FILE_2}.json`;

    test.each([
        ['an absent path', { [STUB_PATH]: '{}' }],
        ['a null value', { [STUB_PATH]: '{}', [OTHER_PATH]: null }]
    ])('warns and records the counts when %s is not found', async (_name, downloaded) => {
        const client = { downloadInBatchAsync: jest.fn().mockResolvedValue(downloaded) };

        await download(client, [STUB, OTHER_STUB]);

        expect(logWarn).toHaveBeenCalledWith('History cloud storage entries missing', {
            resourceType: 'Binary',
            requested: 2,
            found: 1
        });
        expect(metrics.recordHistoryStubDownload).toHaveBeenCalledWith('Binary', 2, 1, expect.any(Number));
    });

    test('records every stub as found and does not warn when every stub is found', async () => {
        const client = {
            downloadInBatchAsync: jest.fn().mockResolvedValue({ [STUB_PATH]: '{}', [OTHER_PATH]: '{}' })
        };

        await download(client, [STUB, OTHER_STUB]);

        expect(logWarn).not.toHaveBeenCalled();
        expect(metrics.recordHistoryStubDownload).toHaveBeenCalledWith('Binary', 2, 2, expect.any(Number));
    });
});

describe('downloadCloudStorageStubsAsync for a type held in cloud storage', () => {
    test.each([
        ['there is no cloud storage client', null, [STUB, INLINE], 'History cloud storage client is not configured'],
        [
            'a stub is malformed',
            fakeClient(),
            [STUB, { ...STUB, _ref: '../other' }],
            'History cloud storage entry is malformed'
        ]
    ])('fails the read when %s', async (_name, client, entries, message) => {
        await expect(download(client, entries)).rejects.toThrow(message);

        if (client) {
            expect(client.downloadInBatchAsync).not.toHaveBeenCalled();
        }
        expect(metrics.recordHistoryStubDownload).not.toHaveBeenCalled();
    });

    test('records an error outcome and rethrows the download error unchanged', async () => {
        const error = new Error('bucket unavailable');
        const client = { downloadInBatchAsync: jest.fn().mockRejectedValue(error) };

        await expect(download(client, [STUB])).rejects.toBe(error);

        expect(metrics.recordHistoryStubDownloadError).toHaveBeenCalledWith('Binary', 1, expect.any(Number));
        expect(metrics.recordHistoryStubDownload).not.toHaveBeenCalled();
    });
});

describe('isCloudStorageStubType', () => {
    test.each([
        ['Binary', true],
        ['Composition', false],
        ['Patient', false]
    ])('is the type %s able to hold _ref stubs: %s', (resourceType, expected) => {
        expect(isCloudStorageStubType(resourceType)).toBe(expected);
    });
});

describe('isCloudStorageHistoryEnabled', () => {
    test.each([
        ['Binary', ['Binary'], true],
        ['Composition', ['Binary'], false],
        ['Binary', [], false]
    ])('is the type %s listed in %j: %s', (resourceType, cloudStorageHistoryResources, expected) => {
        const configManager = { cloudStorageHistoryResources };

        expect(isCloudStorageHistoryEnabled({ configManager, resourceType })).toBe(expected);
    });
});

describe('downloadStubAsync', () => {
    const downloadOne = (client, path = STUB_PATH) =>
        downloadStubAsync({ cloudStorageClient: client, path, resourceType: 'Binary' });

    test('returns the body and records the stub as found', async () => {
        const client = { downloadAsync: jest.fn().mockResolvedValue('{"a":1}') };

        const result = await downloadOne(client);

        expect(result).toBe('{"a":1}');
        expect(client.downloadAsync).toHaveBeenCalledWith(STUB_PATH);
        expect(metrics.recordHistoryStubDownload).toHaveBeenCalledWith('Binary', 1, 1, expect.any(Number));
        expect(metrics.recordHistoryStubDownloadError).not.toHaveBeenCalled();
    });

    test.each([['null', null], ['undefined', undefined]])(
        'returns null and records the stub as missing when the bucket returns %s',
        async (_name, body) => {
            const client = { downloadAsync: jest.fn().mockResolvedValue(body) };

            const result = await downloadOne(client);

            expect(result).toBeNull();
            expect(metrics.recordHistoryStubDownload).toHaveBeenCalledWith(
                'Binary', 1, 0, expect.any(Number)
            );
        }
    );

    test('records an error and rethrows when the download throws', async () => {
        const error = new Error('bucket down');
        const client = { downloadAsync: jest.fn().mockRejectedValue(error) };

        await expect(downloadOne(client)).rejects.toBe(error);

        expect(metrics.recordHistoryStubDownloadError).toHaveBeenCalledWith(
            'Binary', 1, expect.any(Number)
        );
        expect(metrics.recordHistoryStubDownload).not.toHaveBeenCalled();
    });
});
