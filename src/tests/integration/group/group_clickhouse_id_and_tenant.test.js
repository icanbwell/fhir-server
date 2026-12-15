const { describe, test, beforeAll, beforeEach, afterAll, expect } = require('@jest/globals');
const {
    setupGroupTests,
    teardownGroupTests,
    cleanupAllData,
    getSharedRequest,
    getClickHouseManager,
    getTestHeadersWithExternalStorage,
    syncClickHouseMaterializedViews,
    waitForData
} = require('./groupTestSetup');
const { getHeaders } = require('../common');
const { USE_EXTERNAL_STORAGE_HEADER } = require('../../../utils/contextDataBuilder');
const { generateUUIDv5 } = require('../../../utils/uid.util');

/**
 * ClickHouse Group member search: `_id` filter and cross-tenant isolation
 *
 * These tests exercise the MONGO_WITH_CLICKHOUSE member-search path
 * (GET /Group?member=Patient/X) routed through ClickHouse:
 *
 * (a) When an `_id` constraint is supplied alongside `member`, only the
 *     requested Group is returned. ClickHouse filters by member only, so the
 *     requested id(s) must be intersected with the ClickHouse result set.
 *     Before the fix, every Group containing the member was returned.
 *
 * (b) Tenant isolation: a search scoped to one tenant's access tag must not
 *     return Groups owned by a different tenant, even when both contain the
 *     same member. This is permanent coverage for the security filter.
 *
 * (c) A caller's `_security` filter is AND-ed with the scope's access filter:
 *     it can only narrow the scope, and a Group carrying a tag of each still matches.
 *
 * (d) Two tenants store a Group with the same id. A tenant-scoped member search
 *     returns only that tenant's Group, not every Group with that id.
 */
