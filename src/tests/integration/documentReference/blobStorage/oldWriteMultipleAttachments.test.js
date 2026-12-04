process.env.WRITE_PIPELINE_OPERATIONS = '';

const { describe, expect, test } = require('@jest/globals');
const { createTestRequest, getHeaders } = require('../../common');
const {
    buildDocumentReference,
    contentLabels,
    countLiveObjectsWith,
    drainPostRequest,
    labelOf,
    largeData,
    registerMockClients,
    setUpDocumentReferenceBlobStorage
} = require('./documentReferenceBlobStorageSetup');

const DATA_A = largeData('A');
const DATA_B = largeData('B');
const DATA_C = largeData('C');

describe('DocumentReference with several attachments in cloud storage', () => {
    const { getRequestId } = setUpDocumentReferenceBlobStorage();

    test.each([
        ['5 different', 'DEFGH'],
        ['6 different', 'DEFGHI'],
        ['6 identical', 'DDDDDD']
    ])('create with %s large attachments stores and reads every one', async (_name, chars) => {
        const request = await createTestRequest(registerMockClients);
        const datas = chars.split('').map(largeData);

        const createResp = await request
            .post('/4_0_0/DocumentReference')
            .send(buildDocumentReference({ id: 'several-attachments', datas }))
            .set(getHeaders());
        await drainPostRequest(getRequestId());

        expect(createResp.body.issue).toBeUndefined();
        expect(createResp.status).toBe(201);
        const readResp = await request
            .get(`/4_0_0/DocumentReference/${createResp.body.id}`)
            .set(getHeaders())
            .expect(200);
        expect(contentLabels(readResp.body)).toEqual(datas.map(labelOf));
    });

    test('changing the second of two large attachments keeps the first one readable', async () => {
        const request = await createTestRequest(registerMockClients);
        const id = 'change-second-attachment';
        await request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ id, datas: [DATA_A, DATA_B] }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(getRequestId());

        await request
            .post('/4_0_0/DocumentReference/$merge?smartMerge=false')
            .send(buildDocumentReference({ id, datas: [DATA_A, DATA_C] }))
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(getRequestId());

        const readResp = await request
            .get(`/4_0_0/DocumentReference/${id}`)
            .set(getHeaders())
            .expect(200);
        expect(contentLabels(readResp.body)).toEqual([labelOf(DATA_A), labelOf(DATA_C)]);
        expect(countLiveObjectsWith(DATA_A)).toBeGreaterThanOrEqual(1);
    });
});
