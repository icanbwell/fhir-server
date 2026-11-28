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

const { logWarn } = require('../../../../operations/common/logging');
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
const REQUEST = { requestId: 'cleanup-request' };
const DATA_SEGMENTS = ['content', '[]', 'attachment', 'data'];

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

// The document as written: attachment 0 carries a new object (300), attachment 1 is untouched (150)
function writtenDocument() {
    return {
        resourceType: 'DocumentReference', id: 'd1', _uuid: UUID, meta: {},
        content: [
            {
                attachment: {
                    _blobMeta: {
                        hash: 'new0', rawSize: 1, lastUpdated: new Date(300),
                        path: 'content/0/attachment'
                    }
                }
            },
            {
                attachment: {
                    _blobMeta: {
                        hash: 'kept1', rawSize: 1, lastUpdated: new Date(150),
                        path: 'content/1/attachment'
                    }
                }
            }
        ]
    };
}

// What the write recorded for attachment 0: the object it replaced
function stashReplacement(manager, previous) {
    manager._stashOriginalData(REQUEST, UUID, DATA_SEGMENTS, [0], {
        hash: 'new0', changed: true, lastUpdated: new Date(300), ...previous
    });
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

describe('Base64DataManager clean-up of the objects a write replaced, per attachment', () => {
    test('replacing one attachment does not delete the objects of another one', async () => {
        const { manager, live } = makeManager();
        const untouched = [
            `${FOLDER}content/0/attachment/200`,
            `${FOLDER}content/0/attachment/300`,
            `${FOLDER}content/1/attachment/50`,
            `${FOLDER}content/1/attachment/150`,
            `${FOLDER}extension/0/valueAttachment/20`
        ];
        for (const key of [...untouched, `${FOLDER}content/0/attachment/100`]) {
            live.uploadedData[key] = 'x';
        }
        stashReplacement(manager, {
            previousLastUpdated: new Date(200), previousPath: 'content/0/attachment'
        });

        await manager.cleanupPreviousLiveObjectAsync(writtenDocument(), REQUEST);

        expect(untouched.filter((key) => live.uploadedData[key] === undefined)).toStrictEqual([]);
    });

    test('keeps the previous and new object, deletes older ones of the attachment', async () => {
        const { manager, live } = makeManager();
        for (const key of [
            `${FOLDER}content/0/attachment/100`,
            `${FOLDER}content/0/attachment/200`,
            `${FOLDER}content/0/attachment/300`
        ]) {
            live.uploadedData[key] = 'x';
        }
        stashReplacement(manager, {
            previousLastUpdated: new Date(200), previousPath: 'content/0/attachment'
        });

        await manager.cleanupPreviousLiveObjectAsync(writtenDocument(), REQUEST);

        expect(Object.keys(live.uploadedData).sort()).toStrictEqual([
            `${FOLDER}content/0/attachment/200`,
            `${FOLDER}content/0/attachment/300`
        ]);
    });

    test('a replaced object of the earlier key form only sweeps keys of that form', async () => {
        const { manager, live } = makeManager();
        for (const key of [
            `${FOLDER}100`,
            `${FOLDER}200`,
            `${FOLDER}content/0/attachment/100`,
            `${FOLDER}content/1/attachment/100`
        ]) {
            live.uploadedData[key] = 'x';
        }
        stashReplacement(manager, { previousLastUpdated: new Date(200) });

        await manager.cleanupPreviousLiveObjectAsync(writtenDocument(), REQUEST);

        expect(Object.keys(live.uploadedData).sort()).toStrictEqual([
            `${FOLDER}200`,
            `${FOLDER}content/0/attachment/100`,
            `${FOLDER}content/1/attachment/100`
        ]);
    });

    test('does not touch the objects of another resource', async () => {
        const { manager, live } = makeManager();
        const other = `DocumentReference_4_0_0/${OTHER_UUID}/content/0/attachment/100`;
        live.uploadedData[other] = 'x';
        live.uploadedData[`${FOLDER}content/0/attachment/100`] = 'x';
        stashReplacement(manager, {
            previousLastUpdated: new Date(200), previousPath: 'content/0/attachment'
        });

        await manager.cleanupPreviousLiveObjectAsync(writtenDocument(), REQUEST);

        expect(Object.keys(live.uploadedData)).toStrictEqual([other]);
    });

    test('a stored path that is not an attachment path deletes nothing, no failure', async () => {
        const { manager, live } = makeManager();
        live.uploadedData[`${FOLDER}content/0/attachment/100`] = 'x';
        live.uploadedData[`${FOLDER}100`] = 'x';
        stashReplacement(manager, {
            previousLastUpdated: new Date(200), previousPath: '../../other/0/attachment'
        });

        await expect(manager.cleanupPreviousLiveObjectAsync(writtenDocument(), REQUEST))
            .resolves.toBeUndefined();

        expect(Object.keys(live.uploadedData).sort()).toStrictEqual([
            `${FOLDER}100`,
            `${FOLDER}content/0/attachment/100`
        ]);
    });
    test('a replaced object with no path sweeps the earlier form only', async () => {
        const { manager, live } = makeManager();
        for (const key of [
            `${FOLDER}100`,
            `${FOLDER}content/0/attachment/100`,
            `${FOLDER}extension/0/valueAttachment/100`
        ]) {
            live.uploadedData[key] = 'x';
        }

        await manager._sweepSupersededLiveObjectsAsync(
            'DocumentReference', UUID, new Date(200), undefined, null
        );

        expect(Object.keys(live.uploadedData).sort()).toStrictEqual([
            `${FOLDER}content/0/attachment/100`,
            `${FOLDER}extension/0/valueAttachment/100`
        ]);
    });

    test('a sweep not told the path of the replaced object keeps every keyed path', async () => {
        const { manager, live } = makeManager();
        for (const key of [`${FOLDER}100`, `${FOLDER}content/0/attachment/100`]) {
            live.uploadedData[key] = 'x';
        }

        await manager._sweepSupersededLiveObjectsAsync('DocumentReference', UUID, new Date(200));

        expect(Object.keys(live.uploadedData))
            .toStrictEqual([`${FOLDER}content/0/attachment/100`]);
    });

    test.each([
        ['no scope', undefined],
        ['an empty scope', {}],
        ['a path that is not a string or null', { path: 7 }]
    ])('a listing is not deleted from with %s', async (name, scope) => {
        const { manager, live } = makeManager();
        live.uploadedData[`${FOLDER}100`] = 'x';
        live.uploadedData[`${FOLDER}content/0/attachment/100`] = 'x';

        await manager._deleteLiveKeysAsync('DocumentReference', UUID, () => true, scope);

        expect(Object.keys(live.uploadedData)).toHaveLength(2);
        expect(logWarn).toHaveBeenCalledTimes(1);
    });

    test('the warning for a bad path names it and carries no data', async () => {
        const { manager } = makeManager();
        const path = `../${'x'.repeat(300)}`;

        await manager._sweepSupersededLiveObjectsAsync(
            'DocumentReference', UUID, new Date(200), undefined, path
        );

        expect(logWarn).toHaveBeenCalledTimes(1);
        const [, args] = logWarn.mock.calls[0];
        expect(Object.keys(args).sort())
            .toStrictEqual(['path', 'reason', 'resourceType', 'uuid']);
        expect(args.path).toBe(path.slice(0, 100));
    });
    test('does not delete an object that an attachment of the document points to', async () => {
        const { manager, live } = makeManager();
        // attachment 1 is an element that moved here from position 0 and keeps its object there
        const document = writtenDocument();
        document.content[1].attachment._blobMeta = {
            hash: 'moved', rawSize: 1, lastUpdated: new Date(100), path: 'content/0/attachment'
        };
        for (const key of [
            `${FOLDER}content/0/attachment/50`,
            `${FOLDER}content/0/attachment/100`,
            `${FOLDER}content/0/attachment/200`,
            `${FOLDER}content/0/attachment/300`
        ]) {
            live.uploadedData[key] = 'x';
        }
        stashReplacement(manager, {
            previousLastUpdated: new Date(200), previousPath: 'content/0/attachment'
        });

        await manager.cleanupPreviousLiveObjectAsync(document, REQUEST);

        expect(Object.keys(live.uploadedData).sort()).toStrictEqual([
            `${FOLDER}content/0/attachment/100`,
            `${FOLDER}content/0/attachment/200`,
            `${FOLDER}content/0/attachment/300`
        ]);
    });
});
