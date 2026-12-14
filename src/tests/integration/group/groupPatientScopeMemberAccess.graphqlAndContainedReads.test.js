/**
 * Group under a patient-scoped token: reads through GraphQL and from a Group in a List's contained. Shared helpers and constants
 * are in groupPatientScopeMemberAccessHelpers.js.
 */
const { describe, test, beforeEach, afterEach, expect } = require('@jest/globals');
const { getHeaders, getCustomGraphQLHeaders } = require('../common');
const {
    OWN_PATIENT_REFERENCE,
    OTHER_PATIENT_REFERENCE,
    OWN_MEMBER,
    OTHER_MEMBER,
    PRACTITIONER_MEMBER,
    META,
    patientPayload,
    GRAPHQL_VERSIONS,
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
        GROUP_REGIMES,
        memberReferencesOf,
        expectNoRoster,
        graphqlGroup,
        OWN_PATIENT_ID
    } = harness;

    describe('reads return the Group without member or quantity', () => {
        describe.each(GRAPHQL_VERSIONS)('$name', (version) => {
            test.each(GROUP_REGIMES)('Group.member of an $regime Group', async ({ createGroup }) => {
                await seedPersonAndPatients();
                const groupId = await createGroup([OWN_MEMBER, OTHER_MEMBER]);

                const { starts, quantity } = await graphqlGroup(version, groupId, getCustomGraphQLHeaders(patientPayload));

                expect(starts).toEqual([]);
                expect(quantity ?? undefined).toBeUndefined();
            });
        });

        /** A List about the caller's Patient whose contained Group lists the caller and others. */
        async function createListWithContainedGroup() {
            const resp = await request
                .post('/4_0_0/List')
                .send({
                    resourceType: 'List',
                    status: 'current',
                    mode: 'snapshot',
                    meta: META,
                    subject: { reference: OWN_PATIENT_REFERENCE },
                    contained: [
                        {
                            resourceType: 'Group',
                            id: 'contained-group',
                            type: 'person',
                            actual: true,
                            quantity: 3,
                            member: [OWN_MEMBER, OTHER_MEMBER, PRACTITIONER_MEMBER]
                        }
                    ],
                    entry: [{ item: { reference: '#contained-group' } }]
                })
                .set(getHeaders());
            expect(resp).toHaveStatusCode(201);
            await waitForPostRequestTasks();
            return resp.body.id;
        }

        /** The List in a response body, whether a resource or a bundle. */
        function listFromBody(body, listId) {
            if (body.resourceType === 'List') {
                return body;
            }
            return (body.entry || []).map((e) => e.resource).find((r) => r.resourceType === 'List' && r.id === listId);
        }

        test.each([
            { name: 'read', path: (listId) => `/4_0_0/List/${listId}` },
            { name: 'search by _id', path: (listId) => `/4_0_0/List?_id=${listId}&_bundle=1` },
            { name: 'Patient $everything?_type=List', path: () => `/4_0_0/Patient/${OWN_PATIENT_ID}/$everything?_type=List` }
        ])('$name of a List removes the roster of the Group in its contained', async ({ path }) => {
            await seedPersonAndPatients();
            const listId = await createListWithContainedGroup();

            const resp = await request.get(path(listId)).set(patientHeaders());

            expect(resp).toHaveStatusCode(200);
            const list = listFromBody(JSON.parse(resp.text), listId);
            expect(list).toBeDefined();
            const group = list.contained.find((r) => r.resourceType === 'Group');
            expectNoRoster(group);
            expect(group.id).toBe('contained-group');
        });

        test('a user token reads the full roster of a Group in a List\'s contained', async () => {
            await seedPersonAndPatients();
            const listId = await createListWithContainedGroup();

            const resp = await request.get(`/4_0_0/List/${listId}`).set(getHeaders());

            expect(resp).toHaveStatusCode(200);
            const group = JSON.parse(resp.text).contained.find((r) => r.resourceType === 'Group');
            expect(memberReferencesOf(group)).toEqual(
                [OWN_PATIENT_REFERENCE, OTHER_PATIENT_REFERENCE, PRACTITIONER_MEMBER.entity.reference].sort()
            );
            expect(group.quantity).toBe(3);
        });
    });
});
