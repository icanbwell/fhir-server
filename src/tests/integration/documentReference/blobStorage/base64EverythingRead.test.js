'use strict';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const { commonAfterEach, commonBeforeEach, getHeaders, mockHttpContext } = require('../../common');
const {
    ENV_ON, WRITES,
    attachmentOf, buildDocumentReference, createRequestAsync, dropLiveObjects,
    expectFirstAttachmentOnlyInS3Async, expectNoStorageFields, getLiveKeys, restoreEnv, saveEnv,
    settle, spyOnLiveDownloads
} = require('./blobStorageTestSupport');

const PATIENT_ID = 'everything-read-patient';
const DOC_ID = 'everything-read-doc';
// Over the 1 KB threshold and used by no other file
const DATA = 'F'.repeat(2048);
const PATIENT = {
    resourceType: 'Patient',
    id: PATIENT_ID,
    meta: buildDocumentReference().meta,
    gender: 'female',
    birthDate: '2000-01-01'
};
const DOCUMENT_REFERENCE = {
    ...buildDocumentReference({ id: DOC_ID, content: [{ attachment: attachmentOf(DATA) }] }),
    subject: { reference: `Patient/${PATIENT_ID}` }
};

// The attachment of the DocumentReference entry in a Bundle
const attachmentInBundle = (body) => (body.entry || [])
    .find((entry) => entry.resource && entry.resource.resourceType === 'DocumentReference')
    .resource.content[0].attachment;

describe('Patient $everything returns a DocumentReference attachment stored in S3', () => {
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

    // Stores the Patient and its DocumentReference, whose bytes are only in the live bucket
    const prepareAsync = async () => {
        const request = await createRequestAsync(ENV_ON);
        await WRITES.merge(request, PATIENT);
        await WRITES.merge(request, DOCUMENT_REFERENCE);
        await settle(requestId);
        const stored = await expectFirstAttachmentOnlyInS3Async(DOC_ID);
        return { request, uuid: stored._uuid };
    };

    test.each([
        ['without _type', ''],
        ['with _type=DocumentReference', '?_type=DocumentReference']
    ])('%s the entry carries the bytes read from S3', async (_name, query) => {
        const { request, uuid } = await prepareAsync();
        const downloadSpy = spyOnLiveDownloads();
        try {
            const resp = await request
                .get(`/4_0_0/Patient/${PATIENT_ID}/$everything${query}`)
                .set(getHeaders())
                .expect(200);

            expect(attachmentInBundle(resp.body).data).toBe(DATA);
            expectNoStorageFields(resp.body);
            expect(downloadSpy).toHaveBeenCalledWith(getLiveKeys(uuid)[0]);
        } finally {
            downloadSpy.mockRestore();
        }
    });

    test('without the live object the entry has no data and the response is 200', async () => {
        const { request, uuid } = await prepareAsync();
        dropLiveObjects(uuid);

        const resp = await request
            .get(`/4_0_0/Patient/${PATIENT_ID}/$everything`)
            .set(getHeaders())
            .expect(200);

        expect(attachmentInBundle(resp.body).data).toBeUndefined();
        expectNoStorageFields(resp.body);
    });
});
