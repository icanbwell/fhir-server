'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

const { afterEach, beforeEach, describe, expect, jest, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getHeadersJsonPatch, getTestContainer,
    mockHttpContext
} = require('../../common');
const { createTestContainer } = require('../../createTestContainer');
const {
    ENV_ON, LARGE_DATA, WRITES, attachmentOf, buildDocumentReference, createRequestAsync,
    getMongoDocument, registerMockClients, restoreEnv, saveEnv, settle
} = require('./blobStorageTestSupport');

// A client that plants the whole sidecar, with a path that points at an object of another resource
const PLANTED_PATH = '../../Binary_4_0_0/other-resource/content/0/attachment';
const PLANTED_BLOB_META = {
    hash: 'planted-hash', rawSize: 1, lastUpdated: '2026-01-01T00:00:00.000Z', path: PLANTED_PATH
};
const POINTER = '/content/0/attachment';

const liveKeys = () => Object.keys(getTestContainer().base64FieldCloudStorageClient.uploadedData);

const ownKey = (stored, blobMeta) => `DocumentReference_4_0_0/${stored._uuid}/` +
    `content/0/attachment/${blobMeta.lastUpdated.getTime()}`;

// What the server stored: its own path and hash, and only objects under the folder of the document
const expectServerOwnSidecar = (stored) => {
    const blobMeta = stored.content[0].attachment._blobMeta;
    expect(blobMeta.path).toBe('content/0/attachment');
    expect(blobMeta.hash).not.toBe(PLANTED_BLOB_META.hash);
    expect(liveKeys()).toStrictEqual([ownKey(stored, blobMeta)]);
};

describe('DocumentReference client-supplied _blobMeta path, Base64DataManager flag on', () => {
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

    test.each(['post', 'put', 'merge'])(
        '%s: a planted path is not stored, the object is stored under the attachment',
        async (write) => {
            const planted = { ...attachmentOf(LARGE_DATA), _blobMeta: PLANTED_BLOB_META };
            const resource = buildDocumentReference({
                id: `path-${write}`, content: [{ attachment: planted }]
            });

            const created = await WRITES[write](request, resource);
            await settle(requestId);

            expectServerOwnSidecar(await getMongoDocument(created.body.id));
            const read = await request
                .get(`/4_0_0/DocumentReference/${created.body.id}`).set(getHeaders()).expect(200);
            expect(read.body.content[0].attachment.data).toBe(LARGE_DATA);
            expect(read.body.content[0].attachment._blobMeta).toBeUndefined();
        }
    );

    test.each([
        ['replaces the path of a stored sidecar', [
            { op: 'replace', path: `${POINTER}/_blobMeta/path`, value: PLANTED_PATH }
        ]],
        ['adds a sidecar with a path', [
            { op: 'add', path: `${POINTER}/_blobMeta`, value: PLANTED_BLOB_META }
        ]],
        ['replaces the attachment with a value holding a sidecar with a path', [{
            op: 'replace',
            path: POINTER,
            value: { contentType: 'text/plain', data: LARGE_DATA, _blobMeta: PLANTED_BLOB_META }
        }]]
    ])('PATCH that %s is rejected and the stored document is unchanged', async (_name, patch) => {
        const created = await WRITES.merge(request, buildDocumentReference({
            id: 'patch-target', content: [{ attachment: attachmentOf(LARGE_DATA) }]
        }));
        await settle(requestId);
        const id = created.body.id;
        const before = await getMongoDocument(id);
        const keysBefore = liveKeys();

        await request
            .patch(`/4_0_0/DocumentReference/${id}`)
            .send(patch)
            .set(getHeadersJsonPatch())
            .expect(400);
        await settle(requestId);

        const after = await getMongoDocument(id);
        expect(after.content[0].attachment._blobMeta)
            .toEqual(before.content[0].attachment._blobMeta);
        expect(liveKeys()).toStrictEqual(keysBefore);
    });
});

const IMPORT_ENV_KEYS = [
    'ENABLE_BULK_IMPORT', 'BULK_IMPORT_ALLOWED_S3_BUCKETS', 'ENABLE_EVENTS_KAFKA_V2'
];

const cloudEvent = (taskId, requestId) => JSON.stringify({
    specversion: '1.0',
    id: `evt-${taskId}`,
    source: 'https://www.icanbwell.com/fhir-server',
    type: 'ImportRangeRequested',
    datacontenttype: 'application/json',
    data: {
        taskId,
        filepath: 's3://allowed-bucket/DocumentReference.ndjson',
        byteRangeStart: 0,
        byteRangeEnd: 104857600,
        rangeIndex: 0,
        totalRanges: 1,
        taskTotalRanges: 1,
        requestId,
        scope: 'user/*.write access/*.*',
        user: 'test-user'
    }
});

describe('DocumentReference bulk import of a sidecar with a client-supplied path', () => {
    let savedEnv;
    let savedImportEnv;

    beforeEach(async () => {
        savedEnv = saveEnv();
        savedImportEnv = Object.fromEntries(IMPORT_ENV_KEYS.map((key) => [key, process.env[key]]));
        process.env.ENABLE_BULK_IMPORT = '1';
        process.env.BULK_IMPORT_ALLOWED_S3_BUCKETS = 'allowed-bucket';
        process.env.ENABLE_EVENTS_KAFKA_V2 = '1';
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
        restoreEnv(savedEnv);
        for (const [key, value] of Object.entries(savedImportEnv)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    });

    test('the planted path is not stored, the object is stored under the attachment', async () => {
        const request = await createRequestAsync(ENV_ON);
        const container = createTestContainer(registerMockClients);
        const db = await container.mongoDatabaseManager.getClientDbAsync();
        const taskId = 'import-planted-path';
        await request.post('/4_0_0/$import').send({
            resourceType: 'Parameters',
            id: taskId,
            parameter: [{ name: 'input', valueUri: 's3://allowed-bucket/DocumentReference.ndjson' }]
        }).set(getHeaders()).expect(202);
        container.s3NdjsonReader.setLinesToYield([{
            resourceType: 'DocumentReference',
            id: 'import-planted',
            status: 'current',
            content: [{
                attachment: {
                    contentType: 'application/pdf', data: LARGE_DATA, _blobMeta: PLANTED_BLOB_META
                }
            }]
        }]);

        const sendSpy = jest.spyOn(container.kafkaClientV2, 'sendCloudEventMessageAsync');
        await container.bulkImportHandler.handleMessageAsync({
            key: `${taskId}-0`, value: cloudEvent(taskId, 'req-import-planted'), headers: []
        });
        for (const [{ messages }] of sendSpy.mock.calls) {
            for (const msg of messages) {
                await container.bulkImportHandler.handleMessageAsync({
                    key: msg.key, value: msg.value, headers: []
                });
            }
        }
        sendSpy.mockRestore();

        const stored = await db.collection('DocumentReference_4_0_0')
            .findOne({ id: 'import-planted' });
        const blobMeta = stored.content[0].attachment._blobMeta;
        expect(blobMeta.path).toBe('content/0/attachment');
        expect(blobMeta.hash).not.toBe(PLANTED_BLOB_META.hash);
        expect(Object.keys(container.base64FieldCloudStorageClient.uploadedData))
            .toStrictEqual([ownKey(stored, blobMeta)]);
    });
});
