'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// An element that leaves the array, or one that is inserted among the stored ones, moves the
// attachments after it to other positions. Each attachment has to keep its own bytes.

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const { commonAfterEach, commonBeforeEach, getHeaders, mockHttpContext } = require('../../common');
const {
    ENV_FLAG_OFF, ENV_ON, WRITES, buildDocumentReference, createRequestAsync, getMongoDocument,
    restoreEnv, saveEnv, settle
} = require('./blobStorageTestSupport');
const { getTestContainer } = require('../../common');

const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
const element = (id, n) => ({
    id, attachment: { contentType: 'text/plain', title: id, data: dataOf(n) }
});

describe('DocumentReference $merge that shifts the attachments of an array', () => {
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
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    const seed = async (...elements) => {
        const created = await WRITES.merge(request, buildDocumentReference({
            id: 'shift', content: elements
        }));
        await settle(requestId);
        return created.body.id;
    };

    const read = async (id) => (await request
        .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body.content
        .map((entry) => [entry.id, entry.attachment.data === undefined
            ? undefined
            : entry.attachment.data.charCodeAt(0) - 65]);

    test.each([
        ['the first of three', 'a-delete', [['b', 1], ['c', 2]]],
        ['the middle of three', 'b-delete', [['a', 0], ['c', 2]]],
        ['the last of three', 'c-delete', [['a', 0], ['b', 1]]]
    ])('removing %s: each attachment left keeps its own bytes', async (_name, marker, expected) => {
        const id = await seed(element('a', 0), element('b', 1), element('c', 2));

        await WRITES.merge(request, buildDocumentReference({
            id, content: [{ id: marker, attachment: { contentType: 'text/plain' } }]
        }));
        await settle(requestId);

        expect(await read(id)).toStrictEqual(expected);
        const stored = await getMongoDocument(id);
        expect(stored.content.map((entry) => entry.id))
            .toStrictEqual(expected.map(([name]) => name));
    });

    test('removing one and changing another in the same merge', async () => {
        const id = await seed(element('a', 0), element('b', 1), element('c', 2));

        await WRITES.merge(request, buildDocumentReference({
            id,
            content: [
                { id: 'a-delete', attachment: { contentType: 'text/plain' } }, element('c', 5)
            ]
        }));
        await settle(requestId);

        expect(await read(id)).toStrictEqual([['b', 1], ['c', 5]]);
    });
    test('after the first of three is removed: objects stay, history reads right', async () => {
        const id = await seed(element('a', 0), element('b', 1), element('c', 2));
        const before = await getMongoDocument(id);
        const objects = getTestContainer().base64FieldCloudStorageClient.uploadedData;
        const keyOf = (blobMeta) => `DocumentReference_4_0_0/${before._uuid}/${blobMeta.path}/` +
            `${blobMeta.lastUpdated.getTime()}`;
        const survivors = [before.content[1], before.content[2]]
            .map((entry) => entry.attachment._blobMeta);

        const response = await WRITES.merge(request, buildDocumentReference({
            id, content: [{ id: 'a-delete', attachment: { contentType: 'text/plain' } }]
        }));
        await settle(requestId);

        // the answer of the merge: it updated the resource
        expect(response.body.updated).toBe(true);
        const after = await getMongoDocument(id);
        expect(after.meta.versionId).toBe('2');
        // each survivor points at the object it pointed at, and that object is still there
        expect(after.content.map((entry) => entry.attachment._blobMeta)).toStrictEqual(survivors);
        for (const blobMeta of survivors) {
            expect(objects[keyOf(blobMeta)]).toBeDefined();
        }
        const version = async (versionId) => (await request
            .get(`/4_0_0/DocumentReference/${id}/_history/${versionId}`)
            .set(getHeaders()).expect(200)).body.content
            .map((entry) => entry.attachment.data.charCodeAt(0) - 65);
        expect(await version('1')).toStrictEqual([0, 1, 2]);
        expect(await version('2')).toStrictEqual([1, 2]);
    });

    test('alike elements with other bytes, a merge that removes one: conflict entry', async () => {
        const alike = (n) => ({
            attachment: { contentType: 'text/plain', title: 'same', data: dataOf(n) }
        });
        const id = await seed(element('x', 9), alike(0), alike(1));

        const response = await WRITES.merge(request, buildDocumentReference({
            id, content: [{ id: 'x-delete', attachment: { contentType: 'text/plain' } }]
        }));
        await settle(requestId);

        // this conflict is found while the document is built, so a $merge reports it as the entry
        // of that resource, in an answer that is 200 as for any other resource that failed
        expect(response.status).toBe(200);
        expect(response.body.created).toBe(false);
        expect(response.body.updated).toBe(false);
        expect(response.body.issue.code).toBe('conflict');
        expect(response.body.operationOutcome.issue[0].code).toBe('conflict');
        expect((await getMongoDocument(id)).meta.versionId).toBe('1');
    });

    test.each(['extension', 'modifierExtension'])(
        'a sequence on an element of %s is refused: it cannot shift the attachments',
        async (arrayName) => {
            const valueOf = (n) => ({
                url: 'http://example.com/synthetic',
                valueAttachment: { contentType: 'text/plain', data: dataOf(n) }
            });
            const created = await WRITES.merge(request, {
                ...buildDocumentReference({ id: `sequence-${arrayName}` }),
                [arrayName]: [valueOf(0)]
            });
            await settle(requestId);

            const response = await request
                .post('/4_0_0/DocumentReference/$merge')
                .send({
                    ...buildDocumentReference({ id: created.body.id }),
                    [arrayName]: [{ ...valueOf(1), sequence: 1 }]
                })
                .set(getHeaders());
            await settle(requestId);

            expect(response.body.operationOutcome.issue[0].code).toBe('invalid');
            expect((await getMongoDocument(created.body.id))[arrayName]).toHaveLength(1);
        }
    );
    test('alike elements, a PUT with the flag off: pairs by order, no conflict', async () => {
        const alike = (n) => ({
            attachment: { contentType: 'text/plain', title: 'same', data: dataOf(n) }
        });
        const id = await seed(alike(0), alike(1));
        const before = await getMongoDocument(id);
        const flagOff = await createRequestAsync(ENV_FLAG_OFF, { carryOverS3: true });

        const response = await flagOff
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({
                id,
                content: [
                    { attachment: { contentType: 'text/plain', title: 'same' } },
                    { attachment: { contentType: 'text/plain', title: 'same' } }
                ]
            }))
            .set(getHeaders());
        await settle(requestId);

        expect(response.status).toBeLessThan(300);
        const after = await getMongoDocument(id);
        expect(after.content.map((entry) => entry.attachment._blobMeta))
            .toStrictEqual(before.content.map((entry) => entry.attachment._blobMeta));
    });
});
