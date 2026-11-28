'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const {
    ENV_ON, WRITES, attachmentOf, buildDocumentReference, createRequestAsync, getLiveObjects,
    getMongoDocument, restoreEnv, saveEnv, settle
} = require('./blobStorageTestSupport');

// A distinct payload per number: 2048 characters of one letter, above the 1 KB threshold
const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
const contentOf = (...numbers) => numbers.map((n) => ({ attachment: attachmentOf(dataOf(n)) }));

const liveObjects = () => getTestContainer().base64FieldCloudStorageClient.uploadedData;
const keyOf = (uuid, blobMeta) => `DocumentReference_4_0_0/${uuid}/${blobMeta.path}/` +
    `${blobMeta.lastUpdated.getTime()}`;

describe('DocumentReference live objects are kept per attachment', () => {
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

    const readBody = async (id) => (await request
        .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;

    const putContent = async (id, content) => {
        const response = await request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ id, content }))
            .set(getHeaders());
        expect([200, 201]).toContain(response.status);
        await settle(requestId);
    };

    // every pointer of the stored document leads to an object that is there
    const expectNoDanglingPointer = async (id) => {
        const stored = await getMongoDocument(id);
        for (const { attachment } of stored.content) {
            expect(attachment._blobMeta).toBeDefined();
            expect(Object.keys(liveObjects())).toContain(keyOf(stored._uuid, attachment._blobMeta));
        }
    };

    const expectDataAt = async (id, numbers) => {
        const body = await readBody(id);
        expect(body.content.map((item) => item.attachment.data))
            .toStrictEqual(numbers.map(dataOf));
    };

    test.each(['post', 'put', 'merge'])(
        '%s: six attachments above the threshold in one write, each in its own object',
        async (write) => {
            const created = await WRITES[write](request, buildDocumentReference({
                id: `six-${write}`, content: contentOf(0, 1, 2, 3, 4, 5)
            }));
            await settle(requestId);

            const id = created.body.id;
            const stored = await getMongoDocument(id);
            expect(getLiveObjects(stored._uuid)).toHaveLength(6);
            for (const [index, { attachment }] of stored.content.entries()) {
                expect(attachment._blobMeta.path).toBe(`content/${index}/attachment`);
                // the timestamp of the sidecar is the one the object was stored under
                const key = keyOf(stored._uuid, attachment._blobMeta);
                expect(liveObjects()[key]).toBe(dataOf(index));
            }
            await expectDataAt(id, [0, 1, 2, 3, 4, 5]);
        }
    );

    test('content, extension and modifierExtension attachments have their own path', async () => {
        const resource = buildDocumentReference({ id: 'three-paths', content: contentOf(0) });
        resource.extension = [
            { url: 'http://example.com/synthetic', valueAttachment: attachmentOf(dataOf(1)) }
        ];
        resource.modifierExtension = [
            { url: 'http://example.com/synthetic', valueAttachment: attachmentOf(dataOf(2)) }
        ];

        const created = await WRITES.post(request, resource);
        await settle(requestId);

        const stored = await getMongoDocument(created.body.id);
        expect(stored.content[0].attachment._blobMeta.path).toBe('content/0/attachment');
        expect(stored.extension[0].valueAttachment._blobMeta.path)
            .toBe('extension/0/valueAttachment');
        expect(stored.modifierExtension[0].valueAttachment._blobMeta.path)
            .toBe('modifierExtension/0/valueAttachment');
        expect(getLiveObjects(stored._uuid)).toHaveLength(3);
        const body = await readBody(created.body.id);
        expect(body.content[0].attachment.data).toBe(dataOf(0));
        expect(body.extension[0].valueAttachment.data).toBe(dataOf(1));
        expect(body.modifierExtension[0].valueAttachment.data).toBe(dataOf(2));
    });

    test.each([
        ['reordered', [2, 0, 1]],
        ['with one removed', [0, 2]],
        ['with one added', [0, 1, 2, 3]],
        ['with the first one replaced', [3, 1, 2]]
    ])('content[] %s: every attachment is read back', async (_name, numbers) => {
        const created = await WRITES.post(request, buildDocumentReference({
            id: 'rewritten', content: contentOf(0, 1, 2)
        }));
        await settle(requestId);
        const id = created.body.id;

        await putContent(id, contentOf(...numbers));

        await expectDataAt(id, numbers);
        await expectNoDanglingPointer(id);
    });

    test.each(['put', 'merge'])(
        '%s: content[] reordered with one element edited, then both are read back',
        async (write) => {
            const created = await WRITES.post(request, buildDocumentReference({
                id: 'reorder-edit', content: contentOf(0, 1)
            }));
            await settle(requestId);
            const id = created.body.id;

            if (write === 'put') {
                await putContent(id, contentOf(1, 7));
            } else {
                await WRITES.merge(request, buildDocumentReference({
                    id, content: contentOf(1, 7)
                }));
                await settle(requestId);
            }

            await expectNoDanglingPointer(id);
            const data = (await readBody(id)).content.map((item) => item.attachment.data);
            expect(data).toContain(dataOf(1));
            expect(data).toContain(dataOf(7));
            expect(data.every((item) => typeof item === 'string')).toBe(true);
        }
    );

    test('a later replacement of the first element keeps the object of the moved one', async () => {
        const created = await WRITES.post(request, buildDocumentReference({
            id: 'reorder-then-replace', content: contentOf(0, 1)
        }));
        await settle(requestId);
        const id = created.body.id;
        await putContent(id, contentOf(1, 0));

        await putContent(id, contentOf(5, 0));

        await expectDataAt(id, [5, 0]);
        await expectNoDanglingPointer(id);
    });
});
