process.env.WRITE_PIPELINE_OPERATIONS = '';

const { describe, expect, test } = require('@jest/globals');
const { getHeaders, mockHttpContext } = require('../../common');
const {
    attachmentLabels,
    buildDocumentReference,
    createRequestWithFlag,
    createSharedMockClients,
    drainPostRequest,
    gridFsFiles,
    labelOf,
    largeData,
    readDocumentReferenceFromMongo,
    setUpDocumentReferenceBlobStorage,
    storedForms
} = require('./documentReferenceBlobStorageSetup');

const DATA_A = largeData('A');
const DATA_B = largeData('B');
const DATA_C = largeData('C');
const DATA_D = largeData('D');

const blobMetasOf = (stored) => [
    stored.content[0].attachment._blobMeta,
    stored.extension[0].valueAttachment._blobMeta,
    stored.modifierExtension[0].valueAttachment._blobMeta
];

describe('DocumentReference attachments when the flag is turned off after writing with it on', () => {
    setUpDocumentReferenceBlobStorage();
    let sequence = 0;
    let requestId;

    const newRequestId = () => {
        sequence += 1;
        requestId = mockHttpContext({ systemGeneratedRequestId: `flag-rollback-${sequence}` });
    };

    const seedWithFlagOn = async (clients, id) => {
        const on = createRequestWithFlag(true, clients);
        newRequestId();
        await on
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ id, datas: [DATA_A], extension: [DATA_B], modifierExtension: [DATA_C] }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(requestId);
        const stored = await readDocumentReferenceFromMongo(id);
        expect(storedForms(stored)).toEqual({ content: ['live'], extension: ['live'], modifierExtension: ['live'] });
        return stored;
    };

    const patch = async (request, id, operations) => {
        newRequestId();
        const resp = await request
            .patch(`/4_0_0/DocumentReference/${id}`)
            .send(operations)
            .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' });
        await drainPostRequest(requestId);
        expect(resp.body.issue).toBeUndefined();
        expect(resp.status).toBe(200);
        return resp.body;
    };

    const read = async (request, id) => {
        newRequestId();
        const resp = await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200);
        return resp.body;
    };

    const withoutData = { content: ['undefined'], extension: ['undefined'], modifierExtension: ['undefined'] };

    test('off: no data and no error, the pointers survive a PATCH of another field; on again: the same data', async () => {
        const clients = createSharedMockClients();
        const id = 'flag-rollback-keep';
        const seeded = await seedWithFlagOn(clients, id);

        const off = createRequestWithFlag(false, clients);
        expect(attachmentLabels(await read(off, id))).toEqual(withoutData);
        const patched = await patch(off, id, [{ op: 'replace', path: '/status', value: 'superseded' }]);
        expect(attachmentLabels(patched)).toEqual(withoutData);
        const storedOff = await readDocumentReferenceFromMongo(id);
        expect(storedOff.status).toBe('superseded');
        expect(blobMetasOf(storedOff)).toEqual(blobMetasOf(seeded));
        const readOff = await read(off, id);
        expect(attachmentLabels(readOff)).toEqual(withoutData);
        expect(readOff.content[0].attachment._blobMeta).toBeUndefined();

        const on = createRequestWithFlag(true, clients);
        expect(attachmentLabels(await read(on, id))).toEqual({
            content: [labelOf(DATA_A)],
            extension: [labelOf(DATA_B)],
            modifierExtension: [labelOf(DATA_C)]
        });
    });

    test('off: new data for an attachment with a pointer drops the pointer and goes to GridFS', async () => {
        const clients = createSharedMockClients();
        const id = 'flag-rollback-new-data';
        const seeded = await seedWithFlagOn(clients, id);

        const off = createRequestWithFlag(false, clients);
        // `add`, not `replace`: with the flag off the attachment is read without `data`.
        await patch(off, id, [{ op: 'add', path: '/content/0/attachment/data', value: DATA_D }]);

        const stored = await readDocumentReferenceFromMongo(id);
        expect(storedForms(stored)).toEqual({ content: ['gridfs'], extension: ['live'], modifierExtension: ['live'] });
        expect(blobMetasOf(stored).slice(1)).toEqual(blobMetasOf(seeded).slice(1));
        expect((await gridFsFiles()).map((file) => file.active)).toEqual([true]);
        expect(attachmentLabels(await read(off, id))).toEqual({
            ...withoutData,
            content: [labelOf(DATA_D)]
        });
        const on = createRequestWithFlag(true, clients);
        expect(attachmentLabels(await read(on, id))).toEqual({
            content: [labelOf(DATA_D)],
            extension: [labelOf(DATA_B)],
            modifierExtension: [labelOf(DATA_C)]
        });
    });
});
