const { describe, expect, test } = require('@jest/globals');
const { createTestRequest, getHeaders } = require('../../common');
const {
    buildDocumentReference,
    contentLabels,
    drainPostRequest,
    labelOf,
    largeData,
    registerMockClients,
    setUpDocumentReferenceBlobStorage
} = require('./documentReferenceBlobStorageSetup');

const DATA_A = largeData('A');

describe('DocumentReference search with _elements and attachments in cloud storage', () => {
    const { getRequestId } = setUpDocumentReferenceBlobStorage();

    test('_elements=content returns the attachment data', async () => {
        const request = await createTestRequest(registerMockClients);
        const id = 'elements-content';
        await request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ id, datas: [DATA_A] }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(getRequestId());

        const resp = await request
            .get('/4_0_0/DocumentReference?_elements=content&_bundle=1')
            .set(getHeaders());

        expect(resp.body.issue).toBeUndefined();
        expect(resp.status).toBe(200);
        expect(resp.body.entry).toHaveLength(1);
        expect(contentLabels(resp.body.entry[0].resource)).toEqual([labelOf(DATA_A)]);
        expect(resp.body.entry[0].resource.content[0].attachment._blobMeta).toBeUndefined();
    });
});
