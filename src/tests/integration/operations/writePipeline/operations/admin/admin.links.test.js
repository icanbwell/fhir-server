const {
    PERSON_A,
    PERSON_A2,
    PERSON_B,
    PATIENT_A,
    MISSING_UUID,
    TENANT_A_SCOPE,
    ALL_TENANTS_SCOPE,
    TENANT_A_AND_B_WRITE_SCOPE,
    withLinks,
    linkUuids,
    linkFields,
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
    personA,
    personA2,
    personB,
    patientA,
    patientB
} = require('./adminTestSetup');
const {
    commonBeforeEach,
    commonAfterEach,
    getTestContainer
} = require('../../../../common');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

/**
 * Links added to a stored Person whose target the Person.link check of the result validation
 * refuses, because the add doesn't look the target up: a target that is not stored, one in a
 * tenant the caller can't access, and a bare id that more than one resource the caller can access
 * has. Each answers a 400 with the check's issue code and writes nothing.
 */
const personLinkCheckCases = [
    {
        name: 'createPersonToPersonLink to a Person that is not stored',
        operation: 'createPersonToPersonLink',
        stored: [personA],
        body: { bwellPersonId: PERSON_A, externalPersonId: MISSING_UUID },
        scope: TENANT_A_SCOPE,
        code: 'not-found'
    },
    {
        name: 'createPersonToPatientLink to a Patient that is not stored',
        operation: 'createPersonToPatientLink',
        stored: [personA],
        body: { externalPersonId: PERSON_A, patientId: 'admin-missing-patient' },
        scope: TENANT_A_SCOPE,
        code: 'not-found'
    },
    {
        name: 'createPersonToPersonLink to a Person in another tenant',
        operation: 'createPersonToPersonLink',
        stored: [personA, personB],
        body: { bwellPersonId: PERSON_A, externalPersonId: PERSON_B },
        scope: TENANT_A_SCOPE,
        code: 'forbidden'
    },
    {
        name: 'createPersonToPatientLink to a Patient id stored only in another tenant',
        operation: 'createPersonToPatientLink',
        stored: [personA, patientB],
        body: { externalPersonId: PERSON_A, patientId: patientB.id },
        scope: TENANT_A_SCOPE,
        code: 'forbidden'
    },
    {
        name: 'createPersonToPatientLink to a Patient id stored in two tenants the caller can write',
        operation: 'createPersonToPatientLink',
        stored: [personA, patientA, inTenantOf(patientA, personB)],
        body: { externalPersonId: PERSON_A, patientId: patientA.id },
        scope: TENANT_A_AND_B_WRITE_SCOPE,
        code: 'multiple-matches'
    }
];

/**
 * An add and a remove of the same link by the same ids, the plain ids for a caller with access to
 * every tenant and the `_uuid`s for a `tenant-a` caller: the Person, its link as stored after the
 * add, and the manual-link events of the add and the remove.
 */
