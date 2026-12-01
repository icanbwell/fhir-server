'use strict';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeadersJsonPatch, getTestContainer, mockHttpContext
} = require('../../common');
const {
    ENV_FLAG_OFF, ENV_ON, LARGE_DATA, WRITES, attachmentOf, buildDocumentReference,
    createRequestAsync, getMongoDocument, restoreEnv, saveEnv, settle
} = require('./blobStorageTestSupport');

const keyOf = (uuid, blobMeta) => `DocumentReference_4_0_0/${uuid}/` +
    `${blobMeta.path ? `${blobMeta.path}/` : ''}${new Date(blobMeta.lastUpdated).getTime()}`;

// The pointer of a stored attachment is kept with the DocumentReference flag off. A PATCH copy
// then copies the pointer, and the copy has to lead to an object of its own, not the same one.
// Known limitation, pinned as failing: with the flag off nothing is uploaded, so the copy keeps
// the same pointer and both attachments lead to one object. No data is lost: the clean-up never
// deletes an object a pointer of the written document leads to, and both serve the same bytes.
// When this test passes, turn it into a normal test.
describe('DocumentReference PATCH copy of an attachment with a stored pointer, flag off', () => {
    let savedEnv;
    let requestId;

    beforeEach(async () => {
        savedEnv = saveEnv();
        await commonBeforeEach();
        requestId = mockHttpContext();
    });

    afterEach(async () => {
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    test.failing('copy /content/0 to /content/1: the copy has an object of its own', async () => {
        const flagOn = await createRequestAsync(ENV_ON);
        const created = await WRITES.merge(flagOn, buildDocumentReference({
            id: 'copy-flag-off', content: [{ attachment: attachmentOf(LARGE_DATA) }]
        }));
        await settle(requestId);
        const id = created.body.id;
        const flagOff = await createRequestAsync(ENV_FLAG_OFF, { carryOverS3: true });

        await flagOff
            .patch(`/4_0_0/DocumentReference/${id}`)
            .send([{ op: 'copy', from: '/content/0', path: '/content/1' }])
            .set(getHeadersJsonPatch())
            .expect(200);
        await settle(requestId);

        const stored = await getMongoDocument(id);
        const [first, second] = stored.content.map((item) => item.attachment._blobMeta);
        expect(first).toBeDefined();
        expect(second).toBeDefined();
        expect(keyOf(stored._uuid, second)).not.toBe(keyOf(stored._uuid, first));
        const liveObjects = getTestContainer().base64FieldCloudStorageClient.uploadedData;
        expect(Object.keys(liveObjects)).toContain(keyOf(stored._uuid, second));
    });
});
