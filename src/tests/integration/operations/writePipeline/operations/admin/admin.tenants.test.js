const {
    PERSON_A,
    PERSON_A2,
    PERSON_B,
    PERSON_B2,
    PATIENT_A,
    PATIENT_A2,
    PATIENT_B,
    ENCOUNTER_B,
    MISSING_UUID,
    ALL_TENANTS_SCOPE,
    TENANT_A_WRITE_TENANT_B_READ_SCOPE,
    withLinks,
    linkUuids,
    readStoredAsync,
    snapshotAsync,
    readErrorAuditEventsAsync,
    storeAsync,
    adminPost,
    createRequestWithEventSpyAsync,
    expectOperationOutcome,
    expectNothingWrittenAsync,
    personA,
    personA2,
    personB,
    personB2,
    patientA,
    patientA2,
    patientB,
    encounterB
} = require('./adminTestSetup');
const {
    commonBeforeEach,
    commonAfterEach
} = require('../../../../common');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

/**
 * The plain-id bodies whose target or linked resource is stored only in `tenant-b`, for a
 * `tenant-a` caller.
 */
const otherTenantPlainIdCases = [
    {
        name: 'createPersonToPersonLink from a Person id stored only in tenant-b',
        operation: 'createPersonToPersonLink',
        stored: [personB, personA2],
        body: { bwellPersonId: personB.id, externalPersonId: personA2.id },
        missing: `Person/${personB.id}`
    },
    {
        name: 'removePersonToPatientLink from a Person id stored only in tenant-b',
        operation: 'removePersonToPatientLink',
        stored: [withLinks(personB, [`Patient/${patientA.id}`]), patientA],
        body: { personId: personB.id, patientId: patientA.id },
        missing: `Person/${personB.id}`
    },
    {
        name: 'updatePatientReference of an Encounter id stored only in tenant-b',
        operation: 'updatePatientReference',
        stored: [encounterB, patientA2],
        body: { resourceType: 'Encounter', resourceId: encounterB.id, patientId: patientA2.id },
        missing: `Encounter/${encounterB.id}`
    }
];

/**
 * Per operation whose target must exist, a body whose target is not stored.
 */
const missingTargetCases = [
    {
        operation: 'createPersonToPersonLink',
        stored: [personA2],
        body: { bwellPersonId: MISSING_UUID, externalPersonId: PERSON_A2 },
        missing: `Person/${MISSING_UUID}`
    },
    {
        operation: 'removePersonToPersonLink',
        stored: [personA2],
        body: { bwellPersonId: MISSING_UUID, externalPersonId: PERSON_A2 },
        missing: `Person/${MISSING_UUID}`
    },
    {
        operation: 'removePersonToPatientLink',
        stored: [patientA],
        body: { personId: MISSING_UUID, patientId: PATIENT_A },
        missing: `Person/${MISSING_UUID}`
    },
    {
        operation: 'updatePatientReference',
        stored: [patientA2],
        body: { resourceType: 'Encounter', resourceId: MISSING_UUID, patientId: PATIENT_A2 },
        missing: `Encounter/${MISSING_UUID}`
    }
];

/**
 * The bodies whose looked-up linked resource (the Patient of a created Person) is not stored.
 */
const missingLinkedCases = [
    {
        name: 'createPersonToPatientLink to a Patient that is not stored, with no Person',
        operation: 'createPersonToPatientLink',
        stored: [],
        body: { externalPersonId: PERSON_A, patientId: MISSING_UUID },
        missing: `Patient/${MISSING_UUID}`
    }
];

/**
 * Per operation whose target must exist, a target stored only in `tenant-b`, for a `tenant-a`
 * caller.
 */
const otherTenantTargetCases = [
    {
        operation: 'createPersonToPersonLink',
        stored: [personB, personA2],
        body: { bwellPersonId: PERSON_B, externalPersonId: PERSON_A2 },
        missing: `Person/${PERSON_B}`
    },
    {
        operation: 'removePersonToPersonLink',
        stored: [withLinks(personB, [`Person/${PERSON_A2}`]), personA2],
        body: { bwellPersonId: PERSON_B, externalPersonId: PERSON_A2 },
        missing: `Person/${PERSON_B}`
    },
    {
        operation: 'removePersonToPatientLink',
        stored: [withLinks(personB, [`Patient/${PATIENT_A}`]), patientA],
        body: { personId: PERSON_B, patientId: PATIENT_A },
        missing: `Person/${PERSON_B}`
    },
    {
        operation: 'updatePatientReference',
        stored: [encounterB, patientA2],
        body: { resourceType: 'Encounter', resourceId: ENCOUNTER_B, patientId: PATIENT_A2 },
        missing: `Encounter/${ENCOUNTER_B}`
    }
];

/**
 * The bodies whose looked-up linked resource is stored only in `tenant-b`, for a `tenant-a` caller.
 */
const otherTenantLinkedCases = [
    {
        name: 'createPersonToPatientLink to a Patient in another tenant, with no Person',
        operation: 'createPersonToPatientLink',
        stored: [patientB],
        body: { externalPersonId: MISSING_UUID, patientId: PATIENT_B },
        missing: `Patient/${PATIENT_B}`
    }
];

/**
 * Per operation, a target and a linked resource both stored only in `tenant-b`, for a `tenant-a`
 * caller.
 */
