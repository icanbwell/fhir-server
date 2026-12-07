process.env.WRITE_PIPELINE_OPERATIONS = '';

const { describe, expect, test } = require('@jest/globals');
const { createTestRequest, getHeaders, mockHttpContext } = require('../../common');
const {
    attachmentLabels,
    buildDocumentReference,
    drainPostRequest,
    gridFsFiles,
    labelOf,
    largeData,
    readDocumentReferenceFromMongo,
    registerMockClients,
    setUpDocumentReferenceBlobStorage,
    storedForms
} = require('./documentReferenceBlobStorageSetup');

const SMALL_DATA = 'S'.repeat(1024);
const LARGE_DATA = largeData('L');

/**
 * A DocumentReference with one attachment holding `data` at `path`; for a root extension path the
 * required `content` attachment has no data.
 */
const documentWith = (id, path, data) => (path === 'content'
    ? buildDocumentReference({ id, datas: [data] })
    : buildDocumentReference({ id, datas: [undefined], [path]: [data] }));

const emptyPaths = { content: [], extension: [], modifierExtension: [] };

describe('DocumentReference attachment data at each attachment path', () => {
    setUpDocumentReferenceBlobStorage();
    let sequence = 0;
    let requestId;

    const newRequestId = () => {
        sequence += 1;
        requestId = mockHttpContext({ systemGeneratedRequestId: `attachment-paths-${sequence}` });
    };

    const read = async (request, id) => {
        newRequestId();
        const resp = await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200);
        return resp.body;
    };

    // These run first in the file on purpose: the write serializer of the root field must not have
    // been used in this process before the PATCH adds the field.
    test.each(['extension', 'modifierExtension'])(
        'PATCH adding root %s with a large attachment stores it in the live bucket and reads it back',
        async (path) => {
            const request = await createTestRequest(registerMockClients);
            const id = `patch-add-${path}`;
            newRequestId();
            await request
                .put(`/4_0_0/DocumentReference/${id}`)
                .send(buildDocumentReference({ id, datas: [SMALL_DATA] }))
                .set(getHeaders())
                .expect(201);
            await drainPostRequest(requestId);

            newRequestId();
            const patchResp = await request
                .patch(`/4_0_0/DocumentReference/${id}`)
                .send([{
                    op: 'add',
                    path: `/${path}`,
                    value: [{
                        url: 'https://example.com/extension',
                        valueAttachment: { contentType: 'application/pdf', data: LARGE_DATA }
                    }]
                }])
                .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' });
            await drainPostRequest(requestId);

            expect(patchResp.body.issue).toBeUndefined();
            expect(patchResp.status).toBe(200);
            expect(attachmentLabels(patchResp.body)[path]).toEqual([labelOf(LARGE_DATA)]);
            const stored = await readDocumentReferenceFromMongo(id);
            expect(storedForms(stored)).toEqual({ ...emptyPaths, content: ['inline'], [path]: ['live'] });
            expect(attachmentLabels(await read(request, id))[path]).toEqual([labelOf(LARGE_DATA)]);
        }
    );

    const POST_CASES = ['content', 'extension', 'modifierExtension'].flatMap((path) => [
        { path, size: 'below', data: SMALL_DATA, form: 'inline' },
        { path, size: 'above', data: LARGE_DATA, form: 'live' }
    ]);

    test.each(POST_CASES)(
        'POST with $path data $size the threshold: $form in Mongo, data in the response and the read',
        async ({ path, data, form }) => {
            const request = await createTestRequest(registerMockClients);
            newRequestId();
            const createResp = await request
                .post('/4_0_0/DocumentReference')
                .send(documentWith(`post-${path}`, path, data))
                .set(getHeaders());
            await drainPostRequest(requestId);

            expect(createResp.body.issue).toBeUndefined();
            expect(createResp.status).toBe(201);
            const expectedLabels = path === 'content'
                ? { ...emptyPaths, content: [labelOf(data)] }
                : { ...emptyPaths, content: [labelOf(undefined)], [path]: [labelOf(data)] };
            expect(attachmentLabels(createResp.body)).toEqual(expectedLabels);
            const stored = await readDocumentReferenceFromMongo(createResp.body.id);
            expect(storedForms(stored)).toEqual(path === 'content'
                ? { ...emptyPaths, content: [form] }
                : { ...emptyPaths, content: ['none'], [path]: [form] });
            expect(await gridFsFiles()).toEqual([]);
            expect(attachmentLabels(await read(request, createResp.body.id))).toEqual(expectedLabels);
        }
    );
});
