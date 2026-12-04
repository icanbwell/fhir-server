'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// As base64LeafConflictResponse, for the attachments of extension[] and modifierExtension[]: a
// write meets a version another writer has stored, and cannot tell which of two alike attachments
// it edits. A PATCH is not here: it writes by `_uuid` with no version filter, so it never meets
// another version.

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
const URL = 'http://example.com/synthetic';
const ARRAYS = ['extension', 'modifierExtension'];

const elementOf = (title, n) => ({
    url: URL, valueAttachment: { contentType: 'text/plain', title, data: dataOf(n) }
});
const buildWith = (array, id, numbers) => {
    const resource = buildDocumentReference({ id });
    resource[array] = numbers.map((n) => elementOf('same', n));
    return resource;
};
const dataIn = (array, resource) => resource[array].map((element) => element.valueAttachment.data);

const WRITES_OF_THE_REQUEST = {
    put: (request, array, id) => request
        .put(`/4_0_0/DocumentReference/${id}`)
        .send(buildWith(array, id, [1, 0]))
        .set(getHeaders()),
    merge: (request, array, id) => request
        .post('/4_0_0/DocumentReference/$merge')
        .send(buildWith(array, id, [1, 0]))
        .set(getHeaders())
};

describe('DocumentReference extension write that ends in Base64LeafConflict', () => {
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
    const writeBetween = (array, id) => {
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
                    path: `${array}/${index}/valueAttachment`
                });
                await db.collection('DocumentReference_4_0_0').updateOne({ id }, {
                    $set: {
                        [`${array}.0.valueAttachment._blobMeta`]: moved(0),
                        [`${array}.1.valueAttachment._blobMeta`]: moved(1),
                        'meta.versionId': String(Number(stored.meta.versionId) + 1)
                    }
                });
            }
            return result;
        });
    };

    // what each write of the request ends in
    const OUTCOMES = {
        // 409 with an OperationOutcome of code conflict, not a 500; the document is as the other
        // writer left it and the objects the refused request uploaded are gone again
        conflict: async ({ response, array, id, before, objectsBefore }) => {
            expect(response.status).toBe(409);
            expect(response.body.resourceType).toBe('OperationOutcome');
            expect(response.body.issue[0].code).toBe('conflict');
            const after = await getMongoDocument(id);
            expect(after.meta.versionId).toBe(String(Number(before.meta.versionId) + 1));
            expect(after[array].map((element) => element.valueAttachment._blobMeta.hash))
                .toStrictEqual(['other-writer-0', 'other-writer-1']);
            expect(Object.keys(liveObjects()).sort()).toStrictEqual(objectsBefore);
        },
        // Observed behaviour: 200, the write checks no version. Its versionId is the one it read
        // plus one, so it replaces the version of the other writer under the same number. The
        // live bucket then holds the objects of version 1 and those of the request (observed,
        // not asserted: not a requirement)
        overwrite: async ({ request: writer, response, array, id, before }) => {
            expect(response.status).toBe(200);
            const after = await getMongoDocument(id);
            expect(after.meta.versionId).toBe(String(Number(before.meta.versionId) + 1));
            const read = await writer
                .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200);
            expect(dataIn(array, read.body)).toStrictEqual([dataOf(1), dataOf(0)]);
        }
    };
    // This write path answers a PUT with 200 and writes over what is stored (it checks no
    // version), so only a $merge meets the matching
    const EXPECTED = { put: 'overwrite', merge: 'conflict' };

    test.each(ARRAYS.flatMap((array) => Object.keys(WRITES_OF_THE_REQUEST).map((how) => [
        array, how, EXPECTED[how]
    ])))(
        '%s, %s: the write ends in %s',
        async (array, how, outcome) => {
            const created = await WRITES.merge(
                request, buildWith(array, `conflict-${how}`, [0, 0])
            );
            await settle(requestId);
            const id = created.body.id;
            const before = await getMongoDocument(id);
            const objectsBefore = Object.keys(liveObjects()).sort();
            writeBetween(array, id);
            // a request id of its own: the clean-up of the requests before it clears the request
            // cache of their id when it ends, which can be while this one runs
            requestId = mockHttpContext({ systemGeneratedRequestId: 'conflicting-request' });

            const response = await WRITES_OF_THE_REQUEST[how](request, array, id);
            await settle(requestId);

            await OUTCOMES[outcome]({ request, response, array, id, before, objectsBefore });
        }
    );
});
