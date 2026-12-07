const { beforeEach, describe, expect, jest, test } = require('@jest/globals');
// kept before the require so the mock applies whether or not it is hoisted
jest.mock('../../../../operations/common/logging', () => ({ logWarn: jest.fn() }));
jest.mock('../../../../utils/metrics', () => ({ recordHistoryStubDownload: jest.fn() }));
const { logWarn } = require('../../../../operations/common/logging');
const metrics = require('../../../../utils/metrics');
const {
    historyCloudStoragePrefix,
    cloudStorageStubPath,
    downloadCloudStorageStubsAsync
} = require('../../../../operations/history/historyCloudStorageStubs');

const PREFIX = 'Binary_4_0_0_History';
const STUB = { id: 'b1', resource: { _uuid: 'u1', meta: { versionId: '1' } }, _ref: 'f1' };
const INLINE = { id: 'b2', resource: { _uuid: 'u2', resourceType: 'Binary', meta: { versionId: '1' } } };
const STUB_PATH = 'Binary_4_0_0_History/u1/f1.json';

const fakeClient = () => ({
    downloadInBatchAsync: jest.fn().mockResolvedValue({ [STUB_PATH]: '{}' })
});

const download = (client, entries, enabledForType = true) =>
    downloadCloudStorageStubsAsync({
        cloudStorageClient: client,
        enabledForType,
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
        ['an entry without _ref', INLINE, null],
        ['a stub without resource._uuid', { id: 'b3', resource: { meta: {} }, _ref: 'f3' }, null],
        ['a stub without resource', { id: 'b4', _ref: 'f4' }, null],
        ['a stub with an empty _ref', { ...STUB, _ref: '' }, null],
        ['a stub with an empty _uuid', { ...STUB, resource: { _uuid: '' } }, null]
    ])('returns the cloud storage path of %s', (_name, entry, expected) => {
        expect(cloudStorageStubPath({ cloudStoragePrefix: PREFIX, entry })).toBe(expected);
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
        const result = await download(client, entries, enabledForType);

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
    const OTHER_STUB = { id: 'e3', resource: { _uuid: 'uuid-2' }, _ref: 'file-2' };
    const OTHER_PATH = `${PREFIX}/uuid-2/file-2.json`;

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
