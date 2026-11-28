'use strict';

const { afterEach, describe, expect, test } = require('@jest/globals');
const deepcopy = require('deepcopy');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { MockS3Client } = require('../../../integration/export/mocks/s3Client');
const { ConfigManager } = require('../../../../utils/configManager');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');
const { BLOB_OP } = require('../../../../constants');
const { computeContentHashAsync } = require('../../../../utils/contentHash');

const ENV_KEYS = [
    'BASE64_FIELD_CLOUD_STORAGE_ENABLED',
    'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED',
    'BASE64_FIELD_DATA_THRESHOLD_KB'
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const UUID = '3f2b8c1e-5d4a-4e7b-9c6d-1a2b3c4d5e6f';
const STAMP = new Date('2026-03-04T05:06:07.123Z');
const REQUEST = { requestId: 'leaf-scope-request' };
const ENTRY = {
    dataPath: '/content/[]/attachment/data', blobMetaPath: '/content/[]/attachment/_blobMeta'
};
const DATA_SEGMENTS = ['content', '[]', 'attachment', 'data'];
const FIRST = 'QUFBQQ==';
const SECOND = 'QkJCQg==';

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

// A stored document whose two attachments are both externalized
async function storedDocument() {
    const sidecar = async (data, index) => ({
        hash: await computeContentHashAsync(data), rawSize: 1,
        lastUpdated: new Date(STAMP.getTime() + index), path: `content/${index}/attachment`
    });
    return {
        resourceType: 'DocumentReference', id: 'd1', _uuid: UUID, meta: { lastUpdated: STAMP },
        content: [
            {
                attachment: {
                    contentType: 'text/plain', title: 'first', _blobMeta: await sidecar(FIRST, 0)
                }
            },
            {
                attachment: {
                    contentType: 'text/plain', title: 'second', _blobMeta: await sidecar(SECOND, 1)
                }
            }
        ]
    };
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

describe('Base64DataManager clears the sidecar of one attachment, not of every one', () => {
    test('clearExternalizedLeaf with an index clears that attachment only', async () => {
        const { manager } = makeManager();
        const document = await storedDocument();

        manager.clearExternalizedLeaf(document, ENTRY, REQUEST, [1]);

        expect(document.content[0].attachment._blobMeta).toBeDefined();
        expect(document.content[1].attachment._blobMeta).toBeUndefined();
        const stash = (index) => manager._readStashedOriginalData(
            REQUEST, UUID, DATA_SEGMENTS, [index]
        );
        expect(stash(0)).toBeNull();
        expect(stash(1).previousPath).toBe('content/1/attachment');
    });

    test('a PUT that leaves out the data of one attachment removes that one only', async () => {
        const { manager } = makeManager();
        const current = await storedDocument();
        const written = deepcopy(current);
        const incoming = {
            resourceType: 'DocumentReference',
            content: [
                { attachment: { contentType: 'text/plain', title: 'first' } },
                { attachment: { contentType: 'text/plain', title: 'second', data: SECOND } }
            ]
        };

        const patches = await manager.reconcileLeavesAsync(
            written, current, incoming, false, REQUEST
        );

        expect(written.content[0].attachment._blobMeta).toBeUndefined();
        expect(written.content[1].attachment._blobMeta).toStrictEqual(
            current.content[1].attachment._blobMeta
        );
        expect(patches).toStrictEqual([{ op: 'remove', path: '/content/0/attachment/data' }]);
        const second = manager._readStashedOriginalData(REQUEST, UUID, DATA_SEGMENTS, [1]);
        expect(second && second.previousLastUpdated).toBeFalsy();
    });
});

describe('Base64DataManager keeps the bytes of unchanged data, sidecar without timestamp', () => {
    test('the unchanged branch stashes the bytes', async () => {
        const { manager } = makeManager();
        const document = await storedDocument();
        delete document.content[0].attachment._blobMeta.lastUpdated;
        document.content[0].attachment.data = FIRST;

        await manager.transformAsync(document, BLOB_OP.INSERT, REQUEST);

        const stashed = manager._readStashedOriginalData(REQUEST, UUID, DATA_SEGMENTS, [0]);
        expect(stashed.changed).toBe(false);
        expect(stashed.content).toBe(FIRST);
    });

    test('a retry that finds a concurrent change can re-assert the data', async () => {
        const { manager, live } = makeManager();
        const document = await storedDocument();
        delete document.content[0].attachment._blobMeta.lastUpdated;
        document.content[0].attachment.data = FIRST;
        await manager.transformAsync(document, BLOB_OP.INSERT, REQUEST);
        // another writer has put other data at that attachment in the meantime
        const concurrent = await storedDocument();
        concurrent.content[0].attachment._blobMeta.hash = await computeContentHashAsync('Q0NDQw==');
        const merged = deepcopy(concurrent);

        const result = await manager.resolveWriteForExternalizedDataChange(
            merged, concurrent, REQUEST, (current) => deepcopy(current)
        );

        expect(result.content[0].attachment._blobMeta.hash)
            .toBe(await computeContentHashAsync(FIRST));
        expect(Object.values(live.uploadedData)).toContain(FIRST);
    });
});
