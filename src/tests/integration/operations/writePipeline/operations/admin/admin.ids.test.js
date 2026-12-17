const {
    OWNER_SYSTEM,
    PERSON_A,
    PERSON_A2,
    PERSON_B,
    PATIENT_A,
    PATIENT_A2,
    PATIENT_B,
    ENCOUNTER_A,
    MISSING_UUID,
    ALL_TENANTS_SCOPE,
    TENANT_A_WITHOUT_CREATE_SCOPE,
    TENANT_A_READ_TENANT_B_WRITE_SCOPE,
    withLinks,
    linkUuids,
    linkFields,
    collectionOf,
    readStoredAsync,
    readHistoryAsync,
    snapshotAsync,
    readAuditEventsAsync,
    summarizeAuditEvents,
    storeAsync,
    adminPost,
    createRequestWithEventSpyAsync,
    expectOperationOutcome,
    expectNothingWrittenAsync,
    inTenantOf,
    tenantBUuidOf,
    personA,
    personA2,
    personB,
    patientA,
    patientA2,
    patientB,
    encounterA
} = require('./adminTestSetup');
const {
    commonBeforeEach,
    commonAfterEach
} = require('../../../../common');
const { generateUUIDv5, isUuid } = require('../../../../../../utils/uid.util');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

/**
 * Per operation, the bodies that name its resources by their plain `id` instead of their `_uuid`,
 * bare and with a `Person/` or `Patient/` prefix (any resource type on `resourceId`), and what the
 * write must answer and store: today's body with the ids as sent, without their prefix; an added
 * link names the id as sent, with the `_uuid` and `_sourceId` preSave gives it, and a rewritten
 * patient reference names the new Patient's `_uuid`. The adds run for a caller with access to
 * every tenant, for whom the Person.link check keeps the reference as sent.
 */
const plainIdCases = [
    {
        operation: 'createPersonToPersonLink',
        stored: [personA, personA2],
        bodies: [
            { bwellPersonId: personA.id, externalPersonId: personA2.id },
            { bwellPersonId: `Person/${personA.id}`, externalPersonId: `Person/${personA2.id}` }
        ],
        response: {
            message: `Added link from Person/${personA.id} to Person/${personA2.id}`,
            bwellPersonId: personA.id,
            externalPersonId: personA2.id
        },
        scope: ALL_TENANTS_SCOPE,
        target: { resourceType: 'Person', uuid: PERSON_A },
        stateOf: linkFields,
        expectedState: [[`Person/${personA2.id}`, `Person/${PERSON_A2}`, `Person/${personA2.id}`]],
        linkEvent: null
    },
    {
        operation: 'removePersonToPersonLink',
        stored: [withLinks(personA, [`Person/${personA2.id}`]), personA2],
        bodies: [
            { bwellPersonId: personA.id, externalPersonId: personA2.id },
            { bwellPersonId: `Person/${personA.id}`, externalPersonId: `Person/${personA2.id}` }
        ],
        response: {
            message: `Removed link from Person/${personA.id} to Person/${personA2.id}`,
            bwellPersonId: personA.id,
            externalPersonId: personA2.id
        },
        target: { resourceType: 'Person', uuid: PERSON_A },
        stateOf: linkUuids,
        expectedState: [],
        linkEvent: null
    },
    {
        operation: 'createPersonToPatientLink',
        stored: [personA, patientA],
        bodies: [
            { externalPersonId: personA.id, patientId: patientA.id },
            { externalPersonId: `Person/${personA.id}`, patientId: `Patient/${patientA.id}` }
        ],
        response: {
            message: `Added link from Person/${personA.id} to Patient/${patientA.id}`,
            patientId: patientA.id,
            externalPersonId: personA.id
        },
        scope: ALL_TENANTS_SCOPE,
        target: { resourceType: 'Person', uuid: PERSON_A },
        stateOf: linkFields,
        expectedState: [[`Patient/${patientA.id}`, `Patient/${PATIENT_A}`, `Patient/${patientA.id}`]],
        linkEvent: { personId: PERSON_A, patientId: patientA.id, isLinking: true }
    },
    {
        operation: 'removePersonToPatientLink',
        stored: [withLinks(personA, [`Patient/${patientA.id}`]), patientA],
        bodies: [
            { personId: personA.id, patientId: patientA.id },
            { personId: `Person/${personA.id}`, patientId: `Patient/${patientA.id}` }
        ],
        response: {
            message: `Removed link from Person/${personA.id} to Patient/${patientA.id}`,
            personId: personA.id,
            patientId: patientA.id
        },
        target: { resourceType: 'Person', uuid: PERSON_A },
        stateOf: linkUuids,
        expectedState: [],
        linkEvent: { personId: PERSON_A, patientId: patientA.id, isLinking: false }
    },
    {
        operation: 'updatePatientReference',
        stored: [encounterA, patientA2],
        bodies: [
            { resourceType: 'Encounter', resourceId: encounterA.id, patientId: patientA2.id },
            {
                resourceType: 'Encounter',
                resourceId: `Encounter/${encounterA.id}`,
                patientId: `Patient/${patientA2.id}`
            }
        ],
        response: {
            message: `Patient reference updated for Encounter with id ${encounterA.id}`,
            patientId: patientA2.id
        },
        target: { resourceType: 'Encounter', uuid: ENCOUNTER_A },
        stateOf: (encounter) => [encounter.subject.reference, encounter.subject._uuid],
        expectedState: [
            `Patient/${patientA2.id}`,
            `Patient/${generateUUIDv5(`${patientA2.id}|tenant-c`)}`
        ],
        linkEvent: null
    }
].flatMap(({ bodies, ...plainIdCase }) =>
    bodies.map((body, index) => ({ ...plainIdCase, body, form: index === 0 ? 'bare' : 'prefixed' }))
);

