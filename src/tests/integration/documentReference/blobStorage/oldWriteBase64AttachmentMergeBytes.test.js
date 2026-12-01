'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const {
    ENV_ON, WRITES, buildDocumentReference, createRequestAsync, getLiveObjects, getMongoDocument,
    restoreEnv, saveEnv, settle
} = require('./blobStorageTestSupport');

const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
// an element with an id is the same element when it comes again, whatever its data
const item = (title, n) => ({
    id: title,
    attachment: { contentType: 'text/plain', title, data: dataOf(n) }
});

describe('DocumentReference $merge with other bytes for one of two attachments', () => {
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

    test('one attachment with the new bytes, a new version, no stray objects', async () => {
        const created = await WRITES.merge(request, buildDocumentReference({
            id: 'merge-bytes', content: [item('a', 0), item('b', 1)]
        }));
        await settle(requestId);
        const id = created.body.id;
        const before = await getMongoDocument(id);

        await WRITES.merge(request, buildDocumentReference({
            id, content: [item('a', 0), item('b', 2)]
        }));
        await settle(requestId);

        const stored = await getMongoDocument(id);
        expect(stored.meta.versionId).toBe(String(Number(before.meta.versionId) + 1));
        expect(stored.content.map((entry) => entry.attachment.title)).toStrictEqual(['a', 'b']);
        const read = await request
            .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200);
        expect(read.body.content.map((entry) => entry.attachment.data))
            .toStrictEqual([dataOf(0), dataOf(2)]);
        // what is in the live bucket is what the document points to, and the object of the
        // attachment that changed before this write
        const objects = getTestContainer().base64FieldCloudStorageClient.uploadedData;
        const pointed = stored.content.map(({ attachment }) => attachment._blobMeta).map(
            (blobMeta) => `DocumentReference_4_0_0/${stored._uuid}/${blobMeta.path}/` +
                `${blobMeta.lastUpdated.getTime()}`
        );
        for (const key of pointed) {
            expect(objects[key]).toBeDefined();
        }
        expect(getLiveObjects(stored._uuid)).toHaveLength(3);
    });
});
