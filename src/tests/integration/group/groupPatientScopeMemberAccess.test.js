/**
 * Group under a patient-scoped token
 *
 * Group is patient-filterable on member.entity.reference, so a token with a patient/ scope finds
 * only the Groups that list one of its patients; GroupMemberQueryRewriter widens that filter to
 * extended Groups, whose roster lives in GroupMember_4_0_0. These tests pin what such a token gets:
 *
 * - Reads: the Group comes back with no member and no quantity. Covered on read, search, _elements,
 *   $graph and GraphQL v1/v2, for embedded and extended Groups, and for a Group held in another
 *   resource's contained, including on $everything (which does not return Group itself).
 * - Writes: create, update, patch, delete and $merge of a Group are refused, and the stored Group
 *   is unchanged.
 * - Guards: a Group without the patient is not found, user tokens keep the full roster, the stored
 *   Group is not changed by a read, and vread/_history refuse patient scopes.
 *
 * Members carry a distinct period.start so GraphQL assertions don't need the referenced Patient
 * to resolve.
 */
const { describe, test, beforeEach, afterEach, expect } = require('@jest/globals');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getTestContainer,
    getHeaders,
    getHeadersJsonPatch,
    getHeadersWithCustomPayload,
    getCustomGraphQLHeaders,
    mockHttpContext
} = require('../common');
const { MONGO_GROUP_EXTENDED_FIELD } = require('../../../utils/mongoGroupExtendedTag');

const GROUP_COLLECTION_NAME = 'Group_4_0_0';
const WRITE_REFUSED = 'Write not allowed for Group using patient scope';

const PERSON_UUID = '5303864a-ac61-40ca-ad27-8f353e25d7a1';
const OWN_PATIENT_REFERENCE = 'Patient/d47ad540-8ef8-4cef-ba63-16429b05f1de';
const OTHER_PATIENT_REFERENCE = 'Patient/eed5c6f2-768b-4dc5-9cd0-e869b747f2dc';
const OWN_MEMBER = { entity: { reference: OWN_PATIENT_REFERENCE }, period: { start: '2001' } };
const OTHER_MEMBER = { entity: { reference: OTHER_PATIENT_REFERENCE }, period: { start: '2002' } };
const PROXY_PATIENT_REFERENCE = `Patient/person.${PERSON_UUID}`;
const PROXY_MEMBER = { entity: { reference: PROXY_PATIENT_REFERENCE }, period: { start: '2006' } };
const PRACTITIONER_MEMBER = {
    entity: { reference: 'Practitioner/6f7a8b9c-0d1e-4f2a-8b3c-4d5e6f7a8b9c' },
    period: { start: '2005' }
};

const SECURITY = [
    { system: 'https://www.icanbwell.com/owner', code: 'test-owner' },
    { system: 'https://www.icanbwell.com/access', code: 'test-access' }
];
const META = { source: 'http://test-system.com/Group', security: SECURITY };

const patientPayload = {
    scope: 'patient/*.* user/*.* access/*.*',
    username: 'test',
    client_id: 'client',
    clientFhirPersonId: PERSON_UUID,
    clientFhirPatientId: 'clientFhirPatient',
    bwellFhirPersonId: PERSON_UUID,
    bwellFhirPatientId: 'bwellFhirPatient',
    token_use: 'access'
};

const GRAPHQL_VERSIONS = [
    {
        name: 'GraphQL v1',
        endpoint: '/$graphql',
        field: 'group',
        idArg: (id) => `id: ["${id}"]`
    },
    {
        name: 'GraphQL v2',
        endpoint: '/4_0_0/$graphqlv2',
        field: 'groups',
        idArg: (id) => `id: { value: "${id}" }`
    }
];

