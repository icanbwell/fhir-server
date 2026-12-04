'use strict';

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeadersWithScopeAndGroups, mockHttpContext
} = require('../../common');
const {
    ENV_ON, LARGE_DATA, TENANT, WRITES, WRITE_MODES,
    applyWriteMode, attachmentOf, buildDocumentReference, createRequestAsync, getMongoDocument,
    restoreEnv, saveEnv, settle, snapshotStorageAsync, tenantMeta, waitForHistoryRowsAsync
} = require('./blobStorageTestSupport');

const PATIENT_1 = 'tenant-admin-patient-1';
const PATIENT_2 = 'tenant-admin-patient-2';
const DOC_ID = 'tenant-admin-doc';
// The new-path list, with `admin` in it: the admin writes run on the write pipeline
const [[, NEW_PIPELINE_OPERATIONS]] = WRITE_MODES;

const patientOf = (id) => ({ resourceType: 'Patient', id, meta: tenantMeta(TENANT) });
const DOCUMENT_REFERENCE = {
    ...buildDocumentReference({ id: DOC_ID, content: [{ attachment: attachmentOf(LARGE_DATA) }] }),
    meta: tenantMeta(TENANT),
    subject: { reference: `Patient/${PATIENT_1}` }
};

const updatePatientReference = (request, scope) => request
    .post(
        `/admin/updatePatientReference?patientId=${PATIENT_2}` +
        `&resourceType=DocumentReference&resourceId=${DOC_ID}`
    )
    .send({ patientId: PATIENT_2, resourceType: 'DocumentReference', resourceId: DOC_ID })
    .set(getHeadersWithScopeAndGroups({ scope }));

// `status` is what the write pipeline answers today (characterization, not the invariant)
const RESTRICTED_CALLERS = [
    {
        name: 'an admin with write access to another tenant only',
        scope: 'user/*.* access/other-client.* admin/*.*',
        status: 404
    },
    {
        name: 'an admin that may only read the document tenant',
        scope: 'user/*.* access/client.read access/other-client.* admin/*.*',
        // the lookup asks for write access, so a 404 hides the existence of the document
        status: 404
    }
];

describe('updatePatientReference of a DocumentReference with S3 data [write pipeline]', () => {
    let savedEnv;
    let requestId;

    beforeEach(async () => {
        savedEnv = saveEnv();
        applyWriteMode(NEW_PIPELINE_OPERATIONS);
        await commonBeforeEach();
        requestId = mockHttpContext();
    });

    afterEach(async () => {
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    const prepareAsync = async () => {
        const request = await createRequestAsync(ENV_ON);
        for (const id of [PATIENT_1, PATIENT_2]) {
            await WRITES.merge(request, patientOf(id));
        }
        await WRITES.merge(request, DOCUMENT_REFERENCE);
        await settle(requestId);
        await waitForHistoryRowsAsync(1);
        expect((await getMongoDocument(DOC_ID)).content[0].attachment._blobMeta).toBeDefined();
        return request;
    };

    test('an admin with write access to the document tenant changes the reference', async () => {
        const request = await prepareAsync();

        await updatePatientReference(request, 'user/*.* access/client.* admin/*.*').expect(200);
        await settle(requestId);

        expect((await getMongoDocument(DOC_ID)).subject.reference).toBe(`Patient/${PATIENT_2}`);
    });

    test.each(RESTRICTED_CALLERS)(
        '$name leaves the document and both buckets unchanged',
        async ({ scope, status }) => {
            const request = await prepareAsync();
            const before = await snapshotStorageAsync();

            const resp = await updatePatientReference(request, scope);
            await settle(requestId);

            const after = await snapshotStorageAsync();
            expect(after.documents.map((document) => document.subject))
                .toEqual(before.documents.map((document) => document.subject));
            expect(after).toEqual(before);
            expect(JSON.stringify(resp.body)).not.toContain(LARGE_DATA);
            expect(resp.status).toBe(status);
        }
    );
});
