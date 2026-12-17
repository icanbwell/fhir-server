const { describe, expect, jest, test } = require('@jest/globals');
const { createTestRequest, getHeaders, getTestContainer, mockHttpContext } = require('../../common');
const {
    buildDocumentReference,
    contentLabels,
    drainPostRequest,
    labelOf,
    largeData,
    readDocumentReferenceFromMongo,
    registerMockClients,
    setUpDocumentReferenceBlobStorage
} = require('./documentReferenceBlobStorageSetup');

const DATA_A = largeData('A');
const DATA_B = largeData('B');
const DATA_C = largeData('C');
const DATA_D = largeData('D');
const DATA_E = largeData('E');

const attachmentOf = (data) => ({ attachment: { contentType: 'application/pdf', data } });
const replaceData = (index, data) => [{ op: 'replace', path: `/content/${index}/attachment/data`, value: data }];

describe('DocumentReference live objects after a write: the current and the previous object of each attachment are kept', () => {
    setUpDocumentReferenceBlobStorage();
    let sequence = 0;
    let requestId;

    // A fresh request id per write, as real requests have: the per-request stashes of one write
    // must not leak into the next.
    const newRequestId = () => {
        sequence += 1;
        requestId = mockHttpContext({ systemGeneratedRequestId: `live-object-cleanup-${sequence}` });
    };

    const WRITERS = {
        MERGE: (request, id, step) => request
            .post('/4_0_0/DocumentReference/$merge?smartMerge=false')
            .send(buildDocumentReference({ id, datas: step.datas }))
            .set(getHeaders()),
        PUT: (request, id, step) => request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ id, datas: step.datas }))
            .set(getHeaders()),
        PATCH: (request, id, step) => request
            .patch(`/4_0_0/DocumentReference/${id}`)
            .send(step.patch)
            .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })
    };

    const write = async (request, verb, id, step) => {
        newRequestId();
        const resp = await WRITERS[verb](request, id, step);
        expect(resp.body.issue).toBeUndefined();
        expect(resp.status).toBeLessThan(300);
        await drainPostRequest(requestId);
    };

    const seed = async (request, id, datas) => {
        newRequestId();
        await request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ id, datas }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(requestId);
        return readDocumentReferenceFromMongo(id);
    };

    const read = async (request, id) => {
        newRequestId();
        const resp = await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200);
        return resp.body;
    };

    const liveKeysOf = (uuid) => Object.keys(getTestContainer().base64FieldCloudStorageClient.uploadedData)
        .filter((key) => key.startsWith(`DocumentReference_4_0_0/${uuid}/`))
        .sort();

    const referencedKeys = (...docs) => [...new Set(docs.flatMap((doc) => doc.content
        .map((content) => content.attachment._blobMeta)
        .filter(Boolean)
        .map((blobMeta) => `DocumentReference_4_0_0/${doc._uuid}/${blobMeta.hash}/${new Date(blobMeta.lastUpdated).getTime()}`)
    ))].sort();

    // Each step: the content the write leads to (also the $merge / PUT body) and the PATCH doing it.
    const SCENARIOS = {
        'one of two with the same data changed': {
            stored: [DATA_A, DATA_A],
            steps: [
                { datas: [DATA_A, DATA_C], patch: replaceData(1, DATA_C) },
                { datas: [DATA_A, DATA_D], patch: replaceData(1, DATA_D) }
            ]
        },
        'one of two with the same data removed': {
            stored: [DATA_A, DATA_A],
            steps: [
                { datas: [DATA_A], patch: [{ op: 'remove', path: '/content/1' }] },
                { datas: [DATA_C], patch: replaceData(0, DATA_C) }
            ]
        },
        'two with the same data reordered, then one changed': {
            stored: [DATA_A, DATA_A, DATA_B],
            steps: [
                { datas: [DATA_B, DATA_A, DATA_A], patch: [{ op: 'move', from: '/content/2', path: '/content/0' }] },
                { datas: [DATA_B, DATA_A, DATA_C], patch: replaceData(2, DATA_C) }
            ]
        },
        'the second with the same data added later, then one changed': {
            stored: [DATA_A],
            steps: [
                { datas: [DATA_A, DATA_A], patch: [{ op: 'add', path: '/content/-', value: attachmentOf(DATA_A) }] },
                { datas: [DATA_A, DATA_C], patch: replaceData(1, DATA_C) }
            ]
        },
        'three different reordered, then one added, then one removed': {
            stored: [DATA_A, DATA_B, DATA_C],
            steps: [
                { datas: [DATA_C, DATA_A, DATA_B], patch: [{ op: 'move', from: '/content/2', path: '/content/0' }] },
                {
                    datas: [DATA_C, DATA_A, DATA_B, DATA_D],
                    patch: [{ op: 'add', path: '/content/-', value: attachmentOf(DATA_D) }],
                    addsOrRemovesOnly: true
                },
                { datas: [DATA_C, DATA_B, DATA_D], patch: [{ op: 'remove', path: '/content/1' }], addsOrRemovesOnly: true },
                { datas: [DATA_C, DATA_B, DATA_E], patch: replaceData(2, DATA_E) }
            ]
        }
    };

    const CASES = Object.keys(SCENARIOS).flatMap((name) => ['MERGE', 'PUT', 'PATCH'].map((verb) => [name, verb]));

    test.each(CASES)('%s (%s)', async (name, verb) => {
        const request = await createTestRequest(registerMockClients);
        const id = `cleanup-${sequence + 1}`;
        const { stored, steps } = SCENARIOS[name];
        let previous = await seed(request, id, stored);
        expect(liveKeysOf(previous._uuid)).toEqual(referencedKeys(previous));

        for (const step of steps) {
            const keysBefore = liveKeysOf(previous._uuid);
            await write(request, verb, id, step);

            const resource = await read(request, id);
            expect(contentLabels(resource)).toEqual(step.datas.map(labelOf));
            const current = await readDocumentReferenceFromMongo(id);
            const keys = liveKeysOf(current._uuid);
            if (step.addsOrRemovesOnly) {
                // A write that changes no stored attachment starts no cleanup (as for Binary): the
                // older objects may stay until the next change, but nothing referenced goes.
                expect(keys).toEqual(expect.arrayContaining(referencedKeys(previous, current)));
                expect([...keysBefore, ...referencedKeys(current)]).toEqual(expect.arrayContaining(keys));
            } else {
                expect(keys).toEqual(referencedKeys(previous, current));
            }
            previous = current;
        }
    });

    test('a PATCH copy onto another position, then changes of the copies', async () => {
        const request = await createTestRequest(registerMockClients);
        const id = 'cleanup-patch-copy';
        let previous = await seed(request, id, [DATA_A, DATA_B]);
        const steps = [
            { datas: [DATA_A, DATA_B, DATA_A], patch: [{ op: 'copy', from: '/content/0', path: '/content/2' }] },
            { datas: [DATA_C, DATA_B, DATA_A], patch: replaceData(0, DATA_C) },
            { datas: [DATA_C, DATA_B, DATA_D], patch: replaceData(2, DATA_D) }
        ];

        for (const step of steps) {
            await write(request, 'PATCH', id, step);

            const resource = await read(request, id);
            expect(contentLabels(resource)).toEqual(step.datas.map(labelOf));
            const current = await readDocumentReferenceFromMongo(id);
            expect(liveKeysOf(current._uuid)).toEqual(referencedKeys(previous, current));
            previous = current;
        }
    });

    test('deleting the resource deletes every live object of its attachments, listing them once', async () => {
        const request = await createTestRequest(registerMockClients);
        const id = 'cleanup-delete';
        await seed(request, id, [DATA_A, DATA_A, DATA_B]);
        await write(request, 'PUT', id, { datas: [DATA_A, DATA_C, DATA_B] });
        const stored = await readDocumentReferenceFromMongo(id);
        expect(liveKeysOf(stored._uuid).length).toBeGreaterThan(0);
        const list = jest.spyOn(getTestContainer().base64FieldCloudStorageClient, 'listObjectsAsync');

        newRequestId();
        await request.delete(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(204);
        await drainPostRequest(requestId);

        expect(liveKeysOf(stored._uuid)).toEqual([]);
        // the attachments share the live prefix of the resource: one listing covers them all
        expect(list.mock.calls.filter(([{ prefix }]) => prefix === `DocumentReference_4_0_0/${stored._uuid}/`)).toHaveLength(1);
        list.mockRestore();
    });

    const withIds = (id, entries, extension) => ({
        ...buildDocumentReference({ id, datas: [], extension }),
        content: entries.map(([contentId, data]) => ({ id: contentId, ...attachmentOf(data) }))
    });

    const writeBody = async (request, verb, id, body) => {
        newRequestId();
        const target = verb === 'MERGE'
            ? request.post('/4_0_0/DocumentReference/$merge')
            : request.put(`/4_0_0/DocumentReference/${id}`);
        const resp = await target.send(body).set(getHeaders());
        expect(resp.status).toBeLessThan(300);
        expect([resp.body].flat().map((result) => result.issue)).toEqual([undefined]);
        await drainPostRequest(requestId);
    };

    // A write that only removes an attachment starts no cleanup, so the removed attachment's
    // object can be newer than every pointer the document still holds when it is deleted.
    test.each([
        {
            name: '$merge adds one, then removes it by id',
            steps: (id) => [
                { verb: 'PUT', body: withIds(id, [['a', DATA_A]]) },
                { verb: 'MERGE', body: withIds(id, [['a', DATA_A], ['b', DATA_B]]) },
                { verb: 'MERGE', body: { ...buildDocumentReference({ id, datas: [] }), content: [{ id: 'b-delete' }] } }
            ]
        },
        {
            name: 'PUT adds one, then PUT without it',
            steps: (id) => [
                { verb: 'PUT', body: withIds(id, [['a', DATA_A]]) },
                { verb: 'PUT', body: withIds(id, [['a', DATA_A], ['b', DATA_B]]) },
                { verb: 'PUT', body: withIds(id, [['a', DATA_A]]) }
            ]
        },
        {
            name: 'PATCH adds one, then PATCH removes it',
            steps: (id) => [
                { verb: 'PUT', body: withIds(id, [['a', DATA_A]]) },
                { verb: 'PATCH', patch: [{ op: 'add', path: '/content/-', value: { id: 'b', ...attachmentOf(DATA_B) } }] },
                { verb: 'PATCH', patch: [{ op: 'remove', path: '/content/1' }] }
            ]
        },
        {
            name: 'the second of two with the same data removed by PUT',
            steps: (id) => [
                { verb: 'PUT', body: withIds(id, [['a', DATA_A], ['b', DATA_A]]) },
                { verb: 'PUT', body: withIds(id, [['a', DATA_A]]) }
            ]
        },
        {
            name: 'PUT adds a root extension, then PUT without it',
            steps: (id) => [
                { verb: 'PUT', body: withIds(id, [['a', DATA_A]]) },
                { verb: 'PUT', body: withIds(id, [['a', DATA_A]], [DATA_B]) },
                { verb: 'PUT', body: withIds(id, [['a', DATA_A]]) }
            ]
        }
    ])('deleting the resource also deletes the object of an attachment removed earlier: $name', async ({ steps }) => {
        const request = await createTestRequest(registerMockClients);
        const id = `cleanup-delete-removed-${sequence + 1}`;
        for (const step of steps(id)) {
            if (step.verb === 'PATCH') {
                await write(request, 'PATCH', id, step);
            } else {
                await writeBody(request, step.verb, id, step.body);
            }
        }
        const resource = await read(request, id);
        expect(contentLabels(resource)).toEqual([labelOf(DATA_A)]);
        const stored = await readDocumentReferenceFromMongo(id);
        expect(liveKeysOf(stored._uuid).length).toBeGreaterThan(referencedKeys(stored).length);

        newRequestId();
        await request.delete(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(204);
        await drainPostRequest(requestId);

        expect(liveKeysOf(stored._uuid)).toEqual([]);
    });
});
