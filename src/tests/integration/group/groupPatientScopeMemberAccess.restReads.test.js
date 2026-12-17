/**
 * Group under a patient-scoped token: reads over REST paths and for both Group regimes. Shared helpers and constants
 * are in groupPatientScopeMemberAccessHelpers.js.
 */
const { describe, test, beforeEach, afterEach, expect } = require('@jest/globals');
const {
    OWN_MEMBER,
    OTHER_MEMBER,
    PROXY_MEMBER,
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
        seedPersonAndPatients,
        createEmbeddedGroup,
        GROUP_REGIMES,
        readGroup,
        expectNoRoster,
        groupFromBundle,
        REST_PATHS
    } = harness;

    describe('reads return the Group without member or quantity', () => {
        test.each(REST_PATHS)('$name of an embedded Group', async ({ fetchGroup }) => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER, PRACTITIONER_MEMBER]);

            const group = await fetchGroup(groupId, patientHeaders());

            expectNoRoster(group);
            expect(group.id).toBe(groupId);
        });

        test.each(GROUP_REGIMES)('read and search of an $regime Group', async ({ createGroup }) => {
            await seedPersonAndPatients();
            const groupId = await createGroup([OWN_MEMBER, OTHER_MEMBER]);

            const readResp = await readGroup(groupId, patientHeaders());
            const searchResp = await request.get(`/4_0_0/Group?_id=${groupId}&_bundle=1`).set(patientHeaders());

            expect(readResp).toHaveStatusCode(200);
            expectNoRoster(JSON.parse(readResp.text));
            expect(searchResp).toHaveStatusCode(200);
            expectNoRoster(groupFromBundle(JSON.parse(searchResp.text), groupId));
        });

        test('a Group that lists the caller through a proxy patient member is found, without its roster', async () => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([PROXY_MEMBER, OTHER_MEMBER]);

            const resp = await readGroup(groupId, patientHeaders());

            expect(resp).toHaveStatusCode(200);
            expectNoRoster(JSON.parse(resp.text));
        });
    });
});
