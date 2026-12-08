/**
 * Group.member under a patient-scoped token
 *
 * Group is patient-filterable on member.entity.reference, so a patient-scoped token finds only the
 * Groups that list one of its patients; GroupMemberQueryRewriter widens that filter to extended
 * Groups, whose roster lives in GroupMember_4_0_0. These tests pin what such a token gets back:
 *
 * - Reads: the token sees only its own patients' member entries, and Group.quantity is the count of
 *   those entries (removed when no member array is returned). Covered on read, search, _elements,
 *   $everything, $graph and GraphQL v1/v2, for embedded and extended Groups.
 * - Guards: a Group without the patient is not found, user tokens keep the full roster, the stored
 *   Group is not changed by a filtered read, and vread/_history refuse patient scopes.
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

const PERSON_UUID = '5303864a-ac61-40ca-ad27-8f353e25d7a1';
const OWN_PATIENT_REFERENCE = 'Patient/d47ad540-8ef8-4cef-ba63-16429b05f1de';
const OTHER_PATIENT_REFERENCE = 'Patient/eed5c6f2-768b-4dc5-9cd0-e869b747f2dc';
const OWN_MEMBER = { entity: { reference: OWN_PATIENT_REFERENCE }, period: { start: '2001' } };
const OTHER_MEMBER = { entity: { reference: OTHER_PATIENT_REFERENCE }, period: { start: '2002' } };
const OWN_PATIENT_2_REFERENCE = 'Patient/9b1f2c3d-4e5a-4b6c-8d7e-0f1a2b3c4d5e';
const OWN_MEMBER_2 = { entity: { reference: OWN_PATIENT_2_REFERENCE }, period: { start: '2003' } };
const OTHER_TENANT_PATIENT_REFERENCE = 'Patient/3c4d5e6f-7a8b-4c9d-8e0f-1a2b3c4d5e6f';
const OTHER_TENANT_MEMBER = { entity: { reference: OTHER_TENANT_PATIENT_REFERENCE }, period: { start: '2004' } };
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
const OTHER_TENANT_META = {
    source: 'http://test-system.com/Patient',
    security: [
        { system: 'https://www.icanbwell.com/owner', code: 'other-owner' },
        { system: 'https://www.icanbwell.com/access', code: 'other-access' }
    ]
};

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

describe('Group.member under a patient-scoped token', () => {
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
    const patientJsonPatchHeaders = () => ({
        ...getHeadersWithCustomPayload(patientPayload),
        'Content-Type': 'application/json-patch+json'
    });

    async function waitForPostRequestTasks() {
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId });
    }

    /**
     * Person linked to the token's own Patient(s), plus Patients the token is not linked to: one in
     * the same tenant and one owned by another tenant.
     */
    async function seedPersonAndPatients({ linked = [OWN_PATIENT_REFERENCE] } = {}) {
        const resp = await request
            .post('/4_0_0/Person/1/$merge')
            .send([
                {
                    resourceType: 'Person',
                    id: PERSON_UUID,
                    meta: META,
                    link: linked.map((reference) => ({ target: { reference } }))
                },
                ...[OWN_PATIENT_REFERENCE, OWN_PATIENT_2_REFERENCE, OTHER_PATIENT_REFERENCE].map((reference) => (
                    { resourceType: 'Patient', id: reference.split('/')[1], meta: META }
                )),
                { resourceType: 'Patient', id: OTHER_TENANT_PATIENT_REFERENCE.split('/')[1], meta: OTHER_TENANT_META }
            ])
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        await waitForPostRequestTasks();
    }

    async function createEmbeddedGroup(members) {
        const resp = await request
            .post('/4_0_0/Group')
            .send({
                resourceType: 'Group', type: 'person', actual: true, meta: META, quantity: members.length, member: members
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

    // quantity: embedded Groups return the count of the caller's entries; an extended Group has no
    // member array on the resource, so its quantity is removed for a patient-scoped caller
    const GROUP_REGIMES = [
        { regime: 'embedded', createGroup: createEmbeddedGroup, patientQuantity: 1 },
        { regime: 'extended', createGroup: createExtendedGroup, patientQuantity: undefined }
    ];

    async function readGroup(groupId, headers) {
        return await request.get(`/4_0_0/Group/${groupId}`).set(headers);
    }

    function memberReferencesOf(resource) {
        return (resource.member || []).map((m) => m.entity.reference).sort();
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
        {
            name: 'Patient $everything?_type=Group',
            fetchGroup: async (groupId, headers) => {
                const resp = await request.get(`/4_0_0/Patient/${OWN_PATIENT_ID}/$everything?_type=Group`).set(headers);
                expect(resp).toHaveStatusCode(200);
                return groupFromBundle(JSON.parse(resp.text), groupId);
            }
        },
        {
            name: 'Person $everything?_type=Group',
            fetchGroup: async (groupId, headers) => {
                const resp = await request.get(`/4_0_0/Person/${PERSON_UUID}/$everything?_type=Group`).set(headers);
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

    describe('reads return only the patient\'s own member entries', () => {
        test.each(REST_PATHS)('$name of an embedded Group', async ({ fetchGroup }) => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER, PRACTITIONER_MEMBER]);

            const group = await fetchGroup(groupId, patientHeaders());

            expect(group).toBeDefined();
            expect(memberReferencesOf(group)).toEqual([OWN_PATIENT_REFERENCE]);
            expect(group.quantity).toBe(1);
        });

        test.each(GROUP_REGIMES)('read of an $regime Group', async ({ createGroup, patientQuantity }) => {
            await seedPersonAndPatients();
            const groupId = await createGroup([OWN_MEMBER, OTHER_MEMBER]);

            const resp = await readGroup(groupId, patientHeaders());

            expect(resp).toHaveStatusCode(200);
            const group = JSON.parse(resp.text);
            expect(memberReferencesOf(group)).toEqual([OWN_PATIENT_REFERENCE]);
            expect(group.quantity).toBe(patientQuantity);
        });

        test('a proxy patient member (Patient/person.<person>) belongs to the caller', async () => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([PROXY_MEMBER, OTHER_MEMBER]);

            const resp = await readGroup(groupId, patientHeaders());

            expect(resp).toHaveStatusCode(200);
            const group = JSON.parse(resp.text);
            expect(memberReferencesOf(group)).toEqual([PROXY_PATIENT_REFERENCE]);
            expect(group.quantity).toBe(1);
        });

        test('search with _elements=id,quantity returns neither member nor quantity', async () => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER]);

            const resp = await request
                .get(`/4_0_0/Group?_id=${groupId}&_elements=id,quantity&_bundle=1`)
                .set(patientHeaders());

            expect(resp).toHaveStatusCode(200);
            const group = groupFromBundle(JSON.parse(resp.text), groupId);
            expect(group).toBeDefined();
            expect(group.member).toBeUndefined();
            expect(group.quantity).toBeUndefined();
        });

        test('search of an extended Group returns no member array and no quantity', async () => {
            await seedPersonAndPatients();
            const groupId = await createExtendedGroup([OWN_MEMBER, OTHER_MEMBER]);

            const resp = await request.get(`/4_0_0/Group?_id=${groupId}&_bundle=1`).set(patientHeaders());

            expect(resp).toHaveStatusCode(200);
            const group = groupFromBundle(JSON.parse(resp.text), groupId);
            expect(group).toBeDefined();
            expect(group.member).toBeUndefined();
            expect(group.quantity).toBeUndefined();
        });

        test('a Person linked to two member Patients keeps both entries', async () => {
            await seedPersonAndPatients({ linked: [OWN_PATIENT_REFERENCE, OWN_PATIENT_2_REFERENCE] });
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OWN_MEMBER_2, OTHER_MEMBER]);

            const resp = await readGroup(groupId, patientHeaders());

            expect(resp).toHaveStatusCode(200);
            const group = JSON.parse(resp.text);
            expect(memberReferencesOf(group)).toEqual([OWN_PATIENT_REFERENCE, OWN_PATIENT_2_REFERENCE].sort());
            expect(group.quantity).toBe(2);
        });

        test('a member Patient owned by another tenant is dropped', async () => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_TENANT_MEMBER]);

            const resp = await readGroup(groupId, patientHeaders());

            expect(resp).toHaveStatusCode(200);
            const group = JSON.parse(resp.text);
            expect(memberReferencesOf(group)).toEqual([OWN_PATIENT_REFERENCE]);
            expect(group.quantity).toBe(1);
        });

        test.each([
            ['a patient token naming another patient finds nothing', patientHeaders, OTHER_PATIENT_REFERENCE, null],
            ['a patient token naming its own patient finds the filtered Group', patientHeaders, OWN_PATIENT_REFERENCE,
                [OWN_PATIENT_REFERENCE]],
            ['a user token naming another patient finds the full Group', getHeaders, OTHER_PATIENT_REFERENCE,
                [OWN_PATIENT_REFERENCE, OTHER_PATIENT_REFERENCE].sort()]
        ])('member= search: %s', async (_label, headersOf, memberReference, expectedReferences) => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER]);

            const resp = await request.get(`/4_0_0/Group?member=${memberReference}&_bundle=1`).set(headersOf());

            expect(resp).toHaveStatusCode(200);
            const group = groupFromBundle(JSON.parse(resp.text), groupId);
            if (expectedReferences === null) {
                expect(JSON.parse(resp.text).entry || []).toHaveLength(0);
            } else {
                expect(memberReferencesOf(group)).toEqual(expectedReferences);
            }
        });

        test('member:not naming another patient does not change a patient token\'s result', async () => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER]);
            const groupIdsOf = (resp) => (JSON.parse(resp.text).entry || []).map((e) => e.resource.id);

            const plain = await request
                .get(`/4_0_0/Group?member=${OWN_PATIENT_REFERENCE}&_bundle=1`)
                .set(patientHeaders());
            const withExclusion = await request
                .get(`/4_0_0/Group?member=${OWN_PATIENT_REFERENCE}&member:not=${OTHER_PATIENT_REFERENCE}&_bundle=1`)
                .set(patientHeaders());

            expect(plain).toHaveStatusCode(200);
            expect(withExclusion).toHaveStatusCode(200);
            expect(groupIdsOf(plain)).toEqual([groupId]);
            expect(groupIdsOf(withExclusion)).toEqual(groupIdsOf(plain));
        });

        /**
         * Patients stored by sourceId: the Person links shared-src and own-src (owner test-owner), and
         * another tenant's Patient has the same sourceId shared-src under owner other-owner. The Group
         * holds own-src and the other tenant's shared-src, but not the caller's shared-src.
         */
        async function seedSharedSourceIdGroup() {
            const ownResp = await request
                .post('/4_0_0/Person/1/$merge')
                .send([
                    {
                        resourceType: 'Person',
                        id: PERSON_UUID,
                        meta: META,
                        link: [{ target: { reference: 'Patient/shared-src' } }, { target: { reference: 'Patient/own-src' } }]
                    },
                    { resourceType: 'Patient', id: 'shared-src', meta: META },
                    { resourceType: 'Patient', id: 'own-src', meta: META }
                ])
                .set(getHeaders());
            expect(ownResp).toHaveMergeResponse({ created: true });
            await waitForPostRequestTasks();
            const otherResp = await request
                .post('/4_0_0/Patient/1/$merge')
                .send({ resourceType: 'Patient', id: 'shared-src', meta: OTHER_TENANT_META })
                .set(getHeaders());
            expect(otherResp).toHaveMergeResponse({ created: true });
            await waitForPostRequestTasks();
            return await createEmbeddedGroup([
                { entity: { reference: 'Patient/own-src' }, period: { start: '2007' } },
                { entity: { reference: 'Patient/shared-src|other-owner' }, period: { start: '2008' } }
            ]);
        }

        test.each([
            ['a patient token naming a sourceId only another tenant\'s member has in the Group finds nothing',
                patientHeaders, 'Patient/shared-src', null],
            ['a patient token naming its own sourceId finds the filtered Group',
                patientHeaders, 'Patient/own-src', ['2007']],
            ['a user token naming the shared sourceId finds the full Group',
                getHeaders, 'Patient/shared-src', ['2007', '2008']]
        ])('member= search by sourceId: %s', async (_label, headersOf, memberReference, expectedStarts) => {
            const groupId = await seedSharedSourceIdGroup();

            const resp = await request.get(`/4_0_0/Group?member=${memberReference}&_bundle=1`).set(headersOf());

            expect(resp).toHaveStatusCode(200);
            if (expectedStarts === null) {
                expect(JSON.parse(resp.text).entry || []).toHaveLength(0);
            } else {
                const group = groupFromBundle(JSON.parse(resp.text), groupId);
                expect(group.member.map((m) => m.period.start).sort()).toEqual(expectedStarts);
            }
        });

        describe.each(GRAPHQL_VERSIONS)('$name', (version) => {
            test.each(GROUP_REGIMES)('Group.member of an $regime Group', async ({ createGroup, patientQuantity }) => {
                await seedPersonAndPatients();
                const groupId = await createGroup([OWN_MEMBER, OTHER_MEMBER]);

                const { starts, quantity } = await graphqlGroup(version, groupId, getCustomGraphQLHeaders(patientPayload));

                expect(starts).toEqual([OWN_MEMBER.period.start]);
                expect(quantity ?? undefined).toBe(patientQuantity);
            });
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

    describe('a refused write does not echo the stored roster', () => {
        test('patient PATCH removing another patient\'s entry is refused without naming it', async () => {
            await seedPersonAndPatients();
            const groupId = await createEmbeddedGroup([OWN_MEMBER, OTHER_MEMBER]);

            const resp = await request
                .patch(`/4_0_0/Group/${groupId}`)
                .send([{ op: 'remove', path: '/member/1' }])
                .set(patientJsonPatchHeaders());
            await waitForPostRequestTasks();

            expect(resp).toHaveStatusCode(400);
            expect(JSON.stringify(resp.body)).not.toContain(OTHER_PATIENT_REFERENCE.split('/')[1]);
            expect(resp.body.issue[0].details.text).toBe('Patient reference cannot be changed');
        });
    });
});
