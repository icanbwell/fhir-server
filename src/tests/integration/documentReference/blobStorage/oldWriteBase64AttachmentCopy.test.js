'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getHeadersJsonPatch, getTestContainer,
    mockHttpContext
} = require('../../common');
const {
    ENV_ON, LARGE_DATA, WRITES, attachmentOf, buildDocumentReference, createRequestAsync,
    getLiveObjects, getMongoDocument, restoreEnv, saveEnv, settle
} = require('./blobStorageTestSupport');

const OTHER_DATA = 'B'.repeat(2048);

const keyOf = (uuid, blobMeta) => `DocumentReference_4_0_0/${uuid}/${blobMeta.path}/` +
    `${blobMeta.lastUpdated.getTime()}`;

describe('DocumentReference PATCH copy of an externalized attachment', () => {
    let savedEnv;
    let requestId;
    let request;

    beforeEach(async () => {
        savedEnv = saveEnv();
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createRequestAsync(ENV_ON);
    });

    afterEach(async () => {
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    test('copy /content/0 to /content/1: the copy has its own sidecar and object', async () => {
        const created = await WRITES.merge(request, buildDocumentReference({
            id: 'copy-target', content: [{ attachment: attachmentOf(LARGE_DATA) }]
        }));
        await settle(requestId);
        const id = created.body.id;

        await request
            .patch(`/4_0_0/DocumentReference/${id}`)
            .send([{ op: 'copy', from: '/content/0', path: '/content/1' }])
            .set(getHeadersJsonPatch())
            .expect(200);
        await settle(requestId);

        const stored = await getMongoDocument(id);
        const [first, second] = stored.content.map((item) => item.attachment._blobMeta);
        expect(first.path).toBe('content/0/attachment');
        expect(second.path).toBe('content/1/attachment');
        expect(keyOf(stored._uuid, second)).not.toBe(keyOf(stored._uuid, first));
        const liveKeys = Object.keys(getTestContainer().base64FieldCloudStorageClient.uploadedData);
        expect(liveKeys).toContain(keyOf(stored._uuid, first));
        expect(liveKeys).toContain(keyOf(stored._uuid, second));
        // the copy has one object of its own; the one the first attachment replaced is kept
        const ofCopy = getLiveObjects(stored._uuid)
            .filter(([key]) => key.includes('/content/1/attachment/'));
        expect(ofCopy).toHaveLength(1);
        const read = await request
            .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200);
        expect(read.body.content.map((item) => item.attachment.data))
            .toStrictEqual([LARGE_DATA, LARGE_DATA]);
    });
    test('an edit of /content/1 after the copy keeps the object of /content/0', async () => {
        const created = await WRITES.merge(request, buildDocumentReference({
            id: 'copy-then-edit', content: [{ attachment: attachmentOf(LARGE_DATA) }]
        }));
        await settle(requestId);
        const id = created.body.id;
        await request
            .patch(`/4_0_0/DocumentReference/${id}`)
            .send([{ op: 'copy', from: '/content/0', path: '/content/1' }])
            .set(getHeadersJsonPatch())
            .expect(200);
        await settle(requestId);

        await request
            .patch(`/4_0_0/DocumentReference/${id}`)
            .send([{ op: 'replace', path: '/content/1/attachment/data', value: OTHER_DATA }])
            .set(getHeadersJsonPatch())
            .expect(200);
        await settle(requestId);

        const stored = await getMongoDocument(id);
        const [first, second] = stored.content.map((item) => item.attachment._blobMeta);
        const liveObjects = getTestContainer().base64FieldCloudStorageClient.uploadedData;
        expect(liveObjects[keyOf(stored._uuid, first)]).toBe(LARGE_DATA);
        expect(liveObjects[keyOf(stored._uuid, second)]).toBe(OTHER_DATA);
        const read = await request
            .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200);
        expect(read.body.content.map((item) => item.attachment.data))
            .toStrictEqual([LARGE_DATA, OTHER_DATA]);
    });
});
