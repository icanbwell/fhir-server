'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getHeadersJsonPatch, getTestContainer,
    mockHttpContext
} = require('../../common');
const {
    ENV_ON, WRITES, attachmentOf, buildDocumentReference, createRequestAsync,
    expectNoStorageFields, getGridFsFiles, getLiveObjects, getMongoDocument, restoreEnv, saveEnv,
    settle, waitForHistoryRowsAsync
} = require('./blobStorageTestSupport');

// A distinct payload per number: 2048 characters of one letter, above the 1 KB threshold
const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
const URL = 'http://example.com/synthetic';
const ELEMENT_ID = 'element-1';

// Each configured place of an attachment. The element has an id, so a $merge changes it in place
// (an element without one, or one with another id, is appended)
const PLACES = [
    { name: 'content attachment', array: 'content', leaf: 'attachment' },
    { name: 'extension valueAttachment', array: 'extension', leaf: 'valueAttachment' },
    {
        name: 'modifierExtension valueAttachment', array: 'modifierExtension',
        leaf: 'valueAttachment'
    }
];
const leafPathOf = (place) => `${place.array}/0/${place.leaf}`;
const buildWith = (place, id, data) => {
    const resource = buildDocumentReference({ id });
    resource[place.array] = [{
        id: ELEMENT_ID,
        ...(place.array === 'content' ? {} : { url: URL }),
        [place.leaf]: attachmentOf(data)
    }];
    return resource;
};
const leafOf = (place, resource) => resource[place.array][0][place.leaf];

const keyOf = (uuid, blobMeta) => `DocumentReference_4_0_0/${uuid}/${blobMeta.path}/` +
    `${blobMeta.lastUpdated.getTime()}`;

// Each write changes the data of the stored attachment
const CHANGES = {
    put: (request, place, id, data) => request
        .put(`/4_0_0/DocumentReference/${id}`)
        .send(buildWith(place, id, data))
        .set(getHeaders())
        .expect(200),
    patch: (request, place, id, data) => request
        .patch(`/4_0_0/DocumentReference/${id}`)
        .send([{ op: 'replace', path: `/${leafPathOf(place)}/data`, value: data }])
        .set(getHeadersJsonPatch())
        .expect(200),
    merge: (request, place, id, data) => WRITES.merge(request, buildWith(place, id, data))
};

describe('DocumentReference attachment data changed by a write, then read back', () => {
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

    const readAsync = async (path) => (await request
        .get(`/4_0_0/DocumentReference/${path}`).set(getHeaders()).expect(200)).body;

    test.each(PLACES.flatMap((place) => Object.keys(CHANGES).map((write) => [
        place.name, write, place
    ])))(
        '%s changed via %s: the new data is in its own object, vread returns each version',
        async (_name, write, place) => {
            const id = `change-${write}`;
            await WRITES.merge(request, buildWith(place, id, dataOf(0)));
            await settle(requestId);

            await CHANGES[write](request, place, id, dataOf(1));
            await settle(requestId);

            const stored = await getMongoDocument(id);
            expect(stored.meta.versionId).toBe('2');
            const leaf = leafOf(place, stored);
            expect(leaf.data).toBeUndefined();
            expect(leaf._file_id).toBeUndefined();
            expect(leaf._blobMeta.path).toBe(leafPathOf(place));
            const uploaded = getTestContainer().base64FieldCloudStorageClient.uploadedData;
            expect(uploaded[keyOf(stored._uuid, leaf._blobMeta)]).toBe(dataOf(1));
            expect(await getGridFsFiles()).toHaveLength(0);

            const current = await readAsync(id);
            expect(leafOf(place, current).data).toBe(dataOf(1));
            expectNoStorageFields(current);
            await waitForHistoryRowsAsync(2);
            const first = await readAsync(`${id}/_history/1`);
            const second = await readAsync(`${id}/_history/2`);
            expect([leafOf(place, first).data, leafOf(place, second).data])
                .toStrictEqual([dataOf(0), dataOf(1)]);
            expectNoStorageFields([first, second]);
        }
    );

    // Only the configured paths are externalized: an attachment in a nested extension is not one
    const NESTED_ID = 'nested-extension';
    const buildNested = (data) => {
        const resource = buildDocumentReference({ id: NESTED_ID });
        resource.extension = [{
            url: URL, extension: [{ url: URL, valueAttachment: attachmentOf(data) }]
        }];
        return resource;
    };
    const nestedOf = (resource) => resource.extension[0].extension[0].valueAttachment;

    test.each(['post', 'put', 'merge'])(
        'extension[].extension[].valueAttachment above the threshold via %s stays in the document',
        async (write) => {
            const created = await WRITES[write](request, buildNested(dataOf(2)));
            await settle(requestId);

            const stored = await getMongoDocument(created.body.id);
            const nested = nestedOf(stored);
            expect(nested.data).toBe(dataOf(2));
            expect(nested._blobMeta).toBeUndefined();
            expect(nested._file_id).toBeUndefined();
            expect(getLiveObjects(stored._uuid)).toHaveLength(0);
            expect(await getGridFsFiles()).toHaveLength(0);
            const read = await readAsync(created.body.id);
            expect(nestedOf(read).data).toBe(dataOf(2));
            expectNoStorageFields(read);
        }
    );
});