describe('Group under a patient-scoped token', () => {
    let request;
    let requestId;
    let originalEnableExtendedGroup;

    beforeEach(async () => {
        originalEnableExtendedGroup = process.env.ENABLE_EXTENDED_GROUP;
        process.env.ENABLE_EXTENDED_GROUP = '1';
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createTestRequest();
    });

    afterEach(async () => {
        await commonAfterEach();
        process.env.ENABLE_EXTENDED_GROUP = originalEnableExtendedGroup;
    });

    const patientHeaders = () => getHeadersWithCustomPayload(patientPayload);

    async function waitForPostRequestTasks() {
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId });
    }

    /** Person linked to the token's own Patient, plus a Patient the token is not linked to. */
    async function seedPersonAndPatients() {
        const resp = await request
            .post('/4_0_0/Person/1/$merge')
            .send([
                {
                    resourceType: 'Person',
                    id: PERSON_UUID,
                    meta: META,
                    link: [{ target: { reference: OWN_PATIENT_REFERENCE } }]
                },
                ...[OWN_PATIENT_REFERENCE, OTHER_PATIENT_REFERENCE].map((reference) => (
                    { resourceType: 'Patient', id: reference.split('/')[1], meta: META }
                ))
            ])
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        await waitForPostRequestTasks();
    }

    async function createEmbeddedGroup(members) {
        const resp = await request
            .post('/4_0_0/Group')
            .send({
                resourceType: 'Group',
                type: 'person',
                actual: true,
                name: 'roster',
                meta: META,
                quantity: members.length,
                member: members
            })
            .set(getHeaders());
        expect(resp).toHaveStatusCode(201);
        await waitForPostRequestTasks();
        return resp.body.id;
    }

    /** Creates a Group, marks it extended (raw write, as promotion does), then adds members by PATCH. */
    async function createExtendedGroup(members) {
        const resp = await request
            .post('/4_0_0/Group')
            .send({ resourceType: 'Group', type: 'person', actual: true, meta: META, quantity: members.length })
            .set(getHeaders());
        expect(resp).toHaveStatusCode(201);
        await waitForPostRequestTasks();
        const groupId = resp.body.id;

        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        await db.collection(GROUP_COLLECTION_NAME).updateOne(
            { id: groupId },
            { $set: { [MONGO_GROUP_EXTENDED_FIELD]: true } }
        );

        const patchResp = await request
            .patch(`/4_0_0/Group/${groupId}`)
            .send(members.map((value) => ({ op: 'add', path: '/member/-', value })))
            .set(getHeadersJsonPatch());
        expect(patchResp).toHaveStatusCode(200);
        await waitForPostRequestTasks();
        return groupId;
    }

    const GROUP_REGIMES = [
        { regime: 'embedded', createGroup: createEmbeddedGroup },
        { regime: 'extended', createGroup: createExtendedGroup }
    ];

    async function readGroup(groupId, headers) {
        return await request.get(`/4_0_0/Group/${groupId}`).set(headers);
    }

    function memberReferencesOf(resource) {
        return (resource.member || []).map((m) => m.entity.reference).sort();
    }

    function expectNoRoster(group) {
        expect(group).toBeDefined();
        expect(group.member).toBeUndefined();
        expect(group.quantity).toBeUndefined();
    }

    async function graphqlGroup(version, groupId, headers) {
        const resp = await request
            .post(version.endpoint)
            .send({
                operationName: null,
                variables: {},
                query: `query { ${version.field}(${version.idArg(groupId)}) { entry { resource { id quantity member { period { start } } } } } }`
            })
            .set(headers);
        expect(resp).toHaveStatusCode(200);
        expect(resp.body.errors).toBeUndefined();
        const [entry] = resp.body.data[version.field].entry;
        expect(entry.resource.id).toBe(groupId);
        return {
            starts: (entry.resource.member || []).map((m) => m.period.start).sort(),
            quantity: entry.resource.quantity
        };
    }

    /** The Group in a bundle, as an entry or inside an entry's contained. */
    function groupFromBundle(bundle, groupId) {
        return (bundle.entry || [])
            .flatMap((e) => [e.resource, ...(e.resource.contained || [])])
            .find((r) => r.resourceType === 'Group' && r.id === groupId);
    }

    const GROUP_GRAPH_DEFINITION = {
        resourceType: 'GraphDefinition',
        id: 'patient-groups',
        name: 'patient_groups',
        status: 'active',
        start: 'Patient',
        link: [{ target: [{ type: 'Group', params: 'member={ref}' }] }]
    };

    const OWN_PATIENT_ID = OWN_PATIENT_REFERENCE.split('/')[1];

    /** Every REST path that returns an embedded Group to the caller, as { name, fetchGroup }. */
    const REST_PATHS = [
        {
            name: 'read',
            fetchGroup: async (groupId, headers) => {
                const resp = await readGroup(groupId, headers);
                expect(resp).toHaveStatusCode(200);
                return JSON.parse(resp.text);
            }
        },
        {
            name: 'search by _id',
            fetchGroup: async (groupId, headers) => {
                const resp = await request.get(`/4_0_0/Group?_id=${groupId}&_bundle=1`).set(headers);
                expect(resp).toHaveStatusCode(200);
                return groupFromBundle(JSON.parse(resp.text), groupId);
            }
        },
        {
            name: 'search with _elements=id,member,quantity',
            fetchGroup: async (groupId, headers) => {
                const resp = await request
                    .get(`/4_0_0/Group?_id=${groupId}&_elements=id,member,quantity&_bundle=1`)
                    .set(headers);
                expect(resp).toHaveStatusCode(200);
                return groupFromBundle(JSON.parse(resp.text), groupId);
            }
        },
        ...[false, true].map((contained) => ({
            name: `Patient $graph with a link to Group, contained=${contained}`,
            fetchGroup: async (groupId, headers) => {
                const resp = await request
                    .post(`/4_0_0/Patient/$graph?id=${OWN_PATIENT_ID}&contained=${contained}`)
                    .send(GROUP_GRAPH_DEFINITION)
                    .set(headers);
                expect(resp).toHaveStatusCode(200);
                return groupFromBundle(JSON.parse(resp.text), groupId);
            }
        }))
    ];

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
