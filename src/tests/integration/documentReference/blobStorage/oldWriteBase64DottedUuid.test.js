'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// A DocumentReference whose id holds a uuid after a dot: with the flag on, its large attachment
// goes to the live bucket under that `_uuid` and is read back.

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const {
    ENV_ON, attachmentOf, buildDocumentReference, createRequestAsync, getMongoDocument,
    restoreEnv, saveEnv, settle
} = require('./blobStorageTestSupport');

const DOTTED = 'a.0f8fad5b-d9cb-469f-a165-70867728950e';
const LARGE = 'R'.repeat(4096);

const SEND = {
    put: (request, resource) => request
        .put(`/4_0_0/DocumentReference/${resource.id}`).send(resource).set(getHeaders()),
    merge: (request, resource) => request
        .post('/4_0_0/DocumentReference/$merge').send(resource).set(getHeaders())
};

describe('DocumentReference with an id that holds a uuid after a dot', () => {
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

    test.each(Object.keys(SEND))('%s: the attachment is written to the live bucket and read back',
        async (how) => {
            const response = await SEND[how](request, buildDocumentReference({
                id: DOTTED, content: [{ attachment: attachmentOf(LARGE) }]
            }));
            await settle(requestId);

            expect(response.status).toBeLessThan(300);
            const stored = await getMongoDocument(DOTTED);
            expect(stored._uuid).toBe(DOTTED);
            expect(stored.content[0].attachment.data).toBeUndefined();
            expect(stored.content[0].attachment._blobMeta).toBeDefined();
            const live = Object.keys(getTestContainer().base64FieldCloudStorageClient.uploadedData);
            expect(live.some((key) => key.startsWith(`DocumentReference_4_0_0/${DOTTED}/`)))
                .toBe(true);
            const read = await request.get(`/4_0_0/DocumentReference/${DOTTED}`).set(getHeaders());
            expect(read.status).toBe(200);
            expect(read.body.content[0].attachment.data).toBe(LARGE);
        });
});
