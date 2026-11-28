'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const deepcopy = require('deepcopy');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const { FhirRequestInfo } = require('../../../../utils/fhirRequestInfo');
const { BLOB_OP } = require('../../../../constants');
const {
    ENV_ON, WRITES, attachmentOf, buildDocumentReference, createRequestAsync, getMongoDocument,
    restoreEnv, saveEnv, settle
} = require('./blobStorageTestSupport');

const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);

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
    method: 'PUT',
    contentTypeFromHeader: null,
    alternateUserId: ''
});

describe('DocumentReference writes that touch one attachment of two', () => {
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

    test('a PUT without the data of the first of two attachments keeps the second', async () => {
        const created = await WRITES.post(request, buildDocumentReference({
            id: 'put-one-of-two',
            content: [
                { attachment: attachmentOf(dataOf(0)) }, { attachment: attachmentOf(dataOf(1)) }
            ]
        }));
        await settle(requestId);
        const id = created.body.id;

        await request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({
                id,
                content: [
                    { attachment: { contentType: 'text/plain' } },
                    { attachment: attachmentOf(dataOf(1)) }
                ]
            }))
            .set(getHeaders())
            .expect(200);
        await settle(requestId);

        const stored = await getMongoDocument(id);
        expect(stored.content[0].attachment._blobMeta).toBeUndefined();
        expect(stored.content[0].attachment.data).toBeUndefined();
        expect(stored.content[1].attachment._blobMeta.path).toBe('content/1/attachment');
        const read = await request
            .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200);
        expect(read.body.content[0].attachment.data).toBeUndefined();
        expect(read.body.content[1].attachment.data).toBe(dataOf(1));
    });

    // The pointer of a legacy document has no timestamp. A version conflict then has to find the
    // bytes of this request to put them over what the other writer stored.
    test('a retry for a pointer with no lastUpdated re-asserts the data, no failure', async () => {
        const created = await WRITES.post(request, buildDocumentReference({
            id: 'retry-no-stamp', content: [{ attachment: attachmentOf(dataOf(0)) }]
        }));
        await settle(requestId);
        const container = getTestContainer();
        const id = created.body.id;
        const db = await container.mongoDatabaseManager.getClientDbAsync();
        await db.collection('DocumentReference_4_0_0').updateOne(
            { id }, { $unset: { 'content.0.attachment._blobMeta.lastUpdated': '' } }
        );
        const readMine = await getMongoDocument(id);
        const incoming = deepcopy(readMine);
        incoming.content[0].attachment.data = dataOf(0);
        const requestInfo = makeRequestInfo('retry-no-stamp-request');
        await container.base64DataManager.transformAsync(incoming, BLOB_OP.INSERT, requestInfo);
        // another writer replaces the data after this request has read the document
        await request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({
                id, content: [{ attachment: attachmentOf(dataOf(5)) }]
            }))
            .set(getHeaders())
            .expect(200);
        await settle(requestId);

        const manager = container.databaseUpdateFactory.createFastDatabaseUpdateManager({
            resourceType: 'DocumentReference', base_version: '4_0_0'
        });
        await manager.replaceOneAsync({ base_version: '4_0_0', requestInfo, doc: incoming });

        const stored = await getMongoDocument(id);
        const key = `DocumentReference_4_0_0/${stored._uuid}/` +
            `${stored.content[0].attachment._blobMeta.path}/` +
            `${stored.content[0].attachment._blobMeta.lastUpdated.getTime()}`;
        expect(container.base64FieldCloudStorageClient.uploadedData[key]).toBe(dataOf(0));
    });
});
