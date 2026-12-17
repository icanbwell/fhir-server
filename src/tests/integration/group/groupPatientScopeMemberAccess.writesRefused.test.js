/**
 * Group under a patient-scoped token: writes that a patient token is refused. Shared helpers and constants
 * are in groupPatientScopeMemberAccessHelpers.js.
 */
const { describe, test, beforeEach, afterEach, expect } = require('@jest/globals');
const { getHeaders } = require('../common');
const {
    WRITE_REFUSED,
    OWN_PATIENT_REFERENCE,
    OTHER_PATIENT_REFERENCE,
    OWN_MEMBER,
    OTHER_MEMBER,
    META,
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
        createExtendedGroup,
        readGroup,
        memberReferencesOf
    } = harness;

    describe('writes are refused for a patient token', () => {
        const ADDED_MEMBER = { entity: { reference: 'Patient/2f3a4b5c-6d7e-4f8a-9b0c-1d2e3f4a5b6c' } };

        /** Each write as { name, send(groupId) }, against a Group that lists the caller. */
        const WRITES = [
            {
                name: 'create',
                send: () => request
                    .post('/4_0_0/Group')
                    .send({ resourceType: 'Group', type: 'person', actual: true, meta: META, member: [OWN_MEMBER] })
                    .set(patientHeaders())
            },
            {
                name: 'update',
                send: (groupId) => request
                    .put(`/4_0_0/Group/${groupId}`)
                    .send({
                        resourceType: 'Group',
                        id: groupId,
                        type: 'person',
                        actual: true,
                        name: 'renamed',
                        meta: META,
                        member: [OWN_MEMBER, OTHER_MEMBER]
                    })
                    .set(patientHeaders())
            },
            {
                name: 'patch',
                send: (groupId) => request
                    .patch(`/4_0_0/Group/${groupId}`)
                    .send([{ op: 'add', path: '/member/-', value: ADDED_MEMBER }])
                    .set({ ...patientHeaders(), 'Content-Type': 'application/json-patch+json' })
            },
            {
                name: 'delete',
                send: (groupId) => request.delete(`/4_0_0/Group/${groupId}`).set(patientHeaders())
            }
        ];

        async function expectStoredGroupUnchanged(groupId) {
            const resp = await readGroup(groupId, getHeaders());
            expect(resp).toHaveStatusCode(200);
            const group = JSON.parse(resp.text);
            expect(group.name).toBe('roster');
            expect(group.meta.versionId).toBe('1');
            expect(memberReferencesOf(group)).toEqual([OWN_PATIENT_REFERENCE, OTHER_PATIENT_REFERENCE]);
        }

        test.each(WRITES)('$name is refused with 403', async ({ send }) => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER]);

            const resp = await send(groupId);
            await waitForPostRequestTasks();

            expect(resp).toHaveStatusCode(403);
            expect(resp.body.issue[0].code).toBe('forbidden');
            expect(resp.body.issue[0].diagnostics).toContain(WRITE_REFUSED);
            await expectStoredGroupUnchanged(groupId);
            const all = await request.get('/4_0_0/Group?_bundle=1').set(getHeaders());
            expect(all).toHaveResourceCount(1);
        });

        test('$merge refuses the Group entry', async () => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER]);

            const resp = await request
                .post('/4_0_0/Group/$merge')
                .send({
                    resourceType: 'Group',
                    id: groupId,
                    type: 'person',
                    actual: true,
                    meta: META,
                    member: [OWN_MEMBER, ADDED_MEMBER]
                })
                .set(patientHeaders());
            await waitForPostRequestTasks();

            expect(resp).toHaveMergeResponse({
                created: false,
                updated: false,
                issue: expect.objectContaining({
                    code: 'forbidden',
                    diagnostics: expect.stringContaining(WRITE_REFUSED)
                })
            });
            await expectStoredGroupUnchanged(groupId);
        });

        test('a patch to an extended Group is refused and its roster is unchanged', async () => {
            await seedPersonAndPatients();
            const groupId = await createExtendedGroup([OWN_MEMBER, OTHER_MEMBER]);

            const resp = await request
                .patch(`/4_0_0/Group/${groupId}`)
                .send([{ op: 'add', path: '/member/-', value: ADDED_MEMBER }])
                .set({ ...patientHeaders(), 'Content-Type': 'application/json-patch+json' });
            await waitForPostRequestTasks();

            expect(resp).toHaveStatusCode(403);
            const readResp = await readGroup(groupId, getHeaders());
            expect(memberReferencesOf(JSON.parse(readResp.text))).toEqual(
                [OWN_PATIENT_REFERENCE, OTHER_PATIENT_REFERENCE]
            );
        });
    });
});
