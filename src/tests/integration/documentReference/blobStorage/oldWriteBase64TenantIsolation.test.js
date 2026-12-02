'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getGraphQLHeaders, getHeaders, getHeadersJsonPatch,
    getTestContainer, mockHttpContext
} = require('../../common');
const {
    ENV_ON, LARGE_DATA, OTHER_TENANT, TENANT, WRITES,
    attachmentOf, buildDocumentReference, createRequestAsync, getBucketValues, getLiveObjects,
    restoreEnv, saveEnv, settle, snapshotStorageAsync, tenantMeta, tenantScope,
    waitForHistoryRowsAsync
} = require('./blobStorageTestSupport');

const DOC_ID = 'tenant-isolation-doc';
// Over the 1 KB threshold and unlike LARGE_DATA, so a stored copy of it is easy to find
const OTHER_DATA = 'D'.repeat(2048);
const OWNER_SCOPE = tenantScope(TENANT);
const OTHER_SCOPE = tenantScope(OTHER_TENANT);

const documentReferenceOf = (tenant, data) => ({
    ...buildDocumentReference({ id: DOC_ID, content: [{ attachment: attachmentOf(data) }] }),
    meta: tenantMeta(tenant)
});

const findDocumentsWithIdAsync = async () => (
    await getTestContainer().mongoDatabaseManager.getClientDbAsync()
).collection('DocumentReference_4_0_0').find({ id: DOC_ID }).toArray();

const readAsOwner = (request) => request
    .get(`/4_0_0/DocumentReference/${DOC_ID}`).set(getHeaders(OWNER_SCOPE)).expect(200);

const GRAPHQL_QUERY = `query { documentReferences(id: { value: "${DOC_ID}" }) {
    entry { resource { id content { attachment { data } } } } } }`;

// `status` is what the caller of another tenant gets today (characterization, not the invariant)
const READS = [
    {
        name: 'GET by id',
        status: 404,
        send: (request, scope) => request
            .get(`/4_0_0/DocumentReference/${DOC_ID}`).set(getHeaders(scope))
    },
    {
        name: 'search by _id',
        status: 200,
        send: (request, scope) => request
            .get(`/4_0_0/DocumentReference?_id=${DOC_ID}&_bundle=1`).set(getHeaders(scope))
    },
    {
        name: 'GraphQL v2 documentReferences',
        status: 200,
        send: (request, scope) => request
            .post('/4_0_0/$graphqlv2').send({ query: GRAPHQL_QUERY }).set(getGraphQLHeaders(scope))
    }
];

// Each write carries OTHER_DATA; `outcome` is a text the response carries today
const WRITES_OF_STORED = [
    {
        name: 'PUT',
        status: 403,
        outcome: 'has no access to resource',
        send: (request, scope) => request
            .put(`/4_0_0/DocumentReference/${DOC_ID}`)
            .send(documentReferenceOf(TENANT, OTHER_DATA)).set(getHeaders(scope))
    },
    {
        name: 'PATCH',
        // the lookup is filtered by access, so a 404 hides the existence of the document
        status: 404,
        send: (request, scope) => request
            .patch(`/4_0_0/DocumentReference/${DOC_ID}`)
            .send([{ op: 'replace', path: '/content/0/attachment/data', value: OTHER_DATA }])
            .set(getHeadersJsonPatch(scope))
    },
    {
        name: '$merge',
        status: 200,
        outcome: 'forbidden',
        send: (request, scope) => request
            .post('/4_0_0/DocumentReference/$merge')
            .send(documentReferenceOf(TENANT, OTHER_DATA)).set(getHeaders(scope))
    },
    {
        name: 'DELETE',
        status: 204,
        send: (request, scope) => request
            .delete(`/4_0_0/DocumentReference/${DOC_ID}`).set(getHeaders(scope))
    }
];

