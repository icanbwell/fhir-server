const {
    PERSON_A,
    PERSON_A2,
    PATIENT_A,
    PATIENT_A2,
    PATIENT_B,
    ENCOUNTER_A,
    MISSING_UUID,
    ALL_TENANTS_SCOPE,
    withLinks,
    withSubject,
    subjectFields,
    searchEncounterIdsAsync,
    readStoredAsync,
    readHistoryAsync,
    snapshotAsync,
    readAuditEventsAsync,
    storeAsync,
    adminPost,
    createRequestWithEventSpyAsync,
    expectOperationOutcome,
    expectNothingWrittenAsync,
    successCaseOf,
    personA,
    personA2,
    patientA,
    patientA2,
    patientB,
    encounterA
} = require('./adminTestSetup');
const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getHeadersJsonPatch,
    getTestContainer
} = require('../../../../common');
const { generateUUIDv5 } = require('../../../../../../utils/uid.util');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

/**
 * Ids the search would read as more than one literal value, or that are too long or hold a control
 * character, each on an id parameter of an operation whose resources are stored.
 */
const unsafeIdCases = [
    {
        name: 'two _uuids joined by a comma',
        operation: 'createPersonToPersonLink',
        body: { bwellPersonId: `${PERSON_A},${PERSON_A2}`, externalPersonId: PERSON_A2 }
    },
    {
        name: 'two plain ids joined by a comma',
        operation: 'removePersonToPatientLink',
        body: { personId: `${personA.id},${personA2.id}`, patientId: PATIENT_A }
    },
    {
        name: 'an escaped comma',
        operation: 'updatePatientReference',
        body: { resourceType: 'Encounter', resourceId: `${encounterA.id}\\,x`, patientId: PATIENT_A2 }
    },
    {
        name: 'a comma in the linked Patient id',
        operation: 'createPersonToPatientLink',
        body: { externalPersonId: PERSON_A, patientId: `${patientA.id},${patientA2.id}` }
    },
    {
        name: 'an id of 256 characters',
        operation: 'createPersonToPersonLink',
        body: { bwellPersonId: 'p'.repeat(256), externalPersonId: PERSON_A2 }
    },
    {
        name: 'a control character',
        operation: 'removePersonToPersonLink',
        body: { bwellPersonId: `${personA.id}\u0007`, externalPersonId: PERSON_A2 }
    }
].map((unsafeIdCase) => ({
    ...unsafeIdCase,
    stored: [withLinks(personA, [`Patient/${PATIENT_A}`]), personA2, patientA, patientA2, encounterA]
}));

/**
 * Per operation, the success body with a `Person/` or `Patient/` prefix on each id it can carry.
 */
const prefixedIdCases = [
    {
        operation: 'createPersonToPersonLink',
        body: { bwellPersonId: `Person/${PERSON_A}`, externalPersonId: `Person/${PERSON_A2}` }
    },
    {
        operation: 'removePersonToPersonLink',
        body: { bwellPersonId: `Person/${PERSON_A}`, externalPersonId: `Person/${PERSON_A2}` }
    },
    {
        operation: 'createPersonToPatientLink',
        body: { externalPersonId: `Person/${PERSON_A}`, patientId: `Patient/${PATIENT_A}` }
    },
    {
        operation: 'removePersonToPatientLink',
        body: { personId: `Person/${PERSON_A}`, patientId: `Patient/${PATIENT_A}` }
    },
    {
        operation: 'updatePatientReference',
        body: {
            resourceType: 'Encounter',
            resourceId: ENCOUNTER_A,
            patientId: `Patient/${PATIENT_A2}`
        }
    }
].map((prefixedCase) => ({
    ...prefixedCase,
    ...successCaseOf[prefixedCase.operation],
    body: prefixedCase.body
}));

/**
 * Per operation, a body that leaves out one required parameter.
 */
