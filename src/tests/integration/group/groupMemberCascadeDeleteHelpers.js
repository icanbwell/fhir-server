/**
 * Shared helpers of the extended Group cascade delete integration specs.
 */
const { expect } = require('@jest/globals');
const { getTestContainer, getHeaders, getHeadersJsonPatch } = require('../common');
const { GROUP_MEMBER_COLLECTION_NAME, GROUP_MEMBER_HISTORY_COLLECTION_NAME } = require('../../../constants');
const { MONGO_GROUP_EXTENDED_FIELD } = require('../../../utils/mongoGroupExtendedTag');

const GROUP_COLLECTION_NAME = 'Group_4_0_0';

/**
 * Returns the Group, GroupMember and config helpers of a spec, bound to its current request.
 * @param {function(): import('supertest').SuperTest<import('supertest').Test>} getRequest
 * @param {function(): string} getRequestId
 * @returns {Object}
 */
function createCascadeDeleteHelpers(getRequest, getRequestId) {
    function defaultMeta() {
        return {
            source: 'http://test-system.com/Group',
            security: [
                { system: 'https://www.icanbwell.com/owner', code: 'test-owner' },
                { system: 'https://www.icanbwell.com/access', code: 'test-access' }
            ]
        };
    }

    async function getCollection(name) {
        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        return db.collection(name);
    }

    async function markGroupExtended(groupId) {
        const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
        await groupCollection.updateOne({ id: groupId }, { $set: { [MONGO_GROUP_EXTENDED_FIELD]: true } });
    }

    async function createGroup({ extended, id } = {}) {
        const body = { resourceType: 'Group', type: 'person', actual: true, meta: defaultMeta() };
        const response = id
            ? await getRequest().put(`/4_0_0/Group/${id}`).send({ ...body, id }).set(getHeaders())
            : await getRequest().post('/4_0_0/Group').send(body).set(getHeaders());
        expect([200, 201]).toContain(response.status);
        // see addMembers: let this write's post-request history flush finish before the next request
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId: getRequestId() });
        if (extended) {
            await markGroupExtended(response.body.id);
        }
        return response.body;
    }

    async function addMembers(groupId, count, prefix = 'cascade') {
        let lastResponse;
        for (let i = 0; i < count; i++) {
            lastResponse = await getRequest()
                .patch(`/4_0_0/Group/${groupId}`)
                .send([{ op: 'add', path: '/member/-', value: { entity: { reference: `Patient/${prefix}-${i}` } } }])
                .set(getHeadersJsonPatch());
            expect(lastResponse.status).toBe(200);
            // mockHttpContext() gives every request in this test the same requestId, so they share one
            // pending-history map and each write flushes its history in a post-request task. Wait after
            // every PATCH: if the next one starts while that task is in flight, its history entry can
            // be cleared with the map before it is ever written, and the vread then misses that version.
            await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId: getRequestId() });
        }
        return lastResponse.body;
    }

    async function deleteGroup(groupId) {
        const response = await getRequest().delete(`/4_0_0/Group/${groupId}`).set(getHeaders());
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId: getRequestId() });
        return response;
    }

    async function groupUuidOf(groupId) {
        const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
        const doc = await groupCollection.findOne({ id: groupId });
        return doc._uuid;
    }

    async function liveMemberCount(groupUuid) {
        const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
        return await memberCollection.countDocuments({ groupUuid });
    }

    async function memberTombstones(groupUuid) {
        const historyCollection = await getCollection(GROUP_MEMBER_HISTORY_COLLECTION_NAME);
        return await historyCollection
            .find({ 'resource.groupUuid': groupUuid, 'request.method': 'DELETE' })
            .toArray();
    }

    function setCascadeBatchSize(batchSize) {
        Object.defineProperty(getTestContainer().configManager, 'groupMemberCascadeDeleteBatchSize', {
            get: () => batchSize, configurable: true
        });
    }

    function setExtendedGroupEnabled(value) {
        Object.defineProperty(getTestContainer().configManager, 'enableExtendedGroup', {
            get: () => value, configurable: true
        });
    }

    return {
        getCollection,
        createGroup,
        addMembers,
        deleteGroup,
        groupUuidOf,
        liveMemberCount,
        memberTombstones,
        setCascadeBatchSize,
        setExtendedGroupEnabled
    };
}

module.exports = { GROUP_COLLECTION_NAME, createCascadeDeleteHelpers };