const otherTenantBothCases = [
    {
        operation: 'createPersonToPersonLink',
        stored: [personB, personB2],
        body: { bwellPersonId: PERSON_B, externalPersonId: PERSON_B2 },
        missing: `Person/${PERSON_B}`
    },
    {
        operation: 'removePersonToPersonLink',
        stored: [withLinks(personB, [`Person/${PERSON_B2}`]), personB2],
        body: { bwellPersonId: PERSON_B, externalPersonId: PERSON_B2 },
        missing: `Person/${PERSON_B}`
    },
    {
        operation: 'createPersonToPatientLink',
        stored: [withLinks(personB, []), patientB],
        body: { externalPersonId: PERSON_B, patientId: PATIENT_B },
        missing: `Patient/${PATIENT_B}`
    },
    {
        operation: 'removePersonToPatientLink',
        stored: [withLinks(personB, [`Patient/${PATIENT_B}`]), patientB],
        body: { personId: PERSON_B, patientId: PATIENT_B },
        missing: `Person/${PERSON_B}`
    },
    {
        operation: 'updatePatientReference',
        stored: [encounterB, patientB],
        body: { resourceType: 'Encounter', resourceId: ENCOUNTER_B, patientId: PATIENT_B },
        missing: `Encounter/${ENCOUNTER_B}`
    }
];

describe('admin writes on the shared write pipeline', () => {
    const originalSmartV2Flag = process.env.ENABLE_SMART_V2_CRUDS_SCOPES;

    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        if (originalSmartV2Flag === undefined) {
            delete process.env.ENABLE_SMART_V2_CRUDS_SCOPES;
        } else {
            process.env.ENABLE_SMART_V2_CRUDS_SCOPES = originalSmartV2Flag;
        }
        jest.restoreAllMocks();
        await commonAfterEach();
    });

    describe('not found and tenant isolation', () => {
        test.each(missingTargetCases)(
            '$operation answers 404 for a target that is not stored and writes nothing',
            async ({ operation, stored, body, missing }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body);

                expectOperationOutcome(result, 404, 'not-found');
                expect(result.body.issue[0].details.text).toBe(`Resource not found: ${missing}`);
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test('a write that fails with 404 logs one error AuditEvent with the status text', async () => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [patientA2]);

            const result = await adminPost(request, 'updatePatientReference', {
                resourceType: 'Encounter',
                resourceId: MISSING_UUID,
                patientId: PATIENT_A2
            });

            expectOperationOutcome(result, 404, 'not-found');
            const errorAuditEvents = await readErrorAuditEventsAsync();
            expect(
                errorAuditEvents.map((auditEvent) => ({
                    outcome: auditEvent.outcome,
                    outcomeDesc: auditEvent.outcomeDesc,
                    requestUrl: auditEvent.entity[0].detail.find(
                        (detail) => detail.type === 'requestUrl'
                    ).valueString
                }))
            ).toEqual([
                { outcome: '4', outcomeDesc: 'Not Found', requestUrl: '/admin/updatePatientReference' }
            ]);
        });

        test.each(missingLinkedCases)(
            '$name answers 404 and writes nothing',
            async ({ operation, stored, body, missing }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body);

                expectOperationOutcome(result, 404, 'not-found');
                expect(result.body.issue[0].details.text).toBe(`Resource not found: ${missing}`);
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test.each(otherTenantTargetCases)(
            '$operation answers 404 to a tenant-a caller for a target stored only in tenant-b and writes nothing',
            async ({ operation, stored, body, missing }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body);

                expectOperationOutcome(result, 404, 'not-found');
                expect(result.body.issue[0].details.text).toBe(`Resource not found: ${missing}`);
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test.each(otherTenantLinkedCases)(
            '$name answers 404 to a tenant-a caller and writes nothing',
            async ({ operation, stored, body, missing }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body);

                expectOperationOutcome(result, 404, 'not-found');
                expect(result.body.issue[0].details.text).toBe(`Resource not found: ${missing}`);
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test.each(otherTenantPlainIdCases)(
            '$name answers 404 to a tenant-a caller and writes nothing',
            async ({ operation, stored, body, missing }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body);

                expectOperationOutcome(result, 404, 'not-found');
                expect(result.body.issue[0].details.text).toBe(`Resource not found: ${missing}`);
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test.each(otherTenantBothCases)(
            '$operation answers 404 to a tenant-a caller when the target and the linked resource are both in tenant-b and writes nothing',
            async ({ operation, stored, body, missing }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body);

                expectOperationOutcome(result, 404, 'not-found');
                expect(result.body.issue[0].details.text).toBe(`Resource not found: ${missing}`);
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );
    });

    describe('Person link to a Person in another tenant', () => {
        test('is refused for a caller that can read but not write the other tenant, and writes nothing', async () => {
            const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [personA, personB]);
            const before = await snapshotAsync();

            const result = await adminPost(
                request,
                'createPersonToPersonLink',
                { bwellPersonId: PERSON_A, externalPersonId: PERSON_B },
                TENANT_A_WRITE_TENANT_B_READ_SCOPE
            );

            expectOperationOutcome(result, 400, 'forbidden');
            expect(result.body.issue[0].details.text).toBe(
                `Person.link target Person/${PERSON_B} belongs to a tenant the caller does not have access to.`
            );
            await expectNothingWrittenAsync({ before, produceEventAsync });
        });

        test('is allowed for a caller with access to every tenant', async () => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [personA, personB]);

            const result = await adminPost(
                request,
                'createPersonToPersonLink',
                { bwellPersonId: PERSON_A, externalPersonId: PERSON_B },
                ALL_TENANTS_SCOPE
            );

            expect(result.status).toBe(200);
            expect(result.body.message).toBe(
                `Added link from Person/${PERSON_A} to Person/${PERSON_B}`
            );
            expect(linkUuids(await readStoredAsync('Person', PERSON_A))).toEqual([
                `Person/${PERSON_B}`
            ]);
        });
    });
});
