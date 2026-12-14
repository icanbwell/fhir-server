/**
 * Cascade hard-delete of GroupMember rows: rows, tombstones, history and ids.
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
        setCascadeBatchSize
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

    test('deletes every member row, writes one DELETE tombstone per row carrying its last-known member, then removes the Group', async () => {
        // 5 rows with batch size 2 => three batches (2, 2, 1).
        setCascadeBatchSize(2);
        const created = await createGroup({ extended: true });
        const lastPatched = await addMembers(created.id, 5);
        const groupUuid = await groupUuidOf(created.id);
        expect(await liveMemberCount(groupUuid)).toBe(5);

        const deleteResponse = await deleteGroup(created.id);

        expect([200, 204]).toContain(deleteResponse.status);
        expect(await liveMemberCount(groupUuid)).toBe(0);

        const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
        expect(await groupCollection.findOne({ id: created.id })).toBeNull();

        const tombstones = await memberTombstones(groupUuid);
        expect(tombstones).toHaveLength(5);
        expect(new Set(tombstones.map((t) => t.resource._uuid)).size).toBe(5);
        for (const tombstone of tombstones) {
            expect(tombstone.resource.groupUuid).toBe(groupUuid);
            expect(tombstone.resource.member.entity.reference).toMatch(/^Patient\/cascade-/);
            // Stamped with the time of the delete, so strictly later than the last membership write:
            // that is what makes the tombstone win when history is reconstructed afterwards.
            expect(new Date(tombstone.resource.meta.lastUpdated).getTime())
                .toBeGreaterThan(new Date(lastPatched.meta.lastUpdated).getTime());
        }
        // Each member's own versionId is kept (no longer forced to the Group's).
        const versionIds = new Set(tombstones.map((t) => t.resource.meta.versionId));
        expect(versionIds.size).toBeGreaterThan(1);
    });

    test('a vread of an earlier version still reconstructs the roster after the Group is deleted', async () => {
        const created = await createGroup({ extended: true });
        const lastPatched = await addMembers(created.id, 3);

        await deleteGroup(created.id);

        const resp = await request
            .get(`/4_0_0/Group/${created.id}/_history/${lastPatched.meta.versionId}`)
            .set(getHeaders());
        expect(resp.status).toBe(200);
        const refs = (JSON.parse(resp.text).member || []).map((m) => m.entity.reference).sort();
        expect(refs).toEqual(['Patient/cascade-0', 'Patient/cascade-1', 'Patient/cascade-2']);
    });

    test('recreating the Group under the same id does not resurrect the old roster', async () => {
        const created = await createGroup({ extended: true });
        await addMembers(created.id, 3);
        await deleteGroup(created.id);

        const recreated = await createGroup({ extended: true, id: created.id });

        const live = await request.get(`/4_0_0/Group/${recreated.id}`).set(getHeaders());
        expect(live.status).toBe(200);
        expect(JSON.parse(live.text).member || []).toEqual([]);

        const vread = await request
            .get(`/4_0_0/Group/${recreated.id}/_history/${recreated.meta.versionId}`)
            .set(getHeaders());
        expect(vread.status).toBe(200);
        expect(JSON.parse(vread.text).member || []).toEqual([]);
    });

    test('an extended Group with no members is deleted normally', async () => {
        const created = await createGroup({ extended: true });

        const response = await deleteGroup(created.id);

        expect([200, 204]).toContain(response.status);
        const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
        expect(await groupCollection.findOne({ id: created.id })).toBeNull();
    });

    test('deleting an embedded Group takes the normal path: no cascade and no GroupMember history', async () => {
        const created = await createGroup({ extended: false });
        // Let the create's queued history insert flush first. All requests in this test share one
        // requestId, so the DELETE would otherwise re-flush the same entry and hit E11000 on
        // Group_4_0_0_History._id (flaky 500).
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId });
        const groupUuid = await groupUuidOf(created.id);

        const response = await deleteGroup(created.id);

        expect([200, 204]).toContain(response.status);
        const groupCollection = await getCollection(GROUP_COLLECTION_NAME);
        expect(await groupCollection.findOne({ id: created.id })).toBeNull();
        expect(await memberTombstones(groupUuid)).toHaveLength(0);
    });
});
