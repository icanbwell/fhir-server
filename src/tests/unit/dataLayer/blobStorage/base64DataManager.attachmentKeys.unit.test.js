'use strict';

const { afterEach, describe, expect, test } = require('@jest/globals');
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
const FOLDER = `DocumentReference_4_0_0/${UUID}/`;
const STAMP = new Date('2026-03-04T05:06:07.123Z');
const T = STAMP.getTime();
const REQUEST = { requestId: 'attachment-keys-request' };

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

const documentOf = (...payloads) => ({
    resourceType: 'DocumentReference', id: 'd1', _uuid: UUID, meta: { lastUpdated: STAMP },
    content: payloads.map((data) => ({ attachment: { data } }))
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

describe('Base64DataManager stores each attachment under its own path', () => {
    test('six attachments in one write each get an object, none runs out of retries', async () => {
        const { manager, live } = makeManager();
        const payloads = ['QUFB', 'QkJC', 'Q0ND', 'REREQQ', 'RUVF', 'RkZG'];
        const document = documentOf(...payloads);

        await manager.transformAsync(document, BLOB_OP.INSERT, REQUEST, { alwaysCreateNew: true });

        expect(Object.keys(live.uploadedData).sort()).toStrictEqual(
            payloads.map((_, index) => `${FOLDER}content/${index}/attachment/${T}`).sort()
        );
        for (const [index, { attachment }] of document.content.entries()) {
            expect(attachment.data).toBeUndefined();
            expect(attachment._blobMeta.path).toBe(`content/${index}/attachment`);
            expect(attachment._blobMeta.lastUpdated.getTime()).toBe(T);
            expect(live.uploadedData[`${FOLDER}content/${index}/attachment/${T}`])
                .toBe(payloads[index]);
        }
    });

    test('a collision moves only that attachment on; the sidecar names the ms used', async () => {
        const { manager, live } = makeManager();
        live.uploadedData[`${FOLDER}content/0/attachment/${T}`] = 'held';
        live.uploadedData[`${FOLDER}content/0/attachment/${T + 1}`] = 'held';
        const document = documentOf('QUFB', 'QkJC');

        await manager.transformAsync(document, BLOB_OP.INSERT, REQUEST, { alwaysCreateNew: true });

        const [first, second] = document.content.map((item) => item.attachment._blobMeta);
        expect(first.lastUpdated.getTime()).toBe(T + 2);
        expect(live.uploadedData[`${FOLDER}content/0/attachment/${T + 2}`]).toBe('QUFB');
        expect(second.lastUpdated.getTime()).toBe(T);
        expect(live.uploadedData[`${FOLDER}content/1/attachment/${T}`]).toBe('QkJC');
    });

    test('an attachment whose own path is held for every retry fails', async () => {
        const { manager, live } = makeManager();
        for (let step = 0; step < 5; step++) {
            live.uploadedData[`${FOLDER}content/1/attachment/${T + step}`] = 'held';
        }

        await expect(manager.transformAsync(
            documentOf('QUFB', 'QkJC'), BLOB_OP.INSERT, REQUEST, { alwaysCreateNew: true }
        )).rejects.toThrow(/Exhausted retries/);
    });

    test('Binary keeps its key and a sidecar with no path', async () => {
        const { manager, live } = makeManager();
        const binary = {
            resourceType: 'Binary', id: 'b1', _uuid: UUID, meta: { lastUpdated: STAMP },
            data: 'QUFB'
        };

        await manager.transformAsync(binary, BLOB_OP.INSERT, REQUEST, { alwaysCreateNew: true });

        expect(Object.keys(live.uploadedData)).toStrictEqual([`Binary_4_0_0/${UUID}/${T}`]);
        expect(Object.keys(binary._blobMeta).sort())
            .toStrictEqual(['hash', 'lastUpdated', 'rawSize']);
    });

    test('unchanged data under a stored bad path is stored again, under its path', async () => {
        const { manager, live } = makeManager();
        const document = documentOf('QUFB');
        document.content[0].attachment._blobMeta = {
            hash: await computeContentHashAsync('QUFB'), rawSize: 1,
            lastUpdated: new Date(T - 1000), path: '../../Binary_4_0_0/other/0'
        };

        await manager.transformAsync(document, BLOB_OP.INSERT, REQUEST);

        expect(Object.keys(live.uploadedData))
            .toStrictEqual([`${FOLDER}content/0/attachment/${T}`]);
        expect(document.content[0].attachment._blobMeta.path).toBe('content/0/attachment');
    });
});

describe('Base64DataManager reads an attachment from the path its sidecar stores', () => {
    const sidecar = (path, lastUpdated = T) => ({
        hash: 'h', rawSize: 1, lastUpdated: new Date(lastUpdated), ...(path ? { path } : {})
    });

    test('the object of the path is read wherever the attachment is now', async () => {
        const { manager, live } = makeManager();
        live.uploadedData[`${FOLDER}content/0/attachment/${T}`] = 'FROM-ZERO';
        live.uploadedData[`${FOLDER}content/1/attachment/${T}`] = 'FROM-ONE';
        const document = documentOf();
        // the element that was written at position 1 is at position 0 now, and the other way round
        document.content = [
            { attachment: { _blobMeta: sidecar('content/1/attachment') } },
            { attachment: { _blobMeta: sidecar('content/0/attachment') } }
        ];

        await manager.transformAsync(document, BLOB_OP.RETRIEVE, REQUEST);

        expect(document.content.map((item) => item.attachment.data))
            .toStrictEqual(['FROM-ONE', 'FROM-ZERO']);
    });

    test('a sidecar with no path is read from the key of the earlier form', async () => {
        const { manager, live } = makeManager();
        live.uploadedData[`${FOLDER}${T}`] = 'EARLIER';
        live.uploadedData[`${FOLDER}content/0/attachment/${T}`] = 'OTHER';
        const document = documentOf();
        document.content = [{ attachment: { _blobMeta: sidecar(undefined) } }];

        await manager.transformAsync(document, BLOB_OP.RETRIEVE, REQUEST);

        expect(document.content[0].attachment.data).toBe('EARLIER');
    });

    test('a stored bad path reads that attachment without data, the other as usual', async () => {
        const { manager, live } = makeManager();
        live.uploadedData[`${FOLDER}content/1/attachment/${T}`] = 'GOOD';
        const document = documentOf();
        document.content = [
            { attachment: { _blobMeta: sidecar('../../Binary_4_0_0/other/0') } },
            { attachment: { _blobMeta: sidecar('content/1/attachment') } }
        ];

        await manager.transformAsync(document, BLOB_OP.RETRIEVE, REQUEST);

        expect(document.content.map((item) => item.attachment.data))
            .toStrictEqual([undefined, 'GOOD']);
    });
});
