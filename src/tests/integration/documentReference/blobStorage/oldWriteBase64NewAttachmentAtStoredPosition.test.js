'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// A write puts a new attachment, with data of its own, at the position a stored externalized
// attachment had, while that stored attachment is found again elsewhere in the array (a PUT that
// reorders with the flag off, a $merge that takes an element out). The new attachment keeps its
// data, and the stored one keeps its pointer.

const { afterEach, beforeEach, describe, expect, jest, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const {
    ENV_FLAG_OFF, ENV_ON, SMALL_DATA, WRITES, buildDocumentReference, createRequestAsync,
    findGridFsFile, getMongoDocument, restoreEnv, saveEnv, settle
} = require('./blobStorageTestSupport');

// one payload per number, above the 1 KB threshold
const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
const element = (id, title, data) => ({
    ...(id ? { id } : {}),
    attachment: { contentType: 'text/plain', title, ...(data === undefined ? {} : { data }) }
});

describe('a new attachment at the position of a stored externalized one', () => {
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

    // pass-through spies: the write found the stored attachment again elsewhere (an identity
    // for the array) and took the data out of the merged result at the stored positions
    const watchMerge = () => {
        const manager = getTestContainer().base64DataManager;
        return {
            identities: jest.spyOn(manager, 'captureArrayIdentitiesAsync'),
            exclusions: jest.spyOn(manager, 'excludeExternalizedLeaves')
        };
    };
    const storedToFinalOf = async (spy) => {
        const results = await Promise.all(spy.mock.results.map((result) => result.value));
        const withIdentity = results.filter((identities) => identities && identities.size > 0);
        return withIdentity.map((identities) => [...identities.values()][0].storedToFinal);
    };
    const read = async (request, id) => (await request
        .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;

    test('flag off, PUT [new N with data, stored A without data]: N keeps its data', async () => {
        const on = await createRequestAsync(ENV_ON);
        const created = await WRITES.post(on, buildDocumentReference({
            content: [element(undefined, 'a', dataOf(0))]
        }));
        await settle(requestId);
        const id = created.body.id;
        const pointer = (await getMongoDocument(id)).content[0].attachment._blobMeta;
        expect(pointer).toBeDefined();
        const request = await createRequestAsync(ENV_FLAG_OFF, { carryOverS3: true });
        const spies = watchMerge();

        const response = await request.put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({
                id, content: [element(undefined, 'n', dataOf(1)), element(undefined, 'a')]
            }))
            .set(getHeaders());
        await settle(requestId);

        expect(response.status).toBeLessThan(300);
        expect(await storedToFinalOf(spies.identities)).toContainEqual([1]);
        expect(spies.exclusions).toHaveBeenCalled();
        const stored = await getMongoDocument(id);
        expect(stored.content.map((item) => item.attachment.title)).toStrictEqual(['n', 'a']);
        expect(stored.content[1].attachment._blobMeta).toEqual(pointer);
        // with the flag off a large attachment goes to GridFS, as before the flag existed
        const n = stored.content[0].attachment;
        expect(n._blobMeta).toBeUndefined();
        expect(n.data).toBeUndefined();
        expect(n._file_id).toBeDefined();
        expect(await findGridFsFile(n._file_id)).not.toBeNull();
        expect((await read(request, id)).content[0].attachment.data).toBe(dataOf(1));
    });

    test.each([
        ['above the threshold', dataOf(2)],
        ['below the threshold (inline)', SMALL_DATA]
    ])('flag on, $merge removes a and adds n (%s) over [a, b]: n and b keep their bytes',
        async (_name, newData) => {
            const request = await createRequestAsync(ENV_ON);
            const created = await WRITES.merge(request, buildDocumentReference({
                id: 'new-at-stored',
                content: [element('a', 'a', dataOf(0)), element('b', 'b', dataOf(1))]
            }));
            await settle(requestId);
            const id = created.body.id;
            const spies = watchMerge();

            const response = await WRITES.merge(request, buildDocumentReference({
                id,
                content: [
                    { id: 'a-delete', attachment: { contentType: 'text/plain' } },
                    element('n', 'n', newData)
                ]
            }));
            await settle(requestId);

            expect(response.body.updated).toBe(true);
            expect(await storedToFinalOf(spies.identities)).toContainEqual([null, 0]);
            expect(spies.exclusions).toHaveBeenCalled();
            const stored = await getMongoDocument(id);
            expect(stored.content.map((item) => item.id)).toStrictEqual(['b', 'n']);
            const body = await read(request, id);
            expect(body.content.map((item) => [item.id, item.attachment.data]))
                .toStrictEqual([['b', dataOf(1)], ['n', newData]]);
        });
});
