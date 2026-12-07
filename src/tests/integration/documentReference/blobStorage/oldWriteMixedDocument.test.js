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

const SMALL_G = 'G'.repeat(1024);
const DATA_A = largeData('A');
const DATA_M = largeData('M');
const SMALL_S = 'S'.repeat(1024);
const DATA_N = largeData('N');

const attachmentOf = (data) => ({ contentType: 'application/pdf', data });
const PATCH_HEADERS = () => ({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' });

const SEEDED = { id: undefined, datas: [SMALL_G], extension: [DATA_A] };
const WITH_ADDED = { datas: [SMALL_G, DATA_M, SMALL_S], extension: [DATA_A], modifierExtension: [DATA_N] };
const WITH_REPLACED = { datas: [DATA_M], extension: [DATA_A] };

describe('DocumentReference written with the flag off (GridFS), then changed with the flag on', () => {
    setUpDocumentReferenceBlobStorage();
    let sequence = 0;
    let requestId;

    const newRequestId = () => {
        sequence += 1;
        requestId = mockHttpContext({ systemGeneratedRequestId: `mixed-document-${sequence}` });
    };

    const seedWithFlagOff = async (clients, id) => {
        const off = createRequestWithFlag(false, clients);
        newRequestId();
        await off
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ ...SEEDED, id }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(requestId);
        const stored = await readDocumentReferenceFromMongo(id);
        expect(storedForms(stored)).toEqual({ content: ['gridfs'], extension: ['gridfs'], modifierExtension: [] });
        return stored;
    };

    const ADD_WRITERS = {
        PATCH: (on, id) => on
            .patch(`/4_0_0/DocumentReference/${id}`)
            .send([
                { op: 'add', path: '/content/-', value: { attachment: attachmentOf(DATA_M) } },
                { op: 'add', path: '/content/-', value: { attachment: attachmentOf(SMALL_S) } },
                {
                    op: 'add',
                    path: '/modifierExtension',
                    value: [{ url: 'https://example.com/modifier-extension', valueAttachment: attachmentOf(DATA_N) }]
                }
            ])
            .set(PATCH_HEADERS()),
        MERGE: (on, id) => on
            .post('/4_0_0/DocumentReference/$merge?smartMerge=false')
            .send(buildDocumentReference({ ...WITH_ADDED, id }))
            .set(getHeaders()),
        SMART_MERGE: (on, id) => on
            .post('/4_0_0/DocumentReference/$merge')
            .send(buildDocumentReference({ ...WITH_ADDED, id }))
            .set(getHeaders()),
        PUT: (on, id) => on
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ ...WITH_ADDED, id }))
            .set(getHeaders())
    };

    const REPLACE_WRITERS = {
        PATCH: (on, id) => on
            .patch(`/4_0_0/DocumentReference/${id}`)
            .send([{ op: 'replace', path: '/content/0/attachment/data', value: DATA_M }])
            .set(PATCH_HEADERS()),
        MERGE: (on, id) => on
            .post('/4_0_0/DocumentReference/$merge?smartMerge=false')
            .send(buildDocumentReference({ ...WITH_REPLACED, id }))
            .set(getHeaders()),
        PUT: (on, id) => on
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ ...WITH_REPLACED, id }))
            .set(getHeaders())
    };

    const write = async (writer, on, id) => {
        newRequestId();
        const resp = await writer(on, id);
        await drainPostRequest(requestId);
        expect(resp.status).toBe(200);
        expect(resp.body.issue).toBeUndefined();
        return resp.body;
    };

    const read = async (on, id) => {
        newRequestId();
        const resp = await on.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200);
        return resp.body;
    };

    const expectedLabels = ({ datas, extension = [], modifierExtension = [] }) => ({
        content: datas.map(labelOf),
        extension: extension.map(labelOf),
        modifierExtension: modifierExtension.map(labelOf)
    });

    test.each(Object.keys(ADD_WRITERS))(
        '%s adding attachments at the three paths keeps the GridFS ones and their files',
        async (verb) => {
            const clients = createSharedMockClients();
            const id = `mixed-add-${verb.toLowerCase()}`;
            const seeded = await seedWithFlagOff(clients, id);
            const on = createRequestWithFlag(true, clients);

            const body = await write(ADD_WRITERS[verb], on, id);

            if (verb === 'PATCH' || verb === 'PUT') {
                expect(attachmentLabels(body)).toEqual(expectedLabels(WITH_ADDED));
            }
            const stored = await readDocumentReferenceFromMongo(id);
            expect(storedForms(stored)).toEqual({
                content: ['gridfs', 'live', 'inline'],
                extension: ['gridfs'],
                modifierExtension: ['live']
            });
            expect(stored.content[0].attachment._file_id).toBe(seeded.content[0].attachment._file_id);
            expect(stored.extension[0].valueAttachment._file_id).toBe(seeded.extension[0].valueAttachment._file_id);
            expect((await gridFsFiles()).map((file) => file.active)).toEqual([true, true]);
            expect(attachmentLabels(await read(on, id))).toEqual(expectedLabels(WITH_ADDED));
        }
    );

    test.each(Object.keys(REPLACE_WRITERS))(
        '%s replacing the GridFS-backed content attachment deactivates its file, the extension one is untouched',
        async (verb) => {
            const clients = createSharedMockClients();
            const id = `mixed-replace-${verb.toLowerCase()}`;
            const seeded = await seedWithFlagOff(clients, id);
            const on = createRequestWithFlag(true, clients);

            const body = await write(REPLACE_WRITERS[verb], on, id);

            if (verb === 'PATCH' || verb === 'PUT') {
                expect(attachmentLabels(body)).toEqual(expectedLabels(WITH_REPLACED));
            }
            const stored = await readDocumentReferenceFromMongo(id);
            expect(storedForms(stored)).toEqual({ content: ['live'], extension: ['gridfs'], modifierExtension: [] });
            expect(stored.extension[0].valueAttachment._file_id).toBe(seeded.extension[0].valueAttachment._file_id);
            const activeById = Object.fromEntries((await gridFsFiles()).map((file) => [file.id, file.active]));
            expect(activeById).toEqual({
                [seeded.content[0].attachment._file_id]: false,
                [seeded.extension[0].valueAttachment._file_id]: true
            });
            expect(attachmentLabels(await read(on, id))).toEqual(expectedLabels(WITH_REPLACED));
        }
    );

    test.each(['$merge', '$merge?smartMerge=false'])('unchanged %s resend keeps the version', async (operation) => {
        const clients = createSharedMockClients();
        const id = `mixed-resend-${operation.length}`;
        await seedWithFlagOff(clients, id);
        const on = createRequestWithFlag(true, clients);

        newRequestId();
        await on
            .post(`/4_0_0/DocumentReference/${operation}`)
            .send(buildDocumentReference({ ...SEEDED, id }))
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(requestId);

        const stored = await readDocumentReferenceFromMongo(id);
        expect(stored.meta.versionId).toBe('1');
        expect(storedForms(stored)).toEqual({ content: ['gridfs'], extension: ['gridfs'], modifierExtension: [] });
        expect((await gridFsFiles()).map((file) => file.active)).toEqual([true, true]);
    });
});
