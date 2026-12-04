'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getHeadersJsonPatch, getTestContainer,
    mockHttpContext
} = require('../../common');
const {
    ENV_ON, WRITES, attachmentOf, buildDocumentReference, createRequestAsync,
    expectNoStorageFields, getMongoDocument, restoreEnv, saveEnv, settle, waitForHistoryRowsAsync
} = require('./blobStorageTestSupport');

const ID = 'move-target';
// Distinct bytes for each attachment, above the 1 KB threshold
const DATA_A = 'R'.repeat(2048);
const DATA_B = 'S'.repeat(2048);

const keyOf = (uuid, blobMeta) => `DocumentReference_4_0_0/${uuid}/${blobMeta.path}/` +
    `${blobMeta.lastUpdated.getTime()}`;
const dataIn = (resource) => resource.content.map((item) => item.attachment.data);

describe('DocumentReference PATCH move of an externalized attachment', () => {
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

    const liveObjects = () => getTestContainer().base64FieldCloudStorageClient.uploadedData;
    const readAsync = async (path) => (await request
        .get(`/4_0_0/DocumentReference/${path}`).set(getHeaders()).expect(200)).body;

    // [A, B], then a PATCH that moves the first attachment after the second; returns version 1
    // as stored
    const writeAndMoveAsync = async () => {
        await WRITES.merge(request, buildDocumentReference({
            id: ID,
            content: [{ attachment: attachmentOf(DATA_A) }, { attachment: attachmentOf(DATA_B) }]
        }));
        await settle(requestId);
        const v1 = await getMongoDocument(ID);
        await request
            .patch(`/4_0_0/DocumentReference/${ID}`)
            .send([{ op: 'move', from: '/content/0', path: '/content/1' }])
            .set(getHeadersJsonPatch())
            .expect(200);
        await settle(requestId);
        return v1;
    };

    test('move /content/0 to /content/1: each pointer follows its position, versions read back',
        async () => {
            await writeAndMoveAsync();

            const stored = await getMongoDocument(ID);
            expect(stored.meta.versionId).toBe('2');
            const pointers = stored.content.map((item) => item.attachment._blobMeta);
            expect(pointers.map((pointer) => pointer.path))
                .toStrictEqual(['content/0/attachment', 'content/1/attachment']);
            expect(pointers.map((pointer) => liveObjects()[keyOf(stored._uuid, pointer)]))
                .toStrictEqual([DATA_B, DATA_A]);
            expect(stored.content.map((item) => item.attachment.data)).toStrictEqual([
                undefined, undefined
            ]);
            expect(stored.content.map((item) => item.attachment._file_id)).toStrictEqual([
                undefined, undefined
            ]);

            const current = await readAsync(ID);
            expect(dataIn(current)).toStrictEqual([DATA_B, DATA_A]);
            await waitForHistoryRowsAsync(2);
            const first = await readAsync(`${ID}/_history/1`);
            const second = await readAsync(`${ID}/_history/2`);
            expect(dataIn(first)).toStrictEqual([DATA_A, DATA_B]);
            expect(dataIn(second)).toStrictEqual([DATA_B, DATA_A]);
            expectNoStorageFields([current, first, second]);
        });

    // Observed behaviour, not a requirement: a PATCH uploads a fresh object for each attachment,
    // and the objects of version 1 stay in the live bucket with their bytes, as after a PATCH copy
    test('after the move the live bucket keeps the objects of version 1 next to the new ones',
        async () => {
            const v1 = await writeAndMoveAsync();

            const keysOfV1 = v1.content.map((item) => keyOf(v1._uuid, item.attachment._blobMeta));
            const stored = await getMongoDocument(ID);
            const keysOfV2 = stored.content
                .map((item) => keyOf(stored._uuid, item.attachment._blobMeta));
            expect(keysOfV1.map((key) => liveObjects()[key])).toStrictEqual([DATA_A, DATA_B]);
            expect(Object.keys(liveObjects()).sort())
                .toStrictEqual([...keysOfV1, ...keysOfV2].sort());
        });
});
