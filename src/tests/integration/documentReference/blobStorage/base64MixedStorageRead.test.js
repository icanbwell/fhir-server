'use strict';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getGraphQLHeaders, getHeaders, mockHttpContext
} = require('../../common');
const {
    ENV_FLAG_OFF, ENV_ON, WRITES,
    attachmentOf, buildDocumentReference, expectNoStorageFields, findGridFsFile, getGridFsFiles,
    getLiveKeys, getLiveObjects, getMongoDocument, restoreEnv, saveEnv, settle, spyOnLiveDownloads
} = require('./blobStorageTestSupport');
const {
    createExportRequestAsync, enableBulkExport, exportDocumentReferencesAsync
} = require('./exportTestSupport');

const DOC_ID = 'mixed-storage-read-doc';
// Data used by no other file. S3_DATA is over the 1 KB threshold, INLINE_DATA is under it, and
// GRIDFS_DATA goes to GridFS because it is written with the flag off
const S3_DATA = 'L'.repeat(2048);
const GRIDFS_DATA = 'M'.repeat(2048);
const INLINE_DATA = 'N'.repeat(100);

const contentOf = (...datas) => datas.map((data) => ({ attachment: attachmentOf(data) }));
const dataOf = (content) => content.map((item) => item.attachment.data);

const graphqlQuery = (field, idArgument) => `query {
    ${field}(${idArgument}: { value: "${DOC_ID}" }) {
        entry { resource { content { attachment { data } } } } } }`;
const graphqlRead = (path, field, idArgument) => async (request) => {
    const resp = await request
        .post(path)
        .send({ operationName: null, variables: {}, query: graphqlQuery(field, idArgument) })
        .set(getGraphQLHeaders())
        .expect(200);
    expect(resp.body.errors).toBeUndefined();
    return { body: resp.body, content: resp.body.data[`${field}`].entry[0].resource.content };
};
const restRead = (query) => async (request) => {
    const resp = await request
        .get(`/4_0_0/DocumentReference${query}`).set(getHeaders()).expect(200);
    const resource = resp.body.resourceType === 'Bundle' ? resp.body.entry[0].resource : resp.body;
    return { body: resp.body, content: resource.content };
};

// Each read returns the response body and the content of the document in it
const READS = [
    { name: 'GET by id', read: restRead(`/${DOC_ID}`) },
    { name: 'search by _id', read: restRead(`?_id=${DOC_ID}&_bundle=1`) },
    {
        name: 'search with _elements=content',
        read: restRead(`?_id=${DOC_ID}&_elements=content&_bundle=1`)
    },
    { name: 'GraphQL v1', read: graphqlRead('/$graphql', 'documentReference', '_id') },
    { name: 'GraphQL v2', read: graphqlRead('/4_0_0/$graphqlv2', 'documentReferences', 'id') },
    {
        name: '$export',
        read: async (request) => {
            const exported = await exportDocumentReferencesAsync(request, '');
            return { body: exported, content: exported[0].content };
        }
    }
];

// The storage of each attachment as the stored document shows it
const storageOf = (attachment) => ({
    data: attachment.data,
    hasBlobMeta: attachment._blobMeta !== undefined,
    hasFileId: attachment._file_id !== undefined
});
const IN_S3 = { data: undefined, hasBlobMeta: true, hasFileId: false };
const IN_GRIDFS = { data: undefined, hasBlobMeta: false, hasFileId: true };
const inline = (data) => ({ data, hasBlobMeta: false, hasFileId: false });

// Each order writes the document with two $merge calls, one with the flag on and one with it off;
// the second call appends its attachments to the stored ones
const ORDERS = [
    {
        // Observed behaviour: a write with the flag off moves every attachment that has data in
        // the document to GridFS, so the small one written with the flag on ends up there too
        name: 'flag on (large and small), then flag off (large)',
        steps: [
            { env: ENV_ON, datas: [S3_DATA, INLINE_DATA] },
            { env: ENV_FLAG_OFF, datas: [GRIDFS_DATA] }
        ],
        storage: [IN_S3, IN_GRIDFS, IN_GRIDFS],
        datas: [S3_DATA, INLINE_DATA, GRIDFS_DATA]
    },
    {
        name: 'flag off (large), then flag on (large and small)',
        steps: [
            { env: ENV_FLAG_OFF, datas: [GRIDFS_DATA] },
            { env: ENV_ON, datas: [S3_DATA, INLINE_DATA] }
        ],
        storage: [IN_GRIDFS, IN_S3, inline(INLINE_DATA)],
        datas: [GRIDFS_DATA, S3_DATA, INLINE_DATA]
    }
];

describe.each(ORDERS)('A DocumentReference written $name', ({ steps, storage, datas }) => {
    let savedEnv;
    let restoreBulkExport;
    let requestId;

    beforeEach(async () => {
        savedEnv = saveEnv();
        restoreBulkExport = enableBulkExport();
        await commonBeforeEach();
        requestId = mockHttpContext();
    });

    afterEach(async () => {
        await commonAfterEach();
        restoreBulkExport();
        restoreEnv(savedEnv);
    });

    // Every step after the first carries the live bucket over. Only the live bucket is carried:
    // reads of the current version take bytes from it, the history bucket serves only history and
    // vread. Returns a request with the flag on.
    const writeMixedDocumentAsync = async () => {
        for (const [index, { env, datas: stepDatas }] of steps.entries()) {
            const request = await createExportRequestAsync(env, { carryOverS3: index > 0 });
            await WRITES.merge(request, buildDocumentReference({
                id: DOC_ID, content: contentOf(...stepDatas)
            }));
            await settle(requestId);
        }
        return createExportRequestAsync(ENV_ON, { carryOverS3: true });
    };

    test('the stored document keeps each attachment in its storage', async () => {
        await writeMixedDocumentAsync();

        const stored = await getMongoDocument(DOC_ID);
        expect(stored.content.map((item) => storageOf(item.attachment))).toEqual(storage);
        expect(getLiveObjects(stored._uuid).map(([, value]) => value)).toEqual([S3_DATA]);
        const fileIds = stored.content
            .map((item) => item.attachment._file_id)
            .filter((fileId) => fileId !== undefined);
        const files = await Promise.all(fileIds.map((fileId) => findGridFsFile(fileId)));
        expect(files.map((file) => file?.metadata.active)).toEqual(fileIds.map(() => true));
        expect(await getGridFsFiles()).toHaveLength(fileIds.length);
    });

    test.each(READS)('$name with the flag on returns the three attachments', async ({ read }) => {
        const request = await writeMixedDocumentAsync();
        const { _uuid: uuid } = await getMongoDocument(DOC_ID);
        const liveObjects = getLiveObjects(uuid);
        expect(liveObjects.map(([, value]) => value)).toEqual([S3_DATA]);
        const downloadSpy = spyOnLiveDownloads();
        try {
            const { body, content } = await read(request);

            expect(dataOf(content)).toEqual(datas);
            expectNoStorageFields(body);
            const readKeys = [...new Set(downloadSpy.mock.calls.map(([key]) => key))];
            expect(readKeys).toEqual([liveObjects[0][0]]);
        } finally {
            downloadSpy.mockRestore();
        }
    });
});
