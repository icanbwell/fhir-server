'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getHeadersJsonPatch, mockHttpContext
} = require('../../common');
const {
    ENV_ON, LARGE_DATA, OTHER_TENANT, TENANT, WRITES,
    attachmentOf, buildDocumentReference, createRequestAsync, getBucketValues, getMongoDocument,
    restoreEnv, saveEnv, settle, snapshotStorageAsync, tenantMeta, tenantScope,
    waitForHistoryRowsAsync
} = require('./blobStorageTestSupport');

const DOC_ID = 'forbidden-write-doc';
const ACCESS_SYSTEM = 'https://www.icanbwell.com/access';
// Over the 1 KB threshold and unlike LARGE_DATA, so a stored copy of it is easy to find
const NEW_DATA = 'E'.repeat(2048);
// The caller may write the owner tenant only
const CALLER_SCOPE = tenantScope(TENANT);

const documentReferenceOf = (tenant, data) => ({
    ...buildDocumentReference({ id: DOC_ID, content: [{ attachment: attachmentOf(data) }] }),
    meta: tenantMeta(tenant)
});
// The owner tenant's document that also carries the other tenant's access tag
const withOtherAccessTag = (resource) => ({
    ...resource,
    meta: {
        ...resource.meta,
        security: [...resource.meta.security, { system: ACCESS_SYSTEM, code: OTHER_TENANT }]
    }
});

// Each request carries NEW_DATA and is refused by an access check. `stored` says whether the owner
// tenant's document is stored first. `status` and `outcome` (a text in the response) are what the
// caller gets today (characterization, not the invariant).
const REFUSED_WRITES = [
    {
        name: 'POST of a document tagged for the other tenant',
        stored: false,
        status: 403,
        outcome: 'has no access to resource',
        send: (request) => request.post('/4_0_0/DocumentReference')
            .send(documentReferenceOf(OTHER_TENANT, NEW_DATA)).set(getHeaders(CALLER_SCOPE))
    },
    {
        name: 'PUT creating a document tagged for the other tenant',
        stored: false,
        status: 403,
        outcome: 'has no access to resource',
        send: (request) => request.put(`/4_0_0/DocumentReference/${DOC_ID}`)
            .send(documentReferenceOf(OTHER_TENANT, NEW_DATA)).set(getHeaders(CALLER_SCOPE))
    },
    {
        name: '$merge of a document tagged for the other tenant',
        stored: false,
        status: 200,
        outcome: 'forbidden',
        send: (request) => request.post('/4_0_0/DocumentReference/$merge')
            .send(documentReferenceOf(OTHER_TENANT, NEW_DATA)).set(getHeaders(CALLER_SCOPE))
    },
    {
        name: 'PUT of the stored document adding the other tenant access tag',
        stored: true,
        status: 403,
        outcome: 'can only add or remove access tags',
        send: (request) => request.put(`/4_0_0/DocumentReference/${DOC_ID}`)
            .send(withOtherAccessTag(documentReferenceOf(TENANT, NEW_DATA)))
            .set(getHeaders(CALLER_SCOPE))
    },
    {
        name: 'PATCH of the stored document adding the other tenant access tag and new data',
        stored: true,
        status: 403,
        outcome: 'can only add or remove access tags',
        send: (request) => request.patch(`/4_0_0/DocumentReference/${DOC_ID}`)
            .send([
                {
                    op: 'add',
                    path: '/meta/security/-',
                    value: { system: ACCESS_SYSTEM, code: OTHER_TENANT }
                },
                { op: 'replace', path: '/content/0/attachment/data', value: NEW_DATA }
            ])
            .set(getHeadersJsonPatch(CALLER_SCOPE))
    },
    {
        name: '$merge of the stored document adding the other tenant access tag',
        stored: true,
        status: 200,
        outcome: 'forbidden',
        send: (request) => request.post('/4_0_0/DocumentReference/$merge')
            .send(withOtherAccessTag(documentReferenceOf(TENANT, NEW_DATA)))
            .set(getHeaders(CALLER_SCOPE))
    }
];

// The write path is the one WRITE_PIPELINE_OPERATIONS selects: the new pipeline by default, the
// old path in the oldWrite copy of this file
describe('A refused DocumentReference write with the S3 flag on', () => {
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

    const prepareAsync = async ({ stored }) => {
        const request = await createRequestAsync(ENV_ON);
        if (stored) {
            await WRITES.merge(request, documentReferenceOf(TENANT, LARGE_DATA));
            await settle(requestId);
            await waitForHistoryRowsAsync(1);
            expect((await getMongoDocument(DOC_ID)).content[0].attachment._blobMeta).toBeDefined();
        }
        return request;
    };

    test('POST of a document tagged for the caller tenant stores the new bytes', async () => {
        const request = await prepareAsync({ stored: false });

        await request.post('/4_0_0/DocumentReference')
            .send(documentReferenceOf(TENANT, NEW_DATA)).set(getHeaders(CALLER_SCOPE)).expect(201);
        await settle(requestId);

        expect(getBucketValues()).toContain(NEW_DATA);
    });

    test.each(REFUSED_WRITES)(
        '$name stores no bytes and leaves Mongo and both buckets unchanged',
        async ({ stored, status, outcome, send }) => {
            const request = await prepareAsync({ stored });
            const before = await snapshotStorageAsync();

            const resp = await send(request);
            await settle(requestId);

            expect(getBucketValues()).not.toContain(NEW_DATA);
            expect(await snapshotStorageAsync()).toEqual(before);
            if (stored) {
                const read = await request.get(`/4_0_0/DocumentReference/${DOC_ID}`)
                    .set(getHeaders(CALLER_SCOPE)).expect(200);
                expect(read.body.content[0].attachment.data).toBe(LARGE_DATA);
            }
            expect(resp.status).toBe(status);
            expect(JSON.stringify(resp.body)).toContain(outcome);
        }
    );
});
