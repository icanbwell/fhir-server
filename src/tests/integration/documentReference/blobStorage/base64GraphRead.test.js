'use strict';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const { commonAfterEach, commonBeforeEach, getHeaders, mockHttpContext } = require('../../common');
const {
    ENV_ON, WRITES,
    attachmentOf, buildDocumentReference, createRequestAsync, dropLiveObjects,
    expectFirstAttachmentOnlyInS3Async, expectNoStorageFields, getLiveKeys, restoreEnv, saveEnv,
    settle, spyOnLiveDownloads
} = require('./blobStorageTestSupport');

const PATIENT_ID = 'graph-read-patient';
const DOC_ID = 'graph-read-doc';
// Over the 1 KB threshold and used by no other file
const DATA = 'H'.repeat(2048);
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

const START_GRAPH = {
    resourceType: 'GraphDefinition',
    id: 'graph-read-start',
    name: 'graph_read_start',
    status: 'active',
    start: 'DocumentReference'
};
const PATIENT_GRAPH = {
    resourceType: 'GraphDefinition',
    id: 'graph-read-patient',
    name: 'graph_read_patient',
    status: 'active',
    start: 'Patient',
    link: [{ target: [{ type: 'DocumentReference', params: 'subject={ref}' }] }]
};

const GRAPHS = [
    {
        name: 'the DocumentReference as the start resource',
        send: (request) => request
            .post(`/4_0_0/DocumentReference/$graph?id=${DOC_ID}&contained=false`)
            .send(START_GRAPH).set(getHeaders())
    },
    {
        name: 'the DocumentReference linked from its Patient by subject',
        send: (request) => request
            .post(`/4_0_0/Patient/$graph?id=${PATIENT_ID}&contained=false`)
            .send(PATIENT_GRAPH).set(getHeaders())
    }
];

// The attachment of the DocumentReference entry in a Bundle
const attachmentInBundle = (body) => (body.entry || [])
    .find((entry) => entry.resource && entry.resource.resourceType === 'DocumentReference')
    .resource.content[0].attachment;

describe('$graph returns a DocumentReference attachment stored in S3', () => {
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

    const prepareAsync = async () => {
        const request = await createRequestAsync(ENV_ON);
        await WRITES.merge(request, PATIENT);
        await WRITES.merge(request, DOCUMENT_REFERENCE);
        await settle(requestId);
        const stored = await expectFirstAttachmentOnlyInS3Async(DOC_ID);
        return { request, uuid: stored._uuid };
    };

    test.each(GRAPHS)('$name carries the bytes read from S3', async ({ send }) => {
        const { request, uuid } = await prepareAsync();
        const downloadSpy = spyOnLiveDownloads();
        try {
            const resp = await send(request).expect(200);

            expect(resp.body.resourceType).toBe('Bundle');
            expect(attachmentInBundle(resp.body).data).toBe(DATA);
            expectNoStorageFields(resp.body);
            expect(downloadSpy).toHaveBeenCalledWith(getLiveKeys(uuid)[0]);
        } finally {
            downloadSpy.mockRestore();
        }
    });

    test.each(GRAPHS)('$name has no data without the live object', async ({ send }) => {
        const { request, uuid } = await prepareAsync();
        dropLiveObjects(uuid);

        const resp = await send(request).expect(200);

        expect(attachmentInBundle(resp.body).data).toBeUndefined();
        expectNoStorageFields(resp.body);
    });
});