describe('Group ClickHouse member search: _id filter and tenant isolation', () => {
    beforeAll(async () => {
        await setupGroupTests();
    });

    beforeEach(async () => {
        await cleanupAllData();
    });

    afterAll(async () => {
        await teardownGroupTests();
    });

    /**
     * Builds meta with owner + access security tags for a given tenant code.
     * @param {string} code - Owner and access tag code (the tenant)
     * @returns {Object} FHIR meta object
     */
    function metaForTenant(code) {
        return {
            source: `http://test-system.com/Group|${code}`,
            security: [
                { system: 'https://www.icanbwell.com/owner', code },
                { system: 'https://www.icanbwell.com/access', code }
            ]
        };
    }

    /**
     * Creates a Group containing a single member and returns its server id.
     * @param {Object} params
     * @param {string} params.name - Group name
     * @param {string} params.memberReference - member.entity.reference value
     * @param {Object} params.meta - FHIR meta (owner/access tags)
     * @param {Object} params.headers - Request headers
     * @returns {Promise<string>} The created Group id
     */
    async function createGroupWithMember({ name, memberReference, meta, headers }) {
        const request = getSharedRequest();
        const response = await request
            .post('/4_0_0/Group')
            .send({
                resourceType: 'Group',
                type: 'person',
                actual: true,
                name,
                member: [{ entity: { reference: memberReference } }],
                meta
            })
            .set(headers);

        expect(response.status).toBe(201);
        return response.body.id;
    }

    /**
     * Waits until ClickHouse has recorded the member event for the given group,
     * then forces materialized view sync so searches see current state.
     * @param {string} groupId - Group id to wait on
     * @returns {Promise<void>}
     */
    async function waitForMemberEvent(groupId) {
        const clickHouseManager = getClickHouseManager();
        await waitForData(
            async () => {
                const events = await clickHouseManager.queryAsync({
                    query: `SELECT count() as count FROM fhir.Group_4_0_0_MemberEvents WHERE group_id = '${groupId}'`
                });
                return parseInt(events[0].count) === 1;
            },
            { description: `ClickHouse member event for group ${groupId}` }
        );
    }

    test('_id filter honored: member=X&_id=G1 returns only G1', async () => {
        const request = getSharedRequest();
        const headers = getTestHeadersWithExternalStorage();
        const memberReference = 'Patient/idtest-shared';
        const meta = metaForTenant('test-owner');

        // Two groups, same tenant, both containing the same member
        const g1 = await createGroupWithMember({
            name: 'Id Filter Group 1',
            memberReference,
            meta,
            headers
        });
        const g2 = await createGroupWithMember({
            name: 'Id Filter Group 2',
            memberReference,
            meta,
            headers
        });

        await waitForMemberEvent(g1);
        await waitForMemberEvent(g2);
        await syncClickHouseMaterializedViews();

        // Search by member AND _id=g1 → only g1 should come back
        const searchResponse = await request
            .get(`/4_0_0/Group?member=${memberReference}&_id=${g1}`)
            .set(headers);

        expect(searchResponse.status).toBe(200);
        const bundle = searchResponse.body;
        expect(bundle.resourceType).toBe('Bundle');
        expect(bundle.entry).toBeDefined();

        const foundIds = bundle.entry.map((e) => e.resource.id);
        expect(foundIds).toContain(g1);
        expect(foundIds).not.toContain(g2);
        expect(foundIds).toHaveLength(1);
    });

    test('cross-tenant isolation: tenantA-scoped search excludes tenantB group', async () => {
        const request = getSharedRequest();
        const writeHeaders = getTestHeadersWithExternalStorage();
        const memberReference = 'Patient/shared-xtenant';

        // Two groups owned by different tenants, both containing the same member
        const ga = await createGroupWithMember({
            name: 'Tenant A Group',
            memberReference,
            meta: metaForTenant('tenantaaa'),
            headers: writeHeaders
        });
        const gb = await createGroupWithMember({
            name: 'Tenant B Group',
            memberReference,
            meta: metaForTenant('tenantbbb'),
            headers: writeHeaders
        });

        await waitForMemberEvent(ga);
        await waitForMemberEvent(gb);
        await syncClickHouseMaterializedViews();

        // Search scoped to tenant A's access tag → only tenant A's group
        const scopedHeaders = {
            ...getHeaders('user/*.* access/tenantaaa.*'),
            [USE_EXTERNAL_STORAGE_HEADER]: 'true'
        };

        const searchResponse = await request
            .get(`/4_0_0/Group?member=${memberReference}`)
            .set(scopedHeaders);

        expect(searchResponse.status).toBe(200);
        const bundle = searchResponse.body;
        expect(bundle.resourceType).toBe('Bundle');
        expect(bundle.entry).toBeDefined();

        const foundIds = bundle.entry.map((e) => e.resource.id);
        expect(foundIds).toContain(ga);
        expect(foundIds).not.toContain(gb);
    });

    test('LIMIT-ordering: _id honored even when the requested group does not sort into the first page', async () => {
        const request = getSharedRequest();
        const headers = getTestHeadersWithExternalStorage();
        const memberReference = 'Patient/idlimit-shared';
        const meta = metaForTenant('test-owner');

        // Three groups, same tenant, all containing the same member.
        const ids = [];
        for (const name of ['Limit Group 1', 'Limit Group 2', 'Limit Group 3']) {
            ids.push(
                await createGroupWithMember({ name, memberReference, meta, headers })
            );
        }

        for (const id of ids) {
            await waitForMemberEvent(id);
        }
        await syncClickHouseMaterializedViews();

        // Pick the id that sorts LAST under `ORDER BY group_id ASC`. With a page
        // size of 1, this group only appears if the `_id` constraint is applied
        // inside the ClickHouse query (before LIMIT). The old post-LIMIT JS
        // filter returned an empty Bundle here.
        const lastSortedId = [...ids].sort()[ids.length - 1];

        const searchResponse = await request
            .get(`/4_0_0/Group?member=${memberReference}&_id=${lastSortedId}&_count=1`)
            .set(headers);

        expect(searchResponse.status).toBe(200);
        const bundle = searchResponse.body;
        expect(bundle.resourceType).toBe('Bundle');
        expect(bundle.entry).toBeDefined();

        const foundIds = bundle.entry.map((e) => e.resource.id);
        expect(foundIds).toEqual([lastSortedId]);
        expect(foundIds).toHaveLength(1);
    });

    test('total honors _id: member=X&_id=G1&_total=accurate yields Bundle.total === 1', async () => {
        const request = getSharedRequest();
        const headers = getTestHeadersWithExternalStorage();
        const memberReference = 'Patient/idlimit-shared';
        const meta = metaForTenant('test-owner');

        // Three groups, same tenant, all containing the same member.
        const ids = [];
        for (const name of ['Total Group 1', 'Total Group 2', 'Total Group 3']) {
            ids.push(
                await createGroupWithMember({ name, memberReference, meta, headers })
            );
        }

        for (const id of ids) {
            await waitForMemberEvent(id);
        }
        await syncClickHouseMaterializedViews();

        // Request an accurate total alongside a single `_id`. Bundle.total must
        // reflect the id-filtered set (1), not every group containing the member (3).
        const oneId = ids[0];
        const searchResponse = await request
            .get(`/4_0_0/Group?member=${memberReference}&_id=${oneId}&_total=accurate`)
            .set(headers);

        expect(searchResponse.status).toBe(200);
        const bundle = searchResponse.body;
        expect(bundle.resourceType).toBe('Bundle');
        expect(bundle.total).toBe(1);
        expect(bundle.entry).toBeDefined();
        expect(bundle.entry).toHaveLength(1);
        expect(bundle.entry[0].resource.id).toBe(oneId);
    });

    describe("a caller's _security filter next to the scope's access filter", () => {
        const memberReference = 'Patient/security-filter-member';
        const scopedHeaders = {
            ...getHeaders('user/*.* access/tenantaaa.*'),
            [USE_EXTERNAL_STORAGE_HEADER]: 'true'
        };
        const securityFilter = '_security=https://www.icanbwell.com/access|tenantbbb';

        test('does not widen the scope to Groups the scope cannot read', async () => {
            const gb = await createGroupWithMember({
                name: 'Tenant B Only Group',
                memberReference,
                meta: metaForTenant('tenantbbb'),
                headers: getTestHeadersWithExternalStorage()
            });
            await waitForMemberEvent(gb);
            await syncClickHouseMaterializedViews();

            const response = await getSharedRequest()
                .get(`/4_0_0/Group?member=${memberReference}&${securityFilter}`)
                .set(scopedHeaders);

            expect(response.status).toBe(200);
            expect(response.body.entry || []).toHaveLength(0);
        });

        test('returns a Group that carries a tag of both filters', async () => {
            const meta = metaForTenant('tenantaaa');
            meta.security.push({ system: 'https://www.icanbwell.com/access', code: 'tenantbbb' });
            const gab = await createGroupWithMember({
                name: 'Tenant A And B Group',
                memberReference,
                meta,
                headers: getTestHeadersWithExternalStorage()
            });
            await waitForMemberEvent(gab);
            await syncClickHouseMaterializedViews();

            const response = await getSharedRequest()
                .get(`/4_0_0/Group?member=${memberReference}&${securityFilter}`)
                .set(scopedHeaders);

            expect(response.status).toBe(200);
            expect(response.body.entry.map((e) => e.resource.id)).toEqual([gab]);
        });
    });

    test("two tenants store a Group with the same id: a tenant-scoped member search returns only that tenant's Group", async () => {
        const sharedGroupId = 'shared-group';
        for (const [tenant, patientId] of [['tenantbbb', 'same-id-b1'], ['tenantaaa', 'same-id-a1']]) {
            const response = await getSharedRequest()
                .put(`/4_0_0/Group/${sharedGroupId}`)
                .send({
                    resourceType: 'Group',
                    id: sharedGroupId,
                    type: 'person',
                    actual: true,
                    meta: metaForTenant(tenant),
                    member: [{ entity: { reference: `Patient/${patientId}` } }]
                })
                .set(getTestHeadersWithExternalStorage());
            expect([200, 201]).toContain(response.status);
        }
        await waitForData(
            async () => {
                const rows = await getClickHouseManager().queryAsync({
                    query: 'SELECT count() as count FROM fhir.Group_4_0_0_MemberEvents WHERE group_id = {groupId:String}',
                    query_params: { groupId: sharedGroupId }
                });
                return parseInt(rows[0].count) >= 2;
            },
            { description: `2 member events for group ${sharedGroupId}` }
        );
        await syncClickHouseMaterializedViews();

        // References inherit the Group's source assigning authority
        const memberUuid = generateUUIDv5('same-id-a1|tenantaaa');
        const response = await getSharedRequest()
            .get(`/4_0_0/Group?member=Patient/${memberUuid}`)
            .set({
                ...getHeaders('user/*.* access/tenantaaa.*'),
                [USE_EXTERNAL_STORAGE_HEADER]: 'true'
            });

        expect(response.status).toBe(200);
        expect(response.body.entry).toHaveLength(1);
        const owner = response.body.entry[0].resource.meta.security.find(
            (tag) => tag.system === 'https://www.icanbwell.com/owner'
        );
        expect(owner.code).toBe('tenantaaa');
    });
});