/**
 * The bodies that name a linked resource, or the target of `updatePatientReference`, as
 * `id|authority`, and the stored `_uuid` the write must use.
 */
const idWithAuthorityCases = [
    {
        operation: 'createPersonToPersonLink',
        stored: [personA, personA2],
        body: { bwellPersonId: PERSON_A, externalPersonId: `${personA2.id}|tenant-a` },
        target: { resourceType: 'Person', uuid: PERSON_A },
        stateOf: linkUuids,
        expectedState: [`Person/${PERSON_A2}`]
    },
    {
        operation: 'createPersonToPatientLink',
        stored: [personA, patientA],
        body: { externalPersonId: PERSON_A, patientId: `${patientA.id}|tenant-a` },
        target: { resourceType: 'Person', uuid: PERSON_A },
        stateOf: linkUuids,
        expectedState: [`Patient/${PATIENT_A}`]
    },
    {
        operation: 'updatePatientReference',
        stored: [encounterA, patientA2],
        body: {
            resourceType: 'Encounter',
            resourceId: `${encounterA.id}|tenant-a`,
            patientId: `${patientA2.id}|tenant-a`
        },
        target: { resourceType: 'Encounter', uuid: ENCOUNTER_A },
        stateOf: (encounter) => encounter.subject._uuid,
        expectedState: `Patient/${PATIENT_A2}`
    }
];

/**
 * The bodies whose plain id names resources stored with that `id` in `tenant-a` and in `tenant-b`.
 * A caller with access to both tenants gets a 400 that asks for the `_uuid`; a `tenant-a` caller
 * sees only one of them and gets the write on its own tenant's resource.
 */
