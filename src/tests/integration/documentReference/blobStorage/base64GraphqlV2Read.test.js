'use strict';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getGraphQLHeaders, mockHttpContext
} = require('../../common');
const {
    ENV_ON, WRITES,
    attachmentOf, buildDocumentReference, createRequestAsync, dropLiveObjects,
    expectFirstAttachmentOnlyInS3Async, expectNoStorageFields, getLiveKeys, restoreEnv, saveEnv,
    settle, spyOnLiveDownloads
} = require('./blobStorageTestSupport');

const DOC_ID = 'graphql-v2-read-doc';
// Over the 1 KB threshold and used by no other file
const DATA = 'G'.repeat(2048);

const queryFor = (attachmentFields) => `query { documentReferences(id: { value: "${DOC_ID}" }) {
    entry { resource { id content { attachment { ${attachmentFields} } } } } } }`;
const attachmentsOf = (body) => ((body.data && body.data.documentReferences &&
    body.data.documentReferences.entry) || [])
    .map((entry) => entry.resource.content[0].attachment);

describe('GraphQL v2 documentReferences returns an attachment stored in S3', () => {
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
        await WRITES.merge(request, buildDocumentReference({
            id: DOC_ID, content: [{ attachment: attachmentOf(DATA) }]
        }));
        await settle(requestId);
        const stored = await expectFirstAttachmentOnlyInS3Async(DOC_ID);
        return { request, uuid: stored._uuid };
    };

    const queryAsync = (request, attachmentFields) => request
        .post('/4_0_0/$graphqlv2')
        .send({ operationName: null, variables: {}, query: queryFor(attachmentFields) })
        .set(getGraphQLHeaders())
        .expect(200);

    test('data carries the bytes read from S3 and no storage fields', async () => {
        const { request, uuid } = await prepareAsync();
        const downloadSpy = spyOnLiveDownloads();
        try {
            const resp = await queryAsync(request, 'contentType data');

            expect(resp.body.errors).toBeUndefined();
            expect(attachmentsOf(resp.body).map((attachment) => attachment.data)).toEqual([DATA]);
            expectNoStorageFields(resp.body);
            expect(downloadSpy).toHaveBeenCalledWith(getLiveKeys(uuid)[0]);
        } finally {
            downloadSpy.mockRestore();
        }
    });

    // observed behaviour: the search loads the attachment data before GraphQL picks the fields
    test('a query without the data field returns no data but reads the live object', async () => {
        const { request, uuid } = await prepareAsync();
        const downloadSpy = spyOnLiveDownloads();
        try {
            const resp = await queryAsync(request, 'contentType');

            expect(resp.body.errors).toBeUndefined();
            expect(attachmentsOf(resp.body)).toEqual([{ contentType: 'text/plain' }]);
            expect(JSON.stringify(resp.body)).not.toContain(DATA);
            expectNoStorageFields(resp.body);
            expect(downloadSpy).toHaveBeenCalledWith(getLiveKeys(uuid)[0]);
        } finally {
            downloadSpy.mockRestore();
        }
    });

    test('without the live object data is null and the query has no errors', async () => {
        const { request, uuid } = await prepareAsync();
        dropLiveObjects(uuid);

        const resp = await queryAsync(request, 'contentType data');

        expect(resp.body.errors).toBeUndefined();
        expect(attachmentsOf(resp.body).map((attachment) => attachment.data)).toEqual([null]);
        expectNoStorageFields(resp.body);
    });
});