const addThenRemoveCases = [
    {
        name: 'Person to Patient by plain ids',
        add: 'createPersonToPatientLink',
        remove: 'removePersonToPatientLink',
        stored: [personA, patientA],
        addBody: { externalPersonId: personA.id, patientId: patientA.id },
        removeBody: { personId: personA.id, patientId: patientA.id },
        scope: ALL_TENANTS_SCOPE,
        storedLink: [`Patient/${patientA.id}`, `Patient/${PATIENT_A}`, `Patient/${patientA.id}`],
        removeMessage: `Removed link from Person/${personA.id} to Patient/${patientA.id}`,
        events: [
            { personId: PERSON_A, isLinking: true },
            { personId: PERSON_A, isLinking: false }
        ]
    },
    {
        name: 'Person to Person by plain ids',
        add: 'createPersonToPersonLink',
        remove: 'removePersonToPersonLink',
        stored: [personA, personA2],
        addBody: { bwellPersonId: personA.id, externalPersonId: personA2.id },
        removeBody: { bwellPersonId: personA.id, externalPersonId: personA2.id },
        scope: ALL_TENANTS_SCOPE,
        storedLink: [`Person/${personA2.id}`, `Person/${PERSON_A2}`, `Person/${personA2.id}`],
        removeMessage: `Removed link from Person/${personA.id} to Person/${personA2.id}`,
        events: []
    },
    {
        name: 'Person to Patient by _uuids',
        add: 'createPersonToPatientLink',
        remove: 'removePersonToPatientLink',
        stored: [personA, patientA],
        addBody: { externalPersonId: PERSON_A, patientId: PATIENT_A },
        removeBody: { personId: PERSON_A, patientId: PATIENT_A },
        scope: TENANT_A_SCOPE,
        storedLink: [`Patient/${PATIENT_A}`, `Patient/${PATIENT_A}`, `Patient/${PATIENT_A}`],
        removeMessage: `Removed link from Person/${PERSON_A} to Patient/${PATIENT_A}`,
        events: [
            { personId: PERSON_A, isLinking: true },
            { personId: PERSON_A, isLinking: false }
        ]
    },
    {
        name: 'Person to Person by _uuids',
        add: 'createPersonToPersonLink',
        remove: 'removePersonToPersonLink',
        stored: [personA, personA2],
        addBody: { bwellPersonId: PERSON_A, externalPersonId: PERSON_A2 },
        removeBody: { bwellPersonId: PERSON_A, externalPersonId: PERSON_A2 },
        scope: TENANT_A_SCOPE,
        storedLink: [`Person/${PERSON_A2}`, `Person/${PERSON_A2}`, `Person/${PERSON_A2}`],
        removeMessage: `Removed link from Person/${PERSON_A} to Person/${PERSON_A2}`,
        events: []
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

    describe('links added to a stored Person by the id as sent', () => {
        test.each(addThenRemoveCases)(
            '$name: the add stores the link as sent and the remove by the same ids removes it',
            async ({ add, remove, stored, addBody, removeBody, scope, storedLink, removeMessage, events }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);

                const added = await adminPost(request, add, addBody, scope);
                const afterAdd = await readStoredAsync('Person', PERSON_A);
                const removed = await adminPost(request, remove, removeBody, scope);

                expect(added.status).toBe(200);
                expect(linkFields(afterAdd)).toEqual([storedLink]);
                expect(removed.status).toBe(200);
                expect(removed.body.message).toBe(removeMessage);
                const afterRemove = await readStoredAsync('Person', PERSON_A);
                expect(afterRemove.link ?? []).toEqual([]);
                expect(afterRemove.meta.versionId).toBe('3');
                const history = await readHistoryAsync('Person', PERSON_A);
                expect(history.map((row) => row.resource.meta.versionId)).toEqual(['1', '2', '3']);
                expect(produceEventAsync.mock.calls.map(([event]) => event)).toEqual(events);
            }
        );

        test.each([
            {
                operation: 'createPersonToPatientLink',
                stored: [personA, patientA],
                body: { externalPersonId: personA.id, patientId: patientA.id },
                message: `Link already exists from Person/${personA.id} to Patient/${patientA.id}`
            },
            {
                operation: 'createPersonToPersonLink',
                stored: [personA, personA2],
                body: { bwellPersonId: personA.id, externalPersonId: personA2.id },
                message: `Link already exists from ${personA.id} to ${personA2.id}`
            }
        ])(
            '$operation repeated with the same plain id answers today\'s no-op body and writes nothing',
            async ({ operation, stored, body, message }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                expect((await adminPost(request, operation, body, ALL_TENANTS_SCOPE)).status).toBe(200);
                produceEventAsync.mockClear();
                const { auditLogger, mongoDatabaseManager } = getTestContainer();
                await auditLogger.flushAsync();
                await (await mongoDatabaseManager.getAuditDbAsync())
                    .collection('AuditEvent_4_0_0')
                    .deleteMany({});
                const before = await snapshotAsync();

                const repeated = await adminPost(request, operation, body, ALL_TENANTS_SCOPE);

                expect(repeated.status).toBe(200);
                expect(repeated.body.message).toBe(message);
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test.each([
            {
                name: 'the link was stored as sent with an authority',
                links: [`Patient/${patientA.id}|tenant-a`],
                body: { personId: personA.id, patientId: `${patientA.id}|tenant-a` }
            },
            {
                name: 'the link was stored by _uuid',
                links: [`Patient/${PATIENT_A}`],
                body: { personId: personA.id, patientId: PATIENT_A }
            }
        ])('removePersonToPatientLink removes a link when $name and the same text is sent', async ({ links, body }) => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [withLinks(personA, links), patientA]);

            const result = await adminPost(request, 'removePersonToPatientLink', body);

            expect(result.status).toBe(200);
            expect(result.body.message).toMatch(/^Removed link/);
            expect((await readStoredAsync('Person', PERSON_A)).link ?? []).toEqual([]);
        });

        test.each(personLinkCheckCases)(
            '$name is refused by the Person.link check with 400 $code and writes nothing',
            async ({ operation, stored, body, scope, code }) => {
                const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
                await storeAsync(request, stored);
                const before = await snapshotAsync();

                const result = await adminPost(request, operation, body, scope);

                expectOperationOutcome(result, 400, code);
                expect(result.body.issue[0].details.text).toMatch(/^Person\.link target /);
                await expectNothingWrittenAsync({ before, produceEventAsync });
            }
        );

        test('a caller with access to every tenant skips the Person.link check: a bare Patient id stored in two tenants is linked as sent, and preSave names it in the Person\'s tenant', async () => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [personA, patientA, inTenantOf(patientA, personB)]);

            const result = await adminPost(
                request,
                'createPersonToPatientLink',
                { externalPersonId: PERSON_A, patientId: patientA.id },
                ALL_TENANTS_SCOPE
            );

            expect(result.status).toBe(200);
            expect(linkFields(await readStoredAsync('Person', PERSON_A))).toEqual([
                [`Patient/${patientA.id}`, `Patient/${PATIENT_A}`, `Patient/${patientA.id}`]
            ]);
        });

        test('a created Person for a Patient id stored in two tenants the caller can read answers 400 invalid asking for the _uuid and writes nothing', async () => {
            const { request, produceEventAsync } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [patientA, inTenantOf(patientA, personB)]);
            const before = await snapshotAsync();

            const result = await adminPost(
                request,
                'createPersonToPatientLink',
                { externalPersonId: MISSING_UUID, patientId: patientA.id },
                ALL_TENANTS_SCOPE
            );

            expectOperationOutcome(result, 400, 'invalid');
            expect(result.body.issue[0].details.text).toBe(
                'The id matches more than one Patient; pass the _uuid'
            );
            await expectNothingWrittenAsync({ before, produceEventAsync });
        });
    });

    describe('concurrency', () => {
        /**
         * Checks that Person A was written once: history versions 1 and 2 only, and one update
         * AuditEvent, because the losing request writes nothing.
         */
        const expectOneWriteOfPersonAAsync = async () => {
            await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({
                timeoutInSeconds: 20
            });
            const history = await readHistoryAsync('Person', PERSON_A);
            expect(history.map((row) => row.resource.meta.versionId)).toEqual(['1', '2']);
            expect(summarizeAuditEvents(await readAuditEventsAsync())).toEqual([
                { action: 'U', references: [`Person/${PERSON_A}`] }
            ]);
        };

        test('two concurrent adds of the same Person link leave one link and both succeed', async () => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [personA, personA2]);
            const body = { bwellPersonId: PERSON_A, externalPersonId: PERSON_A2 };

            const results = await Promise.all([
                adminPost(request, 'createPersonToPersonLink', body),
                adminPost(request, 'createPersonToPersonLink', body)
            ]);

            expect(results.map((result) => result.status)).toEqual([200, 200]);
            expect(linkUuids(await readStoredAsync('Person', PERSON_A))).toEqual([
                `Person/${PERSON_A2}`
            ]);
            await expectOneWriteOfPersonAAsync();
        });

        test('two concurrent removes of the same Person link leave none and both succeed', async () => {
            const { request } = await createRequestWithEventSpyAsync();
            await storeAsync(request, [withLinks(personA, [`Person/${PERSON_A2}`]), personA2]);
            const body = { bwellPersonId: PERSON_A, externalPersonId: PERSON_A2 };

            const results = await Promise.all([
                adminPost(request, 'removePersonToPersonLink', body),
                adminPost(request, 'removePersonToPersonLink', body)
            ]);

            expect(results.map((result) => result.status)).toEqual([200, 200]);
            expect(linkUuids(await readStoredAsync('Person', PERSON_A))).toEqual([]);
            await expectOneWriteOfPersonAAsync();
        });
    });
});