const ambiguousIdCases = [
    {
        name: 'removePersonToPatientLink from a Person id stored in two tenants',
        operation: 'removePersonToPatientLink',
        stored: [
            withLinks(personA, [`Patient/${PATIENT_A}`]),
            withLinks(inTenantOf(personA, personB), [`Patient/${PATIENT_A}`]),
            patientA
        ],
        body: { personId: personA.id, patientId: PATIENT_A },
        message: 'The id matches more than one Person; pass the _uuid',
        tenantAWrite: { resourceType: 'Person', uuid: PERSON_A, untouched: tenantBUuidOf(personA) }
    },
    {
        name: 'updatePatientReference of an Encounter id stored in two tenants',
        operation: 'updatePatientReference',
        stored: [encounterA, inTenantOf(encounterA, personB), patientA2],
        body: { resourceType: 'Encounter', resourceId: encounterA.id, patientId: PATIENT_A2 },
        message: 'The id matches more than one Encounter; pass the _uuid',
        tenantAWrite: {
            resourceType: 'Encounter',
            uuid: ENCOUNTER_A,
            untouched: tenantBUuidOf(encounterA)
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

    describe('ids and parameters', () => {
        test.each(plainIdCases)(
            '$operation accepts plain ids ($form), answers with them, links them as sent and points a patient reference at the _uuid',
            async ({ operation, stored, body, scope, response, target, stateOf, expectedState, linkEvent }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);

                const result = await adminPost(request, operation, body, scope);

                expect(result.status).toBe(200);
                expect(result.body).toEqual(response);
                const document = await readStoredAsync(target.resourceType, target.uuid);
                expect(stateOf(document)).toEqual(expectedState);
                expect(document.meta.versionId).toBe('2');
                expect(produceEventAsync.mock.calls.map(([event]) => event)).toEqual(
                    linkEvent
                        ? [{ personId: linkEvent.personId, isLinking: linkEvent.isLinking }]
                        : []
                );
            }
        );

        test.each(idWithAuthorityCases)(
            '$operation accepts id|authority and writes the resource with that _uuid',
            async ({ operation, stored, body, target, stateOf, expectedState }) => {
                const { request } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);

                const result = await adminPost(request, operation, body);

                expect(result.status).toBe(200);
                const document = await readStoredAsync(target.resourceType, target.uuid);
                expect(stateOf(document)).toEqual(expectedState);
            }
        );

        test.each(ambiguousIdCases)(
            '$name answers 400 invalid asking for the _uuid, to a caller with access to both tenants, and writes nothing',
            async ({ operation, stored, body, message }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body, ALL_TENANTS_SCOPE);

                expectOperationOutcome(result, 400, 'invalid');
                expect(result.body.issue[0].details.text).toBe(message);
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test.each(ambiguousIdCases)(
            '$name is written on the tenant-a resource for a tenant-a caller, who sees only that one',
            async ({ operation, stored, body, tenantAWrite }) => {
                const { request } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const untouchedBefore = tenantAWrite.untouched &&
                    (await readStoredAsync(tenantAWrite.resourceType, tenantAWrite.untouched));

                const result = await adminPost(request, operation, body);

                expect(result.status).toBe(200);
                const document = await readStoredAsync(tenantAWrite.resourceType, tenantAWrite.uuid);
                expect(document.meta.versionId).toBe('2');
                if (tenantAWrite.untouched) {
                    expect(
                        await readStoredAsync(tenantAWrite.resourceType, tenantAWrite.untouched)
                    ).toEqual(untouchedBefore);
                }
            }
        );
    });

    describe('createPersonToPatientLink with no stored Person', () => {
        test("creates a Person with a generated id, the Patient's meta.source and meta.security, one link to the Patient and a POST history row", async () => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [patientA]);

            const result = await adminPost(request, 'createPersonToPatientLink', {
                externalPersonId: MISSING_UUID,
                patientId: PATIENT_A
            });

            expect(result.status).toBe(200);
            expect(result.body).toEqual({
                message: `Created Person and added link from Person/${MISSING_UUID} to Patient/${PATIENT_A}`,
                patientId: PATIENT_A,
                externalPersonId: MISSING_UUID
            });
            const persons = await (await collectionOf('Person')).find({}).toArray();
            expect(persons).toHaveLength(1);
            const [person] = persons;
            expect(isUuid(person._uuid)).toBeTruthy();
            expect(person._uuid).not.toBe(MISSING_UUID);
            expect(person.id).toBe(person._uuid);
            expect(person.meta.source).toBe(patientA.meta.source);
            expect(
                person.meta.security
                    .filter((tag) => tag.system === OWNER_SYSTEM || tag.system.endsWith('/access'))
                    .map(({ system, code }) => ({ system, code }))
            ).toEqual(patientA.meta.security);
            expect(linkUuids(person)).toEqual([`Patient/${PATIENT_A}`]);
            expect(person.meta.versionId).toBe('1');
            const history = await readHistoryAsync('Person', person._uuid);
            expect(history).toHaveLength(1);
            expect(history[0].request.method).toBe('POST');
        });

        test("links the Patient by the plain id as sent and sends a linking event for the stored Person", async () => {
            const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [patientA]);

            const result = await adminPost(
                request,
                'createPersonToPatientLink',
                { externalPersonId: MISSING_UUID, patientId: `Patient/${patientA.id}` },
                ALL_TENANTS_SCOPE
            );

            expect(result.status).toBe(200);
            const [person] = await (await collectionOf('Person')).find({}).toArray();
            expect(linkFields(person)).toEqual([
                [`Patient/${patientA.id}`, `Patient/${PATIENT_A}`, `Patient/${patientA.id}`]
            ]);
            expect(produceEventAsync.mock.calls.map(([event]) => event)).toEqual([
                { personId: person._uuid, isLinking: true }
            ]);
        });

        test('has written a create AuditEvent for the new Person when it answers', async () => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [patientA]);

            const result = await adminPost(request, 'createPersonToPatientLink', {
                externalPersonId: MISSING_UUID,
                patientId: PATIENT_A
            });

            expect(result.status).toBe(200);
            const [person] = await (await collectionOf('Person')).find({}).toArray();
            expect(summarizeAuditEvents(await readAuditEventsAsync())).toEqual([
                { action: 'C', references: [`Person/${person._uuid}`] }
            ]);
        });

        test("sends a linking event with the new Person's _uuid", async () => {
            const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [patientA]);

            const result = await adminPost(request, 'createPersonToPatientLink', {
                externalPersonId: MISSING_UUID,
                patientId: PATIENT_A
            });

            expect(result.status).toBe(200);
            const [person] = await (await collectionOf('Person')).find({}).toArray();
            expect(produceEventAsync.mock.calls.map(([event]) => event)).toEqual([
                { personId: person._uuid, isLinking: true }
            ]);
        });

        test('is forbidden, and creates nothing, for a caller without create access to the tenant', async () => {
            process.env.ENABLE_SMART_V2_CRUDS_SCOPES = '1';
            const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [patientA]);
            const before = await snapshotAsync();

            const result = await adminPost(
                request,
                'createPersonToPatientLink',
                { externalPersonId: MISSING_UUID, patientId: PATIENT_A },
                TENANT_A_WITHOUT_CREATE_SCOPE
            );

            expectOperationOutcome(result, 403, 'forbidden');
            await expectNothingWrittenAsync({ before, produceEventAsync });
        });

        test("leaves a Person in another tenant with the requested _uuid unchanged and creates a new Person in the caller's tenant", async () => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [personB, patientA]);
            const storedPersonB = await readStoredAsync('Person', PERSON_B);

            const result = await adminPost(request, 'createPersonToPatientLink', {
                externalPersonId: PERSON_B,
                patientId: PATIENT_A
            });

            expect(result.status).toBe(200);
            expect(result.body.message).toBe(
                `Created Person and added link from Person/${PERSON_B} to Patient/${PATIENT_A}`
            );
            expect(await readStoredAsync('Person', PERSON_B)).toEqual(storedPersonB);
            expect(await readHistoryAsync('Person', PERSON_B)).toHaveLength(1);
            const created = await (
                await collectionOf('Person')
            )
                .find({ _uuid: { $ne: PERSON_B } })
                .toArray();
            expect(created).toHaveLength(1);
            expect(created[0]._sourceAssigningAuthority).toBe('tenant-a');
        });
    });

    describe('createPersonToPatientLink with a stored Person the caller can read but not update', () => {
        test("is refused with 403 forbidden and writes nothing, for a caller that may only read the Person's tenant and may write the Patient's tenant", async () => {
            const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [personA, patientB]);
            const before = await snapshotAsync();

            const result = await adminPost(
                request,
                'createPersonToPatientLink',
                { externalPersonId: PERSON_A, patientId: PATIENT_B },
                TENANT_A_READ_TENANT_B_WRITE_SCOPE
            );

            expectOperationOutcome(result, 403, 'forbidden');
            await expectNothingWrittenAsync({ before, produceEventAsync });
        });
    });
});
