'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// Base64LeafConflict belongs to externalized attachments in an array while the DocumentReference
// flag is on. With the flag off, and for Binary (its data is not in an array), a concurrent write
// ends as it did before: it is never a conflict.

const { afterEach, beforeEach, describe, expect, jest, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const { BLOB_OP } = require('../../../../constants');
const {
    ENV_FLAG_OFF, ENV_ON, WRITES, buildDocumentReference, createRequestAsync, restoreEnv,
    saveEnv, settle
} = require('./blobStorageTestSupport');

const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
const item = (title, n) => ({
    attachment: { contentType: 'text/plain', title, data: dataOf(n) }
});

describe('Base64LeafConflict is not raised where it does not belong', () => {
    let savedEnv;
    let requestId;

    beforeEach(async () => {
        savedEnv = saveEnv();
        await commonBeforeEach();
        requestId = mockHttpContext();
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    // another writer, after the request has read the document and before it writes: the
    // pointers of the stored document are replaced and the version moves on
    const writeBetween = (collection, id, pointersOf) => {
        const manager = getTestContainer().base64DataManager;
        const original = manager.transformAsync.bind(manager);
        let done = false;
        jest.spyOn(manager, 'transformAsync').mockImplementation(async (...args) => {
            const result = await original(...args);
            if (args[1] === BLOB_OP.INSERT && args[0].id === id && !done) {
                done = true;
                const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
                const stored = await db.collection(collection).findOne({ id });
                await db.collection(collection).updateOne({ id }, {
                    $set: {
                        ...pointersOf(),
                        'meta.versionId': String(Number(stored.meta.versionId) + 1)
                    }
                });
            }
            return result;
        });
    };
    const moved = (index, path) => ({
        hash: `other-writer-${index}`, rawSize: 1,
        lastUpdated: new Date(Date.now() + 100000 + index), ...(path ? { path } : {})
    });

    test.each([
        ['PUT', (request, id) => request.put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ id, content: [item('same', 1), item('same', 0)] }))
            .set(getHeaders())],
        ['$merge', (request, id) => request.post('/4_0_0/DocumentReference/$merge')
            .send(buildDocumentReference({ id, content: [item('same', 1), item('same', 0)] }))
            .set(getHeaders())]
    ])('DocumentReference with the flag off: a %s is no conflict', async (_name, write) => {
        const on = await createRequestAsync(ENV_ON);
        const created = await WRITES.merge(on, buildDocumentReference({
            id: 'flag-off-scope', content: [item('same', 0), item('same', 0)]
        }));
        await settle(requestId);
        const id = created.body.id;
        const request = await createRequestAsync(ENV_FLAG_OFF, { carryOverS3: true });
        writeBetween('DocumentReference_4_0_0', id, () => ({
            'content.0.attachment._blobMeta': moved(0, 'content/0/attachment'),
            'content.1.attachment._blobMeta': moved(1, 'content/1/attachment')
        }));

        const response = await write(request, id);
        await settle(requestId);

        expect(response.status).toBeLessThan(300);
    });

    const META = buildDocumentReference({ id: 'unused' }).meta;
    const binary = (id, data) => ({
        resourceType: 'Binary', id, meta: META, contentType: 'text/plain', data
    });

    test.each([
        ['PUT', (request, id, data) => request.put(`/4_0_0/Binary/${id}`)
            .send(binary(id, data)).set(getHeaders())],
        ['$merge', (request, id, data) => request.post('/4_0_0/Binary/$merge')
            .send(binary(id, data)).set(getHeaders())]
    ])('Binary: a %s over a concurrent write is no conflict', async (_name, write) => {
        const request = await createRequestAsync(ENV_ON);
        const seed = await request.post('/4_0_0/Binary/$merge')
            .send(binary('binary-scope', dataOf(0))).set(getHeaders());
        await settle(requestId);
        const id = seed.body.id;
        writeBetween('Binary_4_0_0', id, () => ({ _blobMeta: moved(0) }));

        const response = await write(request, id, dataOf(1));
        await settle(requestId);

        expect(response.status).toBeLessThan(300);
    });
});
