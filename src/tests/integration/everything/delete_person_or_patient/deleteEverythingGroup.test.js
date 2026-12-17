/**
 * DELETE Patient/$everything and Person/$everything do not touch Group
 *
 * A Group lists many patients, so deleting one patient's data must not delete the Group or change
 * its roster. Covered for an embedded Group (member[] on the document) and an extended Group
 * (roster in GroupMember_4_0_0). The deleted patient's member entry stays in the Group.
 *
 * All data is synthetic.
 */
const { describe, test, beforeEach, afterEach, expect } = require('@jest/globals');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getTestContainer,
    getHeaders,
    getHeadersJsonPatch,
    mockHttpContext
} = require('../../common');
const { MONGO_GROUP_EXTENDED_FIELD } = require('../../../../utils/mongoGroupExtendedTag');
const { GROUP_MEMBER_COLLECTION_NAME } = require('../../../../constants');

const PERSON_ID = '7b0e6a2c-3d4f-4e5a-8b6c-9d0e1f2a3b4c';
const PATIENT_ID = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const OTHER_PATIENT_ID = '2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a';
const PATIENT_REFERENCE = `Patient/${PATIENT_ID}`;
const OTHER_PATIENT_REFERENCE = `Patient/${OTHER_PATIENT_ID}`;
const MEMBERS = [
    { entity: { reference: PATIENT_REFERENCE } },
    { entity: { reference: OTHER_PATIENT_REFERENCE } }
];

const SECURITY = [
    { system: 'https://www.icanbwell.com/owner', code: 'client' },
    { system: 'https://www.icanbwell.com/access', code: 'client' }
];
const meta = (resourceType) => ({ source: `http://test-system.com/${resourceType}`, security: SECURITY });

describe('DELETE $everything leaves Group untouched', () => {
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

    async function waitForPostRequestTasks() {
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId });
    }

    async function seedPersonAndPatients() {
        const resp = await request
            .post('/4_0_0/Person/1/$merge')
            .send([
                {
                    resourceType: 'Person',
                    id: PERSON_ID,
                    meta: meta('Person'),
                    link: [{ target: { reference: PATIENT_REFERENCE } }]
                },
                { resourceType: 'Patient', id: PATIENT_ID, meta: meta('Patient') },
                { resourceType: 'Patient', id: OTHER_PATIENT_ID, meta: meta('Patient') }
            ])
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        await waitForPostRequestTasks();
    }

    async function createEmbeddedGroup() {
        const resp = await request
            .post('/4_0_0/Group')
            .send({ resourceType: 'Group', type: 'person', actual: true, meta: meta('Group'), member: MEMBERS })
            .set(getHeaders());
        expect(resp).toHaveStatusCode(201);
        await waitForPostRequestTasks();
        return resp.body.id;
    }

    /** Creates a Group, marks it extended (raw write, as promotion does), then adds members by PATCH. */
    async function createExtendedGroup() {
        const resp = await request
            .post('/4_0_0/Group')
            .send({ resourceType: 'Group', type: 'person', actual: true, meta: meta('Group') })
            .set(getHeaders());
        expect(resp).toHaveStatusCode(201);
        await waitForPostRequestTasks();
        const groupId = resp.body.id;

        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        await db.collection('Group_4_0_0').updateOne({ id: groupId }, { $set: { [MONGO_GROUP_EXTENDED_FIELD]: true } });

        const patchResp = await request
            .patch(`/4_0_0/Group/${groupId}`)
            .send(MEMBERS.map((value) => ({ op: 'add', path: '/member/-', value })))
            .set(getHeadersJsonPatch());
        expect(patchResp).toHaveStatusCode(200);
        await waitForPostRequestTasks();
        return groupId;
    }

    async function readGroup(groupId) {
        const resp = await request.get(`/4_0_0/Group/${groupId}`).set(getHeaders());
        expect(resp).toHaveStatusCode(200);
        return JSON.parse(resp.text);
    }

    const memberReferencesOf = (group) => (group.member || []).map((m) => m.entity.reference).sort();

    test.each([
        { name: 'Patient', path: `/4_0_0/Patient/${PATIENT_ID}/$everything` },
        { name: 'Person', path: `/4_0_0/Person/${PERSON_ID}/$everything` }
    ])('DELETE $name/$everything deletes no Group and changes no roster', async ({ path }) => {
        await seedPersonAndPatients();
        const embeddedGroupId = await createEmbeddedGroup();
        const extendedGroupId = await createExtendedGroup();
        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        const extendedGroupUuid = (await db.collection('Group_4_0_0').findOne({ id: extendedGroupId }))._uuid;

        const resp = await request.delete(path).set(getHeaders());
        await waitForPostRequestTasks();

        expect(resp).toHaveStatusCode(200);
        const deleted = (resp.body.entry || []).map((e) => `${e.resource.resourceType}/${e.resource.id}`);
        expect(deleted).toContain(PATIENT_REFERENCE);
        expect(deleted.filter((reference) => reference.startsWith('Group/'))).toEqual([]);

        const embedded = await readGroup(embeddedGroupId);
        expect(memberReferencesOf(embedded)).toEqual([PATIENT_REFERENCE, OTHER_PATIENT_REFERENCE].sort());
        expect(embedded.meta.versionId).toBe('1');

        const extended = await readGroup(extendedGroupId);
        expect(memberReferencesOf(extended)).toEqual([PATIENT_REFERENCE, OTHER_PATIENT_REFERENCE].sort());
        expect(
            await db.collection(GROUP_MEMBER_COLLECTION_NAME).countDocuments({ groupUuid: extendedGroupUuid })
        ).toBe(2);
    });
});
