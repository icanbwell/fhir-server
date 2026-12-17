const {
    PERSON_A,
    PERSON_A2,
    PATIENT_A,
    PATIENT_A2,
    ENCOUNTER_A,
    ORGANIZATION_A,
    withLinks,
    withSubject,
    readStoredAsync,
    readHistoryAsync,
    snapshotAsync,
    readAuditEventsAsync,
    summarizeAuditEvents,
    storeAsync,
    adminPost,
    createRequestWithEventSpyAsync,
    successCases,
    personA,
    personA2,
    patientA,
    patientA2,
    encounterA,
    organizationA
} = require('./adminTestSetup');
const {
    commonBeforeEach,
    commonAfterEach
} = require('../../../../common');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

/**
 * One no-op per operation that has one, and the `updatePatientReference` requests that find no
 * patient reference to rewrite: what is stored, the request body and today's no-op body.
 */
const noOpCases = [
    {
        name: 'createPersonToPersonLink with the link in place',
        operation: 'createPersonToPersonLink',
        stored: [withLinks(personA, [`Person/${PERSON_A2}`]), personA2],
        body: { bwellPersonId: PERSON_A, externalPersonId: PERSON_A2 },
        response: {
            message: `Link already exists from ${PERSON_A} to ${PERSON_A2}`,
            bwellPersonId: PERSON_A,
            externalPersonId: PERSON_A2
        }
    },
    {
        name: 'removePersonToPersonLink with no such link',
        operation: 'removePersonToPersonLink',
        stored: [personA, personA2],
        body: { bwellPersonId: PERSON_A, externalPersonId: PERSON_A2 },
        response: {
            message: `No Link exists from Person/${PERSON_A} to Person/${PERSON_A2}`,
            bwellPersonId: PERSON_A,
            externalPersonId: PERSON_A2
        }
    },
    {
        name: 'createPersonToPatientLink with the link in place',
        operation: 'createPersonToPatientLink',
        stored: [withLinks(personA, [`Patient/${PATIENT_A}`]), patientA],
        body: { externalPersonId: PERSON_A, patientId: PATIENT_A },
        response: {
            message: `Link already exists from Person/${PERSON_A} to Patient/${PATIENT_A}`,
            patientId: PATIENT_A,
            externalPersonId: PERSON_A
        }
    },
    {
        name: 'removePersonToPatientLink with no such link',
        operation: 'removePersonToPatientLink',
        stored: [personA, patientA],
        body: { personId: PERSON_A, patientId: PATIENT_A },
        response: {
            message: `No Link exists from Person/${PERSON_A} to Patient/${PATIENT_A}`,
            personId: PERSON_A,
            patientId: PATIENT_A
        }
    },
    {
        name: 'updatePatientReference to the Patient already referenced',
        operation: 'updatePatientReference',
        stored: [withSubject(encounterA, { reference: `Patient/${PATIENT_A2}` }), patientA2],
        body: { resourceType: 'Encounter', resourceId: ENCOUNTER_A, patientId: PATIENT_A2 },
        response: {
            message: `Couldn't update Patient reference in Encounter with id ${ENCOUNTER_A}`,
            patientId: PATIENT_A2
        }
    },
    {
        name: 'updatePatientReference on a Person',
        operation: 'updatePatientReference',
        stored: [personA, patientA2],
        body: { resourceType: 'Person', resourceId: PERSON_A, patientId: PATIENT_A2 },
        response: {
            message: `Couldn't update Patient reference in Person with id ${PERSON_A}`,
            patientId: PATIENT_A2
        }
    },
    {
        name: 'updatePatientReference on a type with no patient field',
        operation: 'updatePatientReference',
        stored: [organizationA, patientA2],
        body: { resourceType: 'Organization', resourceId: ORGANIZATION_A, patientId: PATIENT_A2 },
        response: {
            message: `Couldn't update Patient reference in Organization with id ${ORGANIZATION_A}`,
            patientId: PATIENT_A2
        }
    },
    {
        name: 'updatePatientReference on an Encounter with no subject',
        operation: 'updatePatientReference',
        stored: [withSubject(encounterA, undefined), patientA2],
        body: { resourceType: 'Encounter', resourceId: ENCOUNTER_A, patientId: PATIENT_A2 },
        response: {
            message: `Couldn't update Patient reference in Encounter with id ${ENCOUNTER_A}`,
            patientId: PATIENT_A2
        }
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

    describe('success and no-op', () => {
        test.each(successCases)(
            "$operation answers today's success body and stores the change as version 2 with a PATCH history row",
            async ({ operation, stored, body, response, target, stateOf, expectedState }) => {
                const { request } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);

                const result = await adminPost(request, operation, body);

                expect(result.status).toBe(200);
                expect(result.body).toEqual(response);
                const document = await readStoredAsync(target.resourceType, target.uuid);
                expect(stateOf(document)).toEqual(expectedState);
                expect(document.meta.versionId).toBe('2');
                const history = await readHistoryAsync(target.resourceType, target.uuid);
                expect(history.map((row) => row.resource.meta.versionId)).toEqual(['1', '2']);
                expect(history[1].request.method).toBe('PATCH');
            }
        );

        test.each(successCases)(
            '$operation has written an update AuditEvent for the changed resource when it answers',
            async ({ operation, stored, body, target }) => {
                const { request } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);

                const result = await adminPost(request, operation, body);

                expect(result.status).toBe(200);
                expect(summarizeAuditEvents(await readAuditEventsAsync())).toEqual([
                    { action: 'U', references: [`${target.resourceType}/${target.uuid}`] }
                ]);
            }
        );

        test.each(successCases)(
            '$operation requests composition regeneration for the Person, linking or unlinking as its kind',
            async ({ operation, stored, body, linkEvent }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);

                const result = await adminPost(request, operation, body);

                expect(result.status).toBe(200);
                expect(produceEventAsync.mock.calls.map(([event]) => event)).toEqual(
                    linkEvent
                        ? [{ personId: linkEvent.personId, isLinking: linkEvent.isLinking }]
                        : []
                );
            }
        );

        test.each(noOpCases)(
            "$name answers today's no-op body and writes nothing",
            async ({ operation, stored, body, response }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body);

                expect(result.status).toBe(200);
                expect(result.body).toEqual(response);
                expect(await snapshotAsync()).toEqual(before);
                expect(await readAuditEventsAsync()).toEqual([]);
                expect(produceEventAsync).not.toHaveBeenCalled();
            }
        );
    });
});
