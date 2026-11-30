'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// A request meets a version another writer has written since the request read the document. Its
// externalized data is matched to the attachment of that version by what the attachment is (its
// body without the data and the pointer), not by its position.

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const deepcopy = require('deepcopy');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const { FhirRequestInfo } = require('../../../../utils/fhirRequestInfo');
const { BLOB_OP } = require('../../../../constants');
const {
    ENV_ON, WRITES, buildDocumentReference, createRequestAsync, getMongoDocument, restoreEnv,
    saveEnv, settle
} = require('./blobStorageTestSupport');

// one payload per number, above the 1 KB threshold
const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
const numberOf = (data) => (typeof data === 'string' ? data.charCodeAt(0) - 65 : undefined);
const item = (title, n) => ({
    attachment: { contentType: 'text/plain', title, data: dataOf(n) }
});

const makeRequestInfo = (requestId) => new FhirRequestInfo({
    user: 'test-user',
    scope: 'user/*.read user/*.write access/*.*',
    remoteIpAddress: '127.0.0.1',
    requestId,
    userRequestId: requestId,
    protocol: 'https',
    originalUrl: '/4_0_0/DocumentReference',
    path: '/4_0_0/DocumentReference',
    host: 'localhost',
    body: null,
    accept: 'application/fhir+json',
    isUser: false,
    userType: null,
    personIdFromJwtToken: null,
    masterPersonIdFromJwtToken: null,
    managingOrganizationId: null,
    headers: {},
    method: 'POST',
    contentTypeFromHeader: null,
    alternateUserId: ''
});

