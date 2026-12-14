/**
 * Cascade hard-delete of GroupMember rows: partial failure, rejected deletes and isolation between Groups.
 *
 * ENABLE_EXTENDED_GROUP is off by default in jest; it is turned on for each test here.
 */
const { describe, test, beforeEach, afterEach, expect, jest } = require('@jest/globals');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getTestContainer,
    getHeaders,
    mockHttpContext
} = require('../common');
const { GROUP_MEMBER_COLLECTION_NAME } = require('../../../constants');
const { GROUP_COLLECTION_NAME, createCascadeDeleteHelpers } = require('./groupMemberCascadeDeleteHelpers');

describe('Group cascade delete (extended storage)', () => {
    let request;
    let requestId;
    let originalEnableExtendedGroup;

    const {
        getCollection,
        createGroup,
        addMembers,
        deleteGroup,
        groupUuidOf,
        liveMemberCount,
        memberTombstones,
        setCascadeBatchSize,
        setExtendedGroupEnabled
    } = createCascadeDeleteHelpers(
        () => request,
        () => requestId
    );

    beforeEach(async () => {
        originalEnableExtendedGroup = process.env.ENABLE_EXTENDED_GROUP;
        process.env.ENABLE_EXTENDED_GROUP = '1';
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createTestRequest();
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        // Drop the per-test own-property overrides so the prototype getters (env-backed) apply again.
        const { configManager } = getTestContainer();
        for (const name of ['groupMemberCascadeDeleteBatchSize', 'enableExtendedGroup']) {
            delete configManager[name];
        }
        await commonAfterEach();
        if (originalEnableExtendedGroup === undefined) {
            delete process.env.ENABLE_EXTENDED_GROUP;
        } else {
            process.env.ENABLE_EXTENDED_GROUP = originalEnableExtendedGroup;
        }
    });

    test('a cascade that fails part-way leaves the Group live, and a retry finishes without re-tombstoning deleted rows', async () => {
        setCascadeBatchSize(1);
        const created = await createGroup({ extended: true });
        await addMembers(created.id, 3);
        const groupUuid = await groupUuidOf(created.id);

        const { removeHelper } = getTestContainer();
        const originalDeleteMany = removeHelper.deleteManyAsync.bind(removeHelper);
        let memberBatchCalls = 0;
        const spy = jest.spyOn(removeHelper, 'deleteManyAsync').mockImplementation(async (args) => {
            if (args.resourceType === 'GroupMember') {
                memberBatchCalls++;
                if (memberBatchCalls === 2) {
                    throw new Error('simulated failure on second batch');
                }
            }
            return await originalDeleteMany(args);
        });

        const failed = await deleteGroup(created.id);

        expect(failed.status).toBeGreaterThanOrEqual(400);
        const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
        expect(await groupCollection.findOne({ id: created.id })).not.toBeNull();
        expect(await liveMemberCount(groupUuid)).toBe(2);
        expect(await memberTombstones(groupUuid)).toHaveLength(1);

        spy.mockRestore();
        const retried = await deleteGroup(created.id);

        expect([200, 204]).toContain(retried.status);
        expect(await groupCollection.findOne({ id: created.id })).toBeNull();
        expect(await liveMemberCount(groupUuid)).toBe(0);
        expect(await memberTombstones(groupUuid)).toHaveLength(3);
    });

    test('a conditional delete matching more than one extended Group is rejected and deletes nothing', async () => {
        const first = await createGroup({ extended: true });
        const second = await createGroup({ extended: true });
        await addMembers(first.id, 2, 'first');
        await addMembers(second.id, 2, 'second');

        const response = await request.delete('/4_0_0/Group?type=person').set(getHeaders());

        expect(response.status).toBe(400);
        expect(response.body.resourceType).toBe('OperationOutcome');
        expect(response.body.issue[0].code).toBe('too-costly');
        const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
        expect(await groupCollection.countDocuments({ id: { $in: [first.id, second.id] } })).toBe(2);
        const memberCollection = await getCollection(GROUP_MEMBER_COLLECTION_NAME);
        expect(await memberCollection.countDocuments({})).toBe(4);
    });

    test('deleting an extended Group with ENABLE_EXTENDED_GROUP off is rejected and deletes nothing', async () => {
        const created = await createGroup({ extended: true });
        await addMembers(created.id, 2);
        const groupUuid = await groupUuidOf(created.id);
        setExtendedGroupEnabled(false);
        try {
            const response = await request.delete(`/4_0_0/Group/${created.id}`).set(getHeaders());

            expect(response.status).toBe(400);
        } finally {
            setExtendedGroupEnabled(true);
        }
        const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
        expect(await groupCollection.findOne({ id: created.id })).not.toBeNull();
        expect(await liveMemberCount(groupUuid)).toBe(2);
    });

    test('cascade deletes only the target Group\'s rows, never another Group\'s', async () => {
        const target = await createGroup({ extended: true });
        const other = await createGroup({ extended: true });
        await addMembers(target.id, 2, 'target');
        await addMembers(other.id, 2, 'other');
        const otherUuid = await groupUuidOf(other.id);

        await deleteGroup(target.id);

        expect(await liveMemberCount(otherUuid)).toBe(2);
        expect(await memberTombstones(otherUuid)).toHaveLength(0);
    });
});
