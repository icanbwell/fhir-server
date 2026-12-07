process.env.WRITE_PIPELINE_OPERATIONS = '';

const { describe, expect, test } = require('@jest/globals');
const { createTestRequest, getHeaders } = require('../../common');
const {
    attachmentLabels,
    buildDocumentReference,
    contentLabels,
    countLiveObjectsWith,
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
const SMALL_DATA = 'c3ludGhldGlj';

describe('DocumentReference $merge with attachments in cloud storage', () => {
    const { getRequestId } = setUpDocumentReferenceBlobStorage();

    const seed = async (request, id, datas) => {
        await request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ id, datas }))
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(getRequestId());
    };

    const merge = async (request, id, datas, query = '') => {
        await request
            .post(`/4_0_0/DocumentReference/$merge${query}`)
            .send(buildDocumentReference({ id, datas }))
            .set(getHeaders())
            .expect(200);
        await drainPostRequest(getRequestId());
    };

    const read = async (request, id) => {
        const resp = await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200);
        return resp.body;
    };

    test('re-sending an unchanged resource is a no-op', async () => {
        const request = await createTestRequest(registerMockClients);
        const id = 'merge-unchanged';
        await seed(request, id, [DATA_A]);

        await merge(request, id, [DATA_A]);

        const resource = await read(request, id);
        expect(contentLabels(resource)).toEqual([labelOf(DATA_A)]);
        expect(resource.meta.versionId).toBe('1');
    });

    test('merging a new attachment into a stored one keeps both', async () => {
        const request = await createTestRequest(registerMockClients);
        const id = 'merge-add-attachment';
        await seed(request, id, [DATA_A]);
        const before = await readDocumentReferenceFromMongo(id);

        await merge(request, id, [DATA_B]);

        const resource = await read(request, id);
        expect(contentLabels(resource)).toEqual([labelOf(DATA_A), labelOf(DATA_B)]);
        const after = await readDocumentReferenceFromMongo(id);
        expect(after.content[0].attachment.data).toBeUndefined();
        expect(after.content[0].attachment._blobMeta).toEqual(before.content[0].attachment._blobMeta);
    });

    test.each([
        { name: 'one of two stored attachments', stored: [DATA_A, DATA_B], sent: [DATA_B] },
        { name: 'one copy of two stored with the same data', stored: [DATA_A, DATA_A], sent: [DATA_A] },
        { name: 'both copies of two stored with the same data', stored: [DATA_A, DATA_A], sent: [DATA_A, DATA_A] }
    ])('re-sending $name is a no-op: no duplicate, nothing re-uploaded or deleted', async ({ stored, sent }) => {
        const request = await createTestRequest(registerMockClients);
        const id = 'merge-unchanged-many';
        await seed(request, id, stored);
        const before = await readDocumentReferenceFromMongo(id);

        await merge(request, id, sent);

        const resource = await read(request, id);
        expect(contentLabels(resource)).toEqual(stored.map(labelOf));
        expect(resource.meta.versionId).toBe('1');
        const after = await readDocumentReferenceFromMongo(id);
        expect(after.content.map((c) => c.attachment._blobMeta)).toEqual(before.content.map((c) => c.attachment._blobMeta));
        expect(countLiveObjectsWith(DATA_A)).toBe(stored.filter((data) => data === DATA_A).length);
    });

    test('smartMerge=false with a different attachment replaces the stored one', async () => {
        const request = await createTestRequest(registerMockClients);
        const id = 'merge-replace';
        await seed(request, id, [DATA_A]);

        await merge(request, id, [DATA_B], '?smartMerge=false');

        expect(contentLabels(await read(request, id))).toEqual([labelOf(DATA_B)]);
    });

    test('smartMerge=false removing the second attachment keeps the first one\'s pointer', async () => {
        const request = await createTestRequest(registerMockClients);
        const id = 'merge-remove-second';
        await seed(request, id, [DATA_A, DATA_B]);
        const before = await readDocumentReferenceFromMongo(id);

        await merge(request, id, [DATA_A], '?smartMerge=false');

        const after = await readDocumentReferenceFromMongo(id);
        expect(after.content).toHaveLength(1);
        expect(after.content[0].attachment._blobMeta).toEqual(before.content[0].attachment._blobMeta);
        expect(contentLabels(await read(request, id))).toEqual([labelOf(DATA_A)]);
    });

    test.each([
        { name: 'the first of three content attachments', path: 'content', stored: [['a', DATA_A], ['b', DATA_B], ['c', DATA_C]], deleted: 'a' },
        { name: 'the first of two root extensions', path: 'extension', stored: [['a', DATA_A], ['b', DATA_B]], deleted: 'a' },
        { name: 'an inline attachment before one in cloud storage', path: 'content', stored: [['x', SMALL_DATA], ['a', DATA_A]], deleted: 'x' },
        { name: 'an attachment in cloud storage before an inline one', path: 'content', stored: [['a', DATA_A], ['x', SMALL_DATA]], deleted: 'a' }
    ])('removing $name with a -delete id keeps the data of every other attachment', async ({ path, stored, deleted }) => {
        const request = await createTestRequest(registerMockClients);
        const id = 'merge-delete-shift';
        const datas = stored.map(([, data]) => data);
        const resource = path === 'content'
            ? buildDocumentReference({ id, datas })
            : buildDocumentReference({ id, datas: [SMALL_DATA], extension: datas });
        resource[path].forEach((item, i) => {
            item.id = stored[i][0];
        });
        await request.put(`/4_0_0/DocumentReference/${id}`).send(resource).set(getHeaders()).expect(201);
        await drainPostRequest(getRequestId());

        const removal = buildDocumentReference({ id, datas: [] });
        delete removal.content;
        removal[path] = [{ id: `${deleted}-delete` }];
        await request.post('/4_0_0/DocumentReference/$merge').send(removal).set(getHeaders()).expect(200);
        await drainPostRequest(getRequestId());

        const kept = stored.filter(([itemId]) => itemId !== deleted);
        const merged = await read(request, id);
        expect(merged[path].map((item) => item.id)).toEqual(kept.map(([itemId]) => itemId));
        expect(attachmentLabels(merged)[path]).toEqual(kept.map(([, data]) => labelOf(data)));
    });
});
