'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// A write meets a version another writer has stored, and cannot tell which of two alike
// attachments it edits: Base64LeafConflict. The answer has to say so, not be a 500.
// A PATCH is not here: it writes by `_uuid` with no version filter (see patchWriter), so it never
// meets another version and never reaches the matching; it overwrites what is stored.

const { afterEach, beforeEach, describe, expect, jest, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const { BLOB_OP } = require('../../../../constants');
const {
    ENV_ON, WRITES, buildDocumentReference, createRequestAsync, getMongoDocument, restoreEnv,
    saveEnv, settle
} = require('./blobStorageTestSupport');

const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
const item = (title, n) => ({
    attachment: { contentType: 'text/plain', title, data: dataOf(n) }
});

const WRITES_OF_THE_REQUEST = {
    put: (request, id) => request
        .put(`/4_0_0/DocumentReference/${id}`)
        .send(buildDocumentReference({ id, content: [item('same', 1), item('same', 0)] }))
        .set(getHeaders()),
    merge: (request, id) => request
        .post('/4_0_0/DocumentReference/$merge')
        .send(buildDocumentReference({ id, content: [item('same', 1), item('same', 0)] }))
        .set(getHeaders())
};

describe('DocumentReference write that ends in Base64LeafConflict', () => {
    let savedEnv;
    let requestId;
    let request;

    beforeEach(async () => {
        savedEnv = saveEnv();
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createRequestAsync(ENV_ON);
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    const liveObjects = () => getTestContainer().base64FieldCloudStorageClient.uploadedData;

    // another writer, after the request has read the document and before it writes: both
    // attachments get objects the request has not read, and the version moves on
    const writeBetween = (id) => {
        const manager = getTestContainer().base64DataManager;
        const original = manager.transformAsync.bind(manager);
        let done = false;
        jest.spyOn(manager, 'transformAsync').mockImplementation(async (...args) => {
            const result = await original(...args);
            if (args[1] === BLOB_OP.INSERT && args[0].id === id && !done) {
                done = true;
                const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
                const stored = await db.collection('DocumentReference_4_0_0').findOne({ id });
                const moved = (index) => ({
                    hash: `other-writer-${index}`, rawSize: 1,
                    lastUpdated: new Date(Date.now() + 100000 + index),
                    path: `content/${index}/attachment`
                });
                await db.collection('DocumentReference_4_0_0').updateOne({ id }, {
                    $set: {
                        'content.0.attachment._blobMeta': moved(0),
                        'content.1.attachment._blobMeta': moved(1),
                        'meta.versionId': String(Number(stored.meta.versionId) + 1)
                    }
                });
            }
            return result;
        });
    };

    // This write path answers a PUT with 200 and writes over what is stored (it checks no version),
    // so a PUT never meets the matching here; only a $merge does.
    test.each(Object.keys(WRITES_OF_THE_REQUEST).filter((how) => how !== 'put'))(
        '%s: the answer is a 409 with an OperationOutcome of code conflict, not a 500',
        async (how) => {
            const created = await WRITES.merge(request, buildDocumentReference({
                id: `conflict-${how}`, content: [item('same', 0), item('same', 0)]
            }));
            await settle(requestId);
            const id = created.body.id;
            const before = await getMongoDocument(id);
            const objectsBefore = Object.keys(liveObjects()).sort();
            writeBetween(id);
            // a request id of its own: the clean-up of the requests before it clears the request
            // cache of their id when it ends, which can be while this one runs
            requestId = mockHttpContext({ systemGeneratedRequestId: 'conflicting-request' });

            const response = await WRITES_OF_THE_REQUEST[how](request, id);
            await settle(requestId);

            expect(response.status).toBe(409);
            expect(response.body.resourceType).toBe('OperationOutcome');
            expect(response.body.issue[0].code).toBe('conflict');
            const after = await getMongoDocument(id);
            expect(after.meta.versionId).toBe(String(Number(before.meta.versionId) + 1));
            // the objects the refused request uploaded are gone again
            expect(Object.keys(liveObjects()).sort()).toStrictEqual(objectsBefore);
        }
    );
    // One request, two resources, one of them in conflict: what the answer says and what is written
    test('a $merge of two resources, one in conflict: 409, the other is written', async () => {
        const first = await WRITES.merge(request, buildDocumentReference({
            id: 'conflict-many', content: [item('same', 0), item('same', 0)]
        }));
        const second = await WRITES.merge(request, buildDocumentReference({
            id: 'written-many', content: [item('only', 0)]
        }));
        await settle(requestId);
        const conflictId = first.body.id;
        const otherId = second.body.id;
        writeBetween(conflictId);
        // a request id of its own: the clean-up of the requests before it clears the request
        // cache of their id when it ends, which can be while this one runs
        requestId = mockHttpContext({ systemGeneratedRequestId: 'conflicting-request' });

        const response = await request
            .post('/4_0_0/DocumentReference/$merge')
            .send([
                buildDocumentReference({
                    id: conflictId, content: [item('same', 1), item('same', 0)]
                }),
                buildDocumentReference({
                    id: otherId, content: [item('only', 0), item('more', 3)]
                })
            ])
            .set(getHeaders());
        await settle(requestId);

        expect(response.status).toBe(409);
        expect(response.body.resourceType).toBe('OperationOutcome');
        expect(response.body.issue[0].code).toBe('conflict');
        // the resource in conflict is as the other writer left it; the other resource is written
        expect((await getMongoDocument(conflictId)).meta.versionId).toBe('2');
        const written = await getMongoDocument(otherId);
        expect(written.meta.versionId).toBe('2');
        expect(written.content.map((entry) => entry.attachment.title))
            .toStrictEqual(['only', 'more']);
    });
});