describe('DocumentReference attachments matched across a concurrent write', () => {
    let savedEnv;
    let requestId;
    let request;
    let counter = 0;

    beforeEach(async () => {
        savedEnv = saveEnv();
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createRequestAsync(ENV_ON);
    });

    afterEach(async () => {
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    // another writer: a PUT writes every object again, a $merge appends to what is there and
    // leaves the objects of the attachments it does not touch
    const writeConcurrently = async (id, content, how) => {
        if (how === 'merge') {
            await WRITES.merge(request, buildDocumentReference({ id, content }));
        } else {
            await request
                .put(`/4_0_0/DocumentReference/${id}`)
                .send(buildDocumentReference({ id, content }))
                .set(getHeaders());
        }
        await settle(requestId);
    };

    const liveKeys = () => Object
        .keys(getTestContainer().base64FieldCloudStorageClient.uploadedData);

    // Seeds the document, prepares a request on what it read (the stored document, with the data
    // of each attachment as `requested` gives it), lets another writer write, then writes the
    // request over that version as a merge does. Returns what the write did.
    const run = async ({ stored, requested, added = [], concurrent, how = 'put' }) => {
        counter += 1;
        const created = await WRITES.merge(request, buildDocumentReference({
            id: `identity-${counter}`, content: stored
        }));
        const id = created.body.id;
        await settle(requestId);
        const container = getTestContainer();
        const read = await getMongoDocument(id);
        const incoming = deepcopy(read);
        // as the document is hydrated before a write: the data of every attachment is on it
        incoming.content.forEach(({ attachment }, index) => {
            attachment.data = dataOf(requested[index]);
        });
        // and the attachments the request adds
        incoming.content.push(...added);
        const requestInfo = makeRequestInfo(`identity-request-${counter}`);
        await container.base64DataManager.transformAsync(incoming, BLOB_OP.INSERT, requestInfo);
        await writeConcurrently(id, concurrent, how);
        const before = liveKeys().sort();

        const manager = container.databaseUpdateFactory.createFastDatabaseUpdateManager({
            resourceType: 'DocumentReference', base_version: '4_0_0'
        });
        let error = null;
        try {
            await manager.replaceOneAsync({
                base_version: '4_0_0', requestInfo, doc: incoming, smartMerge: true
            });
        } catch (e) {
            error = e;
        }
        const body = (await request
            .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        return {
            error,
            before,
            id,
            requestInfo,
            after: liveKeys().sort(),
            content: body.content
                .map(({ attachment }) => [attachment.title, numberOf(attachment.data)])
        };
    };

    test('another writer inserts an attachment before the one of the request', async () => {
        const result = await run({
            stored: [item('a', 0), item('b', 1)],
            requested: [0, 2],
            concurrent: [item('x', 3), item('a', 0), item('b', 1)]
        });

        expect(result.error).toBeNull();
        expect(result.content).toStrictEqual([['x', 3], ['a', 0], ['b', 2]]);
    });

    test('another writer reorders the attachments', async () => {
        const result = await run({
            stored: [item('a', 0), item('b', 1)],
            requested: [0, 2],
            concurrent: [item('b', 1), item('a', 0)]
        });

        expect(result.error).toBeNull();
        expect(result.content).toStrictEqual([['b', 2], ['a', 0]]);
    });

    // The history write of the version keys each object by the hash of the pointer at a position
    // and takes its bytes from what the request stashed for that position
    test('another writer reorders the attachments: the history of each holds its own bytes',
        async () => {
            const result = await run({
                stored: [item('a', 0), item('b', 1)],
                requested: [0, 2],
                concurrent: [item('b', 1), item('a', 0)]
            });
            expect(result.error).toBeNull();
            const container = getTestContainer();
            const written = await getMongoDocument(result.id);

            await container.base64DataManager.transformHistoryAsync(
                { resource: deepcopy(written) }, result.requestInfo
            );

            const history = container.historyResourceCloudStorageClient.uploadedData;
            const bytesOf = (title) => {
                const { hash } = written.content
                    .find(({ attachment }) => attachment.title === title).attachment._blobMeta;
                const keys = Object.keys(history).filter((key) => key.endsWith(hash));
                return keys.map((key) => numberOf(history[key].toString()));
            };
            expect(bytesOf('a')).toStrictEqual([0]);
            expect(bytesOf('b')).toStrictEqual([2]);
        });

    test('another writer replaces the data of the same attachment: the request wins', async () => {
        const result = await run({
            stored: [item('a', 0), item('b', 1)],
            requested: [0, 2],
            concurrent: [item('a', 0), item('b', 3)]
        });

        expect(result.error).toBeNull();
        expect(result.content).toStrictEqual([['a', 0], ['b', 2]]);
    });

    test('two attachments alike, all with the data of the request: no conflict', async () => {
        const result = await run({
            stored: [item('same', 0), item('same', 0)],
            requested: [0, 0],
            concurrent: [item('same', 0), item('same', 0)]
        });

        expect(result.error).toBeNull();
        expect(result.content).toStrictEqual([['same', 0], ['same', 0]]);
    });

    test('two attachments alike, other data than the request: conflict, no orphan', async () => {
        const result = await run({
            stored: [item('same', 0), item('same', 0)],
            requested: [1, 0],
            concurrent: [item('same', 3), item('same', 4)]
        });

        expect(result.error).not.toBeNull();
        expect(result.error.statusCode).toBe(409);
        expect(result.error.original_error.name).toBe('Base64LeafConflict');
        expect(result.content).toStrictEqual([['same', 3], ['same', 4]]);
        // the one object this request uploaded is gone again, nothing else changed
        expect(result.after.filter((key) => !result.before.includes(key))).toStrictEqual([]);
        expect(result.before.filter((key) => !result.after.includes(key))).toHaveLength(1);
    });

    test('an edit, another writer inserts one alike (PUT): the edited one is lost', async () => {
        // this write path writes every object again for a PUT, so the object the request read
        // is gone: it can not tell which of the two it edits
        const result = await run({
            stored: [item('a', 0)],
            requested: [1],
            concurrent: [item('a', 0), item('a', 2)]
        });

        expect(result.error).not.toBeNull();
        expect(result.error.statusCode).toBe(409);
        expect(result.error.original_error.name).toBe('Base64LeafConflict');
        expect(result.content).toStrictEqual([['a', 0], ['a', 2]]);
    });

    test('an edit, another writer changes it and inserts one alike (PUT): conflict', async () => {
        // the object the request read is gone: it can not tell which of the two it edits
        const result = await run({
            stored: [item('a', 0)],
            requested: [1],
            concurrent: [item('a', 5), item('a', 2)]
        });

        expect(result.error).not.toBeNull();
        expect(result.error.statusCode).toBe(409);
        expect(result.error.original_error.name).toBe('Base64LeafConflict');
        expect(result.content).toStrictEqual([['a', 5], ['a', 2]]);
    });

    test('an edit, another writer appends one alike with other bytes ($merge)', async () => {
        // the objects the request read are still there: it knows which attachment it edits
        const result = await run({
            stored: [item('a', 0)],
            requested: [1],
            concurrent: [item('a', 2)],
            how: 'merge'
        });

        expect(result.error).toBeNull();
        expect(result.content).toStrictEqual([['a', 1], ['a', 2]]);
    });

    test('the request adds one of its own, another writer adds one: both kept', async () => {
        const result = await run({
            stored: [item('a', 0)],
            requested: [0],
            added: [item('n', 5)],
            concurrent: [item('a', 0), item('y', 3)]
        });

        expect(result.error).toBeNull();
        expect(result.content).toStrictEqual([['a', 0], ['y', 3], ['n', 5]]);
    });

    test('the request adds one alike what another writer adds: conflict, kept', async () => {
        const result = await run({
            stored: [item('b', 1)],
            requested: [1],
            added: [item('a', 0)],
            concurrent: [item('b', 1), item('a', 2)]
        });

        expect(result.error).not.toBeNull();
        expect(result.error.statusCode).toBe(409);
        expect(result.error.original_error.name).toBe('Base64LeafConflict');
        expect(result.content).toStrictEqual([['b', 1], ['a', 2]]);
    });
});