const missingParameterCases = [
    { operation: 'createPersonToPersonLink', body: { bwellPersonId: PERSON_A } },
    { operation: 'removePersonToPersonLink', body: { externalPersonId: PERSON_A2 } },
    { operation: 'createPersonToPatientLink', body: { patientId: PATIENT_A } },
    { operation: 'removePersonToPatientLink', body: { personId: PERSON_A } },
    {
        operation: 'updatePatientReference',
        body: { resourceType: 'Encounter', patientId: PATIENT_A2 }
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

    describe('ids and parameters', () => {
        test.each(unsafeIdCases)(
            '$operation answers 400 invalid for $name, without echoing it, and writes nothing',
            async ({ operation, stored, body }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body, ALL_TENANTS_SCOPE);

                expectOperationOutcome(result, 400, 'invalid');
                const text = result.body.issue[0].details.text;
                expect(text).toMatch(/^Invalid \w+: /);
                for (const value of Object.values(body)) {
                    expect(text).not.toContain(value);
                }
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test('an id of 255 characters is accepted and looked up, and is not found', async () => {
            const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [personA2]);
            const before = await snapshotAsync();
            const longId = 'p'.repeat(255);

            const result = await adminPost(request, 'createPersonToPersonLink', {
                bwellPersonId: longId,
                externalPersonId: PERSON_A2
            });

            expectOperationOutcome(result, 404, 'not-found');
            expect(result.body.issue[0].details.text).toBe(`Resource not found: Person/${longId}`);
            await expectNothingWrittenAsync({ before, produceEventAsync });
        });

        test.each(prefixedIdCases)(
            '$operation accepts Person/ and Patient/ prefixes on the ids and answers with them stripped',
            async ({ operation, stored, body, response, target, stateOf, expectedState }) => {
                const { request } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);

                const result = await adminPost(request, operation, body);

                expect(result.status).toBe(200);
                expect(result.body).toEqual(response);
                const document = await readStoredAsync(target.resourceType, target.uuid);
                expect(stateOf(document)).toEqual(expectedState);
            }
        );

        test.each(missingParameterCases)(
            '$operation answers a standard 400 invalid OperationOutcome for a missing parameter',
            async ({ operation, body }) => {
                const { request } = await createRequestWithEventSpyAsync();

                const result = await adminPost(request, operation, body);

                expectOperationOutcome(result, 400, 'invalid');
            }
        );

        test('updatePatientReference answers 400 invalid for a resource type that is not supported', async () => {
            const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [patientA2]);
            const before = await snapshotAsync();

            const result = await adminPost(request, 'updatePatientReference', {
                resourceType: 'NotAResourceType',
                resourceId: ENCOUNTER_A,
                patientId: PATIENT_A2
            });

            expectOperationOutcome(result, 400, 'invalid');
            expect(result.body.issue[0].details.text).toBe(
                'ResourceType NotAResourceType not supported'
            );
            await expectNothingWrittenAsync({ before, produceEventAsync });
        });
    });

    describe('updatePatientReference', () => {
        test.each([
            {
                name: 'its _uuid',
                patientId: PATIENT_A2,
                expected: {
                    reference: `Patient/${PATIENT_A2}`,
                    _uuid: `Patient/${PATIENT_A2}`,
                    _sourceId: `Patient/${PATIENT_A2}`,
                    _sourceAssigningAuthority: 'tenant-c'
                }
            },
            {
                name: 'its plain id',
                patientId: patientA2.id,
                expected: {
                    reference: `Patient/${patientA2.id}`,
                    _uuid: `Patient/${generateUUIDv5(`${patientA2.id}|tenant-c`)}`,
                    _sourceId: `Patient/${patientA2.id}`,
                    _sourceAssigningAuthority: 'tenant-c'
                }
            },
            {
                name: 'its id|authority',
                patientId: `${patientA2.id}|tenant-a`,
                expected: {
                    reference: `Patient/${patientA2.id}|tenant-a`,
                    _uuid: `Patient/${PATIENT_A2}`,
                    _sourceId: `Patient/${patientA2.id}`,
                    _sourceAssigningAuthority: 'tenant-a'
                }
            }
        ])('sets the subject reference to the Patient named by $name as sent, and preSave recomputes its global id fields from it and the stored authority, so a search by that reference finds the Encounter', async ({ patientId, expected }) => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [encounterA, patientA2]);
            expect(subjectFields(await readStoredAsync('Encounter', ENCOUNTER_A))).toEqual({
                reference: 'Patient/admin-patient-old|tenant-c',
                _uuid: `Patient/${generateUUIDv5('admin-patient-old|tenant-c')}`,
                _sourceId: 'Patient/admin-patient-old',
                _sourceAssigningAuthority: 'tenant-c'
            });

            const result = await adminPost(request, 'updatePatientReference', {
                resourceType: 'Encounter',
                resourceId: ENCOUNTER_A,
                patientId
            });

            expect(result.status).toBe(200);
            expect(result.body.patientId).toBe(patientId);
            const stored = await readStoredAsync('Encounter', ENCOUNTER_A);
            expect(subjectFields(stored)).toEqual(expected);
            expect(await searchEncounterIdsAsync(request, expected.reference)).toEqual([
                encounterA.id
            ]);
        });

        test.each([
            { name: 'is not stored', stored: [encounterA], patientId: MISSING_UUID },
            {
                name: 'is in a tenant the caller cannot access',
                stored: [encounterA, patientB],
                patientId: PATIENT_B
            }
        ])('points the subject at a Patient that $name, because the Patient is not looked up', async ({ stored, patientId }) => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, stored);

            const result = await adminPost(request, 'updatePatientReference', {
                resourceType: 'Encounter',
                resourceId: ENCOUNTER_A,
                patientId
            });

            expect(result.status).toBe(200);
            expect(result.body.message).toBe(
                `Patient reference updated for Encounter with id ${ENCOUNTER_A}`
            );
            const { subject } = await readStoredAsync('Encounter', ENCOUNTER_A);
            expect([subject.reference, subject._uuid]).toEqual([
                `Patient/${patientId}`,
                `Patient/${patientId}`
            ]);
        });

        test('is a no-op when sent again for the same Patient', async () => {
            const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [encounterA, patientA2]);
            const body = {
                resourceType: 'Encounter',
                resourceId: ENCOUNTER_A,
                patientId: patientA2.id
            };
            expect((await adminPost(request, 'updatePatientReference', body)).status).toBe(200);
            const { postRequestProcessor, mongoDatabaseManager } = getTestContainer();
            await postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 20 });
            await readAuditEventsAsync();
            await (await mongoDatabaseManager.getAuditDbAsync())
                .collection('AuditEvent_4_0_0')
                .deleteMany({});
            const before = await snapshotAsync();

            const result = await adminPost(request, 'updatePatientReference', body);

            expect(result.status).toBe(200);
            expect(result.body.message).toBe(
                `Couldn't update Patient reference in Encounter with id ${ENCOUNTER_A}`
            );
            await expectNothingWrittenAsync({ before, produceEventAsync });
        });

        const refusedChanges = [
            {
                method: 'PUT',
                send: (request) =>
                    request
                        .put(`/4_0_0/Encounter/${encounterA.id}`)
                        .send(withSubject(encounterA, { reference: `Patient/${PATIENT_A2}` }))
                        .set(getHeaders()),
                check: (result) => expectOperationOutcome(result, 400, 'invalid')
            },
            {
                method: 'PATCH',
                send: (request) =>
                    request
                        .patch(`/4_0_0/Encounter/${ENCOUNTER_A}`)
                        .send([
                            {
                                op: 'replace',
                                path: '/subject/reference',
                                value: `Patient/${PATIENT_A2}`
                            }
                        ])
                        .set(getHeadersJsonPatch()),
                check: (result) => expectOperationOutcome(result, 400, 'invalid')
            },
            {
                method: '$merge',
                send: (request) =>
                    request
                        .post('/4_0_0/Encounter/$merge')
                        .send(withSubject(encounterA, { reference: `Patient/${PATIENT_A2}` }))
                        .set(getHeaders()),
                check: (result) => {
                    expect(result.status).toBe(200);
                    expect(result.body).toMatchObject({ created: false, updated: false });
                    expect(result.body.issue).toMatchObject({ code: 'invalid' });
                }
            }
        ];

        test.each(refusedChanges)(
            'the same change through $method is still refused and leaves the Encounter unchanged',
            async ({ send, check }) => {
                const { request } = await createRequestWithEventSpyAsync();
                await storeAsync(request, [encounterA, patientA2]);
                const storedEncounter = await readStoredAsync('Encounter', ENCOUNTER_A);

                const result = await send(request);

                check(result);
                await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({
                    timeoutInSeconds: 20
                });
                expect(await readStoredAsync('Encounter', ENCOUNTER_A)).toEqual(storedEncounter);
                expect(await readHistoryAsync('Encounter', ENCOUNTER_A)).toHaveLength(1);
            }
        );
    });
});
