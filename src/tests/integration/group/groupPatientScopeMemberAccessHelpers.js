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
const { expect } = require('@jest/globals');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getTestContainer,
    getHeaders,
    getHeadersJsonPatch,
    getHeadersWithCustomPayload,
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

/**
 * Creates the request, seed and read helpers one spec file uses. Call it once per describe, run
 * `setUp` in beforeEach (it returns the request) and `tearDown` in afterEach.
 */
function createHarness() {
    let request;
    let requestId;
    let originalEnableExtendedGroup;

    async function setUp() {
        originalEnableExtendedGroup = process.env.ENABLE_EXTENDED_GROUP;
        process.env.ENABLE_EXTENDED_GROUP = '1';
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createTestRequest();
        return request;
    }

    async function tearDown() {
        await commonAfterEach();
        process.env.ENABLE_EXTENDED_GROUP = originalEnableExtendedGroup;
    }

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

    return {
        setUp,
        tearDown,
        patientHeaders,
        waitForPostRequestTasks,
        seedPersonAndPatients,
        createEmbeddedGroup,
        createExtendedGroup,
        GROUP_REGIMES,
        readGroup,
        memberReferencesOf,
        expectNoRoster,
        graphqlGroup,
        groupFromBundle,
        GROUP_GRAPH_DEFINITION,
        OWN_PATIENT_ID,
        REST_PATHS
    };
}

module.exports = {
    GROUP_COLLECTION_NAME,
    WRITE_REFUSED,
    PERSON_UUID,
    OWN_PATIENT_REFERENCE,
    OTHER_PATIENT_REFERENCE,
    OWN_MEMBER,
    OTHER_MEMBER,
    PROXY_PATIENT_REFERENCE,
    PROXY_MEMBER,
    PRACTITIONER_MEMBER,
    SECURITY,
    META,
    patientPayload,
    GRAPHQL_VERSIONS,
    createHarness
};
