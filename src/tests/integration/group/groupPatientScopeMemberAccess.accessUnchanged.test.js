/**
 * Group under a patient-scoped token: access that must not change. Shared helpers and constants
 * are in groupPatientScopeMemberAccessHelpers.js.
 */
const { describe, test, beforeEach, afterEach, expect } = require('@jest/globals');
const { getTestContainer, getHeaders } = require('../common');
const {
    GROUP_COLLECTION_NAME,
    OWN_PATIENT_REFERENCE,
    OTHER_PATIENT_REFERENCE,
    OWN_MEMBER,
    OTHER_MEMBER,
    PRACTITIONER_MEMBER,
    createHarness
} = require('./groupPatientScopeMemberAccessHelpers');

describe('Group under a patient-scoped token', () => {
    const harness = createHarness();
    let request;

    beforeEach(async () => {
        request = await harness.setUp();
    });

    afterEach(async () => {
        await harness.tearDown();
    });

    const {
        patientHeaders,
        waitForPostRequestTasks,
        seedPersonAndPatients,
        createEmbeddedGroup,
        GROUP_REGIMES,
        readGroup,
        memberReferencesOf,
        REST_PATHS
    } = harness;

    describe('access that must not change', () => {
        test.each(GROUP_REGIMES)('a patient token does not find an $regime Group that lists only another patient', async ({ createGroup }) => {
            await seedPersonAndPatients();
            const groupId = await createGroup([OTHER_MEMBER]);

            const resp = await readGroup(groupId, patientHeaders());

            expect(resp).toHaveStatusCode(404);
        });

        test.each(GROUP_REGIMES)('a user token reads the full roster of an $regime Group', async ({ createGroup }) => {
            await seedPersonAndPatients();
            const groupId = await createGroup([OWN_MEMBER, OTHER_MEMBER]);

            const resp = await readGroup(groupId, getHeaders());

            expect(resp).toHaveStatusCode(200);
            expect(memberReferencesOf(JSON.parse(resp.text))).toEqual(
                [OWN_PATIENT_REFERENCE, OTHER_PATIENT_REFERENCE]
            );
        });

        test.each(REST_PATHS)('a user token gets the full roster on $name', async ({ fetchGroup }) => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER, PRACTITIONER_MEMBER]);

            const group = await fetchGroup(groupId, getHeaders());

            expect(group).toBeDefined();
            expect(memberReferencesOf(group)).toEqual(
                [OWN_PATIENT_REFERENCE, OTHER_PATIENT_REFERENCE, PRACTITIONER_MEMBER.entity.reference].sort()
            );
            expect(group.quantity).toBe(3);
        });

        test('a patient-scoped read does not change the stored Group', async () => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER, PRACTITIONER_MEMBER]);

            for (const { fetchGroup } of REST_PATHS) {
                await fetchGroup(groupId, patientHeaders());
            }
            await waitForPostRequestTasks();

            const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
            const stored = await db.collection(GROUP_COLLECTION_NAME).findOne({ id: groupId });
            expect(stored.member).toHaveLength(3);
            expect(stored.quantity).toBe(3);
        });

        test.each([
            ['vread', (groupId) => `/4_0_0/Group/${groupId}/_history/1`],
            ['instance history', (groupId) => `/4_0_0/Group/${groupId}/_history`],
            ['type history', () => '/4_0_0/Group/_history']
        ])('%s is refused for a patient token', async (_label, urlOf) => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER]);

            const resp = await request.get(urlOf(groupId)).set(patientHeaders());

            expect(resp).toHaveStatusCode(403);
        });
    });
});
