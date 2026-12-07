process.env.WRITE_PIPELINE_OPERATIONS = '';

const { describe, expect, test } = require('@jest/globals');
const { createTestRequest, getHeaders, mockHttpContext } = require('../../common');
const { computeContentHashAsync } = require('../../../../utils/contentHash');
const {
    buildDocumentReference,
    contentLabels,
    drainPostRequest,
    labelOf,
    largeData,
    readDocumentReferenceFromMongo,
    registerMockClients,
    setUpDocumentReferenceBlobStorage,
    storedForms
} = require('./documentReferenceBlobStorageSetup');

const FORGED_BLOB_META = { hash: 'forged-hash', rawSize: 1, lastUpdated: '2020-01-01T00:00:00.000Z' };
const SMALL_DATA = 'S'.repeat(1024);
const LARGE_DATA = largeData('L');

const forgedAttachment = (data) => ({ contentType: 'application/pdf', data, _blobMeta: FORGED_BLOB_META });
const documentWithForged = (id, data) => ({
    ...buildDocumentReference({ id, datas: [] }),
    content: [{ attachment: forgedAttachment(data) }]
});

describe('DocumentReference attachment _blobMeta sent by a client', () => {
    setUpDocumentReferenceBlobStorage();
    let sequence = 0;
    let requestId;

    const newRequestId = () => {
        sequence += 1;
        requestId = mockHttpContext({ systemGeneratedRequestId: `client-blob-meta-${sequence}` });
    };

    const WRITERS = {
        POST: (request, id, data) => request
            .post('/4_0_0/DocumentReference')
            .send(documentWithForged(id, data))
            .set(getHeaders()),
        PUT: (request, id, data) => request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWithForged(id, data))
            .set(getHeaders()),
        MERGE: (request, id, data) => request
            .post('/4_0_0/DocumentReference/$merge')
            .send(documentWithForged(id, data))
            .set(getHeaders())
    };

    const DATA_CASES = [
        { name: 'without data', data: undefined, form: 'none' },
        { name: 'with small data', data: SMALL_DATA, form: 'inline' },
        { name: 'with large data', data: LARGE_DATA, form: 'live' }
    ];
    const CASES = Object.keys(WRITERS).flatMap((verb) => DATA_CASES.map((c) => ({ verb, ...c })));

    test.each(CASES)('$verb $name: the client _blobMeta is not stored ($form)', async ({ verb, data, form }) => {
        const request = await createTestRequest(registerMockClients);
        const id = `client-blob-meta-${sequence + 1}`;
        newRequestId();

        const resp = await WRITERS[verb](request, id, data);
        await drainPostRequest(requestId);

        expect(resp.status).toBeLessThan(300);
        const storedId = verb === 'POST' ? resp.body.id : id;
        const stored = await readDocumentReferenceFromMongo(storedId);
        expect(storedForms(stored).content).toEqual([form]);
        const storedBlobMeta = stored.content[0].attachment._blobMeta;
        if (form === 'live') {
            expect(storedBlobMeta.hash).toBe(await computeContentHashAsync(data));
            expect(storedBlobMeta.rawSize).not.toBe(FORGED_BLOB_META.rawSize);
        }
        newRequestId();
        const readResp = await request.get(`/4_0_0/DocumentReference/${storedId}`).set(getHeaders()).expect(200);
        expect(contentLabels(readResp.body)).toEqual([labelOf(data)]);
        expect(readResp.body.content[0].attachment._blobMeta).toBeUndefined();
    });

    test.each([
        ...DATA_CASES.map(({ name, data }) => ({
            name: `replacing the attachment ${name}`,
            operation: { op: 'replace', path: '/content/0/attachment', value: forgedAttachment(data) }
        })),
        {
            name: 'adding _blobMeta to the stored attachment',
            operation: { op: 'add', path: '/content/0/attachment/_blobMeta', value: FORGED_BLOB_META }
        }
    ])('PATCH $name is rejected and the stored document is unchanged', async ({ operation }) => {
        const request = await createTestRequest(registerMockClients);
        const id = `client-blob-meta-${sequence + 1}`;
        newRequestId();
        await request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ id, datas: [LARGE_DATA] }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(requestId);
        const before = await readDocumentReferenceFromMongo(id);

        newRequestId();
        const resp = await request
            .patch(`/4_0_0/DocumentReference/${id}`)
            .send([operation])
            .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' });
        await drainPostRequest(requestId);

        expect(resp.status).toBe(400);
        expect(resp.body.issue[0].details.text).toContain('_blobMeta');
        expect(await readDocumentReferenceFromMongo(id)).toEqual(before);
    });
});
