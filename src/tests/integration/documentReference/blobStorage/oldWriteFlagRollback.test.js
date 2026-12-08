process.env.WRITE_PIPELINE_OPERATIONS = '';

const { describe, expect, test } = require('@jest/globals');
const { getHeaders, getTestContainer, mockHttpContext } = require('../../common');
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
const DATA_E = largeData('E');
const SMALL_E = Buffer.from('E'.repeat(30)).toString('base64');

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

    test('off: a $merge of the document just read changes nothing; on again: the same data', async () => {
        const clients = createSharedMockClients();
        const id = 'flag-rollback-merge-read';
        const seeded = await seedWithFlagOn(clients, id);

        const off = createRequestWithFlag(false, clients);
        const readOff = await read(off, id);
        newRequestId();
        const resp = await off.post('/4_0_0/DocumentReference/$merge').send(readOff).set(getHeaders()).expect(200);
        await drainPostRequest(requestId);
        const result = Array.isArray(resp.body) ? resp.body[0] : resp.body;
        expect(result.updated).toBe(false);

        const stored = await readDocumentReferenceFromMongo(id);
        expect(storedForms(stored)).toEqual({ content: ['live'], extension: ['live'], modifierExtension: ['live'] });
        expect(blobMetasOf(stored)).toEqual(blobMetasOf(seeded));
        const on = createRequestWithFlag(true, clients);
        expect(attachmentLabels(await read(on, id))).toEqual({
            content: [labelOf(DATA_A)],
            extension: [labelOf(DATA_B)],
            modifierExtension: [labelOf(DATA_C)]
        });
    });

    test.each([
        {
            name: 'the body just read, with another status',
            titles: ['a'],
            datas: [DATA_A],
            change: (body) => ({ ...body, status: 'superseded' }),
            expected: [['a', DATA_A]]
        },
        {
            name: 'the body without the first of two attachments',
            titles: ['a', 'b'],
            datas: [DATA_A, DATA_B],
            change: (body) => ({ ...body, content: [body.content[1]] }),
            expected: [['b', DATA_B]]
        },
        {
            name: 'the body with two attachments swapped',
            titles: ['a', 'b'],
            datas: [DATA_A, DATA_B],
            change: (body) => ({ ...body, content: [body.content[1], body.content[0]] }),
            expected: [['b', DATA_B], ['a', DATA_A]]
        }
    ])('off: a PUT of $name keeps the data of each attachment; on again: the same data', async ({ titles, datas, change, expected }) => {
        const clients = createSharedMockClients();
        const id = 'flag-rollback-put';
        const resource = buildDocumentReference({ id, datas });
        resource.content.forEach((item, i) => {
            item.attachment.title = titles[i];
        });
        newRequestId();
        await createRequestWithFlag(true, clients)
            .put(`/4_0_0/DocumentReference/${id}`).send(resource).set(getHeaders()).expect(201);
        await drainPostRequest(requestId);

        const off = createRequestWithFlag(false, clients);
        const readOff = await read(off, id);
        newRequestId();
        await off.put(`/4_0_0/DocumentReference/${id}`).send(change(readOff)).set(getHeaders()).expect(200);
        await drainPostRequest(requestId);

        const after = await read(createRequestWithFlag(true, clients), id);
        expect(after.content.map((item) => [item.attachment.title, labelOf(item.attachment.data)]))
            .toEqual(expected.map(([title, data]) => [title, labelOf(data)]));
    });

    test.each([
        {
            name: 'PUT of the body just read, with another status',
            verb: 'PUT',
            change: (body) => ({ ...body, status: 'superseded' }),
            expected: [['a', DATA_A], ['b', DATA_B]]
        },
        {
            name: 'PUT of the body without the first attachment',
            verb: 'PUT',
            change: (body) => ({ ...body, content: [body.content[1]] }),
            expected: [['b', DATA_B]]
        },
        {
            name: 'PUT of the body with the attachments swapped',
            verb: 'PUT',
            change: (body) => ({ ...body, content: [body.content[1], body.content[0]] }),
            expected: [['b', DATA_B], ['a', DATA_A]]
        },
        {
            name: 'PUT of the body with new data for the first attachment',
            verb: 'PUT',
            change: (body) => ({
                ...body,
                content: [{ ...body.content[0], attachment: { ...body.content[0].attachment, data: DATA_D } }, body.content[1]]
            }),
            expected: [['a', DATA_D], ['b', DATA_B]]
        },
        {
            name: '$merge of the body just read',
            verb: 'MERGE',
            change: (body) => body,
            expected: [['a', DATA_A], ['b', DATA_B]]
        },
        {
            name: '$merge deleting the first attachment by id',
            verb: 'MERGE',
            change: (body) => ({ ...body, content: [{ id: 'a-delete' }] }),
            expected: [['b', DATA_B]]
        }
    ])('global flag off: a $name keeps the data of each attachment; on again: the same data', async ({ verb, change, expected }) => {
        const clients = createSharedMockClients();
        const id = `flag-rollback-global-${sequence + 1}`;
        const resource = buildDocumentReference({ id, datas: [DATA_A, DATA_B] });
        resource.content.forEach((item, i) => {
            item.id = ['a', 'b'][i];
            item.attachment.title = ['a', 'b'][i];
        });
        newRequestId();
        await createRequestWithFlag(true, clients)
            .put(`/4_0_0/DocumentReference/${id}`).send(resource).set(getHeaders()).expect(201);
        await drainPostRequest(requestId);

        process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '0';
        try {
            const off = createRequestWithFlag(true, clients);
            const readOff = await read(off, id);
            expect(readOff.content.map((item) => item.attachment.data)).toEqual([undefined, undefined]);
            newRequestId();
            const target = verb === 'MERGE'
                ? off.post('/4_0_0/DocumentReference/$merge')
                : off.put(`/4_0_0/DocumentReference/${id}`);
            await target.send(change(readOff)).set(getHeaders()).expect(200);
            await drainPostRequest(requestId);
        } finally {
            process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
        }

        const after = await read(createRequestWithFlag(true, clients), id);
        expect(after.content.map((item) => [item.attachment.title, labelOf(item.attachment.data)]))
            .toEqual(expected.map(([title, data]) => [title, labelOf(data)]));
    });

    test.each([
        { name: 'PUT of new large data', verb: 'PUT', data: DATA_E, form: 'live' },
        { name: 'PUT of new small data', verb: 'PUT', data: SMALL_E, form: 'inline' },
        { name: '$merge of new large data', verb: 'MERGE', data: DATA_E, form: 'live' },
        { name: 'PATCH of new large data', verb: 'PATCH', data: DATA_E, form: 'live' },
        // stored as before: the old pointer next to the GridFS file
        { name: 'PUT of new large data over a pointer next to the GridFS file', verb: 'PUT', data: DATA_E, form: 'live', keepPointer: true },
        { name: 'PUT of new small data over a pointer next to the GridFS file', verb: 'PUT', data: SMALL_E, form: 'inline', keepPointer: true },
        { name: '$merge of new large data over a pointer next to the GridFS file', verb: 'MERGE', data: DATA_E, form: 'live', keepPointer: true }
    ])('global flag off: new data for an attachment goes to GridFS without its pointer; on again: a $name is served', async ({
        verb, data, form, keepPointer
    }) => {
        const clients = createSharedMockClients();
        const id = `flag-rollback-global-data-${sequence + 1}`;
        const resource = buildDocumentReference({ id, datas: [DATA_A, DATA_B] });
        resource.content.forEach((item, i) => {
            item.id = ['a', 'b'][i];
            item.attachment.title = ['a', 'b'][i];
        });
        newRequestId();
        await createRequestWithFlag(true, clients)
            .put(`/4_0_0/DocumentReference/${id}`).send(resource).set(getHeaders()).expect(201);
        await drainPostRequest(requestId);
        const seeded = await readDocumentReferenceFromMongo(id);
        const withDataOnFirst = (body, value) => ({
            ...body,
            content: [{ ...body.content[0], attachment: { ...body.content[0].attachment, data: value } }, body.content[1]]
        });

        process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '0';
        try {
            const off = createRequestWithFlag(true, clients);
            const readOff = await read(off, id);
            newRequestId();
            await off.put(`/4_0_0/DocumentReference/${id}`).send(withDataOnFirst(readOff, DATA_C)).set(getHeaders()).expect(200);
            await drainPostRequest(requestId);
        } finally {
            process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
        }
        if (keepPointer) {
            const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
            await db.collection('DocumentReference_4_0_0').updateOne(
                { id }, { $set: { 'content.0.attachment._blobMeta': seeded.content[0].attachment._blobMeta } }
            );
        } else {
            expect(storedForms(await readDocumentReferenceFromMongo(id)).content).toEqual(['gridfs', 'live']);
        }
        const on = createRequestWithFlag(true, clients);
        const readOn = await read(on, id);
        expect(readOn.content.map((item) => labelOf(item.attachment.data))).toEqual([labelOf(DATA_C), labelOf(DATA_B)]);

        if (verb === 'PATCH') {
            await patch(on, id, [{ op: 'replace', path: '/content/0/attachment/data', value: data }]);
        } else {
            newRequestId();
            const target = verb === 'MERGE'
                ? on.post('/4_0_0/DocumentReference/$merge')
                : on.put(`/4_0_0/DocumentReference/${id}`);
            await target.send(withDataOnFirst(readOn, data)).set(getHeaders()).expect(200);
            await drainPostRequest(requestId);
        }

        expect(storedForms(await readDocumentReferenceFromMongo(id)).content).toEqual([form, 'live']);
        expect((await gridFsFiles()).map((file) => file.active)).toEqual([false]);
        expect((await read(on, id)).content.map((item) => [item.attachment.title, labelOf(item.attachment.data)]))
            .toEqual([['a', labelOf(data)], ['b', labelOf(DATA_B)]]);
    });
});