describe('DocumentReference with an S3 attachment and a caller from another tenant', () => {
    let savedEnv;
    let requestId;

    beforeEach(async () => {
        savedEnv = saveEnv();
        await commonBeforeEach();
        requestId = mockHttpContext();
    });

    afterEach(async () => {
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    // Stores the owner tenant's document with one live object and its history row
    const prepareAsync = async () => {
        const request = await createRequestAsync(ENV_ON);
        await WRITES.merge(request, documentReferenceOf(TENANT, LARGE_DATA));
        await settle(requestId);
        await waitForHistoryRowsAsync(1);
        const [stored] = await findDocumentsWithIdAsync();
        expect(getLiveObjects(stored._uuid)).toHaveLength(1);
        return { request, uuid: stored._uuid };
    };

    test.each(READS)(
        '$name with a token of the owner tenant returns the data',
        async ({ send }) => {
            const { request } = await prepareAsync();

            const resp = await send(request, OWNER_SCOPE);

            expect(resp.status).toBe(200);
            expect(JSON.stringify(resp.body)).toContain(LARGE_DATA);
        }
    );

    test.each(READS)(
        '$name with a token of another tenant returns no data and changes nothing',
        async ({ send, status }) => {
            const { request } = await prepareAsync();
            const before = await snapshotStorageAsync();

            const resp = await send(request, OTHER_SCOPE);

            expect(JSON.stringify(resp.body)).not.toContain(LARGE_DATA);
            expect(await snapshotStorageAsync()).toEqual(before);
            expect(resp.status).toBe(status);
        }
    );

    test('PUT with a token of the owner tenant stores the new bytes', async () => {
        const { request } = await prepareAsync();

        await WRITES_OF_STORED[0].send(request, OWNER_SCOPE).expect(200);
        await settle(requestId);

        expect(getBucketValues()).toContain(OTHER_DATA);
    });

    test.each(WRITES_OF_STORED)(
        '$name with a token of another tenant leaves Mongo and both buckets unchanged',
        async ({ send, status, outcome }) => {
            const { request } = await prepareAsync();
            const before = await snapshotStorageAsync();

            const resp = await send(request, OTHER_SCOPE);
            await settle(requestId);

            expect(await snapshotStorageAsync()).toEqual(before);
            expect(getBucketValues()).not.toContain(OTHER_DATA);
            expect(JSON.stringify(resp.body)).not.toContain(LARGE_DATA);
            const read = await readAsOwner(request);
            expect(read.body.content[0].attachment.data).toBe(LARGE_DATA);
            expect(resp.status).toBe(status);
            if (outcome) {
                expect(JSON.stringify(resp.body)).toContain(outcome);
            }
        }
    );

    test.each([
        ['PUT', 201, (request, body) => request
            .put(`/4_0_0/DocumentReference/${DOC_ID}`).send(body).set(getHeaders(OTHER_SCOPE))],
        ['$merge', 200, (request, body) => request
            .post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders(OTHER_SCOPE))]
    ])(
        '%s of the same id by another tenant stores a separate document, objects under its uuid',
        async (_name, status, send) => {
            const { request, uuid } = await prepareAsync();
            const ownerObjects = getLiveObjects(uuid);

            const resp = await send(request, documentReferenceOf(OTHER_TENANT, OTHER_DATA));
            await settle(requestId);

            const documents = await findDocumentsWithIdAsync();
            expect(documents).toHaveLength(2);
            const otherUuid = documents.find((document) => document._uuid !== uuid)._uuid;
            expect(getLiveObjects(uuid)).toEqual(ownerObjects);
            expect(getLiveObjects(otherUuid).map(([, value]) => value)).toEqual([OTHER_DATA]);
            const prefixes = [uuid, otherUuid].map((id) => `DocumentReference_4_0_0/${id}/`);
            const { liveBucket } = await snapshotStorageAsync();
            const isOwnKey = (key) => prefixes.some((prefix) => key.startsWith(prefix));
            expect(Object.keys(liveBucket).filter((key) => !isOwnKey(key))).toEqual([]);
            expect((await readAsOwner(request)).body.content[0].attachment.data).toBe(LARGE_DATA);
            const otherRead = await request
                .get(`/4_0_0/DocumentReference/${DOC_ID}`).set(getHeaders(OTHER_SCOPE)).expect(200);
            expect(otherRead.body.content[0].attachment.data).toBe(OTHER_DATA);
            expect(resp.status).toBe(status);
        }
    );
});
