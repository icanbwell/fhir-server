'use strict';

const { describe, test, expect, jest: jestObj, beforeEach } = require('@jest/globals');

// Mock dependencies
jestObj.mock('../../../../../operations/common/logging', () => ({
    logInfo: jestObj.fn(),
    logError: jestObj.fn(),
    logWarn: jestObj.fn()
}));

const { QueryExecutor } = require('../../../../../dataLayer/providers/mongoWithClickHouse/queryExecutor');
const { logWarn } = require('../../../../../operations/common/logging');
const { generateUUIDv5 } = require('../../../../../utils/uid.util');

const GROUP_UUID_1 = '11111111-1111-4111-8111-111111111111';
const GROUP_UUID_2 = '22222222-2222-4222-8222-222222222222';
const GROUP_UUID_3 = '33333333-3333-4333-8333-333333333333';

describe('QueryExecutor', () => {
    let mockClickHouseManager;
    let mockMongoProvider;
    let queryDef;

    beforeEach(() => {
        jestObj.clearAllMocks();

        mockClickHouseManager = {
            queryAsync: jestObj.fn()
        };

        mockMongoProvider = {
            findAsync: jestObj.fn()
        };

        queryDef = {
            query: 'SELECT group_id FROM fhir.Group_4_0_0_MemberEvents WHERE ...',
            query_params: {
                memberReferenceUuid: 'uuid-123',
                memberReferenceSourceId: 'source-456'
            }
        };
    });

    describe('executeGroupMemberSearch', () => {
        test('calls ClickHouse query with queryDef', async () => {
            mockClickHouseManager.queryAsync.mockResolvedValue([]);
            mockMongoProvider.findAsync.mockResolvedValue({ toArray: () => [] });

            await QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 10,
                options: {},
                extraInfo: {}
            });

            expect(mockClickHouseManager.queryAsync).toHaveBeenCalledWith(queryDef);
        });

        test('returns empty result when ClickHouse returns no IDs', async () => {
            mockClickHouseManager.queryAsync.mockResolvedValue([]);
            const emptyResult = { _hasMore: false };
            mockMongoProvider.findAsync.mockResolvedValue(emptyResult);

            const result = await QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 10,
                options: { sort: [['id', 1]] },
                extraInfo: { collection: 'Group_4_0_0' }
            });

            // Should call findAsync with empty $in array
            expect(mockMongoProvider.findAsync).toHaveBeenCalledWith({
                query: { id: { $in: [] } },
                options: { sort: undefined, limit: undefined, skip: undefined },
                extraInfo: { collection: 'Group_4_0_0' }
            });
            expect(result).toBe(emptyResult);
        });

        test('fetches groups from MongoDB by _uuid for found uuid ids', async () => {
            mockClickHouseManager.queryAsync.mockResolvedValue([
                { group_id: GROUP_UUID_1, entity_reference: 'Patient/p1' },
                { group_id: GROUP_UUID_2, entity_reference: 'Patient/p1' },
                { group_id: GROUP_UUID_3, entity_reference: 'Patient/p1' }
            ]);

            const mongoResult = { data: ['group1', 'group2', 'group3'] };
            mockMongoProvider.findAsync.mockResolvedValue(mongoResult);

            const result = await QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 10,
                options: { skip: 5, limit: 10 },
                extraInfo: { collection: 'Group_4_0_0' }
            });

            expect(mockMongoProvider.findAsync).toHaveBeenCalledWith({
                query: { _uuid: { $in: [GROUP_UUID_1, GROUP_UUID_2, GROUP_UUID_3] } },
                options: {
                    skip: undefined,
                    limit: 3,
                    sort: [['id', 1]]
                },
                extraInfo: { collection: 'Group_4_0_0' }
            });
            expect(mockClickHouseManager.queryAsync).toHaveBeenCalledTimes(1);
            expect(result).toBe(mongoResult);
        });

        test.each([
            {
                label: 'a plain id maps to the uuid v5 of id|authority',
                pageRows: [{ group_id: 'shared-group', entity_reference: 'Patient/p1' }],
                authorityRows: [
                    {
                        group_id: 'shared-group',
                        entity_reference: 'Patient/p1',
                        group_source_assigning_authority: 'tenant-a'
                    }
                ],
                expectedUuids: [generateUUIDv5('shared-group|tenant-a')]
            },
            {
                label: 'the same plain id in two tenants maps to two Groups',
                pageRows: [
                    { group_id: 'shared-group', entity_reference: 'Patient/p1' },
                    { group_id: 'shared-group', entity_reference: 'Patient/p2' }
                ],
                authorityRows: [
                    {
                        group_id: 'shared-group',
                        entity_reference: 'Patient/p1',
                        group_source_assigning_authority: 'tenant-a'
                    },
                    {
                        group_id: 'shared-group',
                        entity_reference: 'Patient/p2',
                        group_source_assigning_authority: 'tenant-b'
                    }
                ],
                expectedUuids: [
                    generateUUIDv5('shared-group|tenant-a'),
                    generateUUIDv5('shared-group|tenant-b')
                ]
            },
            {
                label: 'uuid and plain ids on one page each map to their Group',
                pageRows: [
                    { group_id: GROUP_UUID_1, entity_reference: 'Patient/p1' },
                    { group_id: 'shared-group', entity_reference: 'Patient/p1' }
                ],
                authorityRows: [
                    {
                        group_id: 'shared-group',
                        entity_reference: 'Patient/p1',
                        group_source_assigning_authority: 'tenant-a'
                    }
                ],
                expectedUuids: [GROUP_UUID_1, generateUUIDv5('shared-group|tenant-a')]
            },
            {
                label: 'a plain id without an authority row is left out',
                pageRows: [
                    { group_id: GROUP_UUID_1, entity_reference: 'Patient/p1' },
                    { group_id: 'orphan-group', entity_reference: 'Patient/p1' }
                ],
                authorityRows: [],
                expectedUuids: [GROUP_UUID_1]
            }
        ])('$label', async ({ pageRows, authorityRows, expectedUuids }) => {
            mockClickHouseManager.queryAsync
                .mockResolvedValueOnce(pageRows)
                .mockResolvedValueOnce(authorityRows);
            mockMongoProvider.findAsync.mockResolvedValue({});

            await QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 10,
                options: {},
                extraInfo: {}
            });

            expect(mockMongoProvider.findAsync).toHaveBeenCalledWith(
                expect.objectContaining({
                    query: { _uuid: { $in: expectedUuids } },
                    options: expect.objectContaining({ limit: expectedUuids.length })
                })
            );
        });

        test('looks up the authority only for rows whose id is not a uuid', async () => {
            mockClickHouseManager.queryAsync
                .mockResolvedValueOnce([
                    { group_id: GROUP_UUID_1, entity_reference: 'Patient/p9' },
                    { group_id: 'group-a', entity_reference: 'Patient/p1' },
                    { group_id: 'group-a', entity_reference: 'Patient/p2' }
                ])
                .mockResolvedValueOnce([]);
            mockMongoProvider.findAsync.mockResolvedValue({});

            await QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 10,
                options: {},
                extraInfo: {}
            });

            const authorityQuery = mockClickHouseManager.queryAsync.mock.calls[1][0];
            expect(authorityQuery.query_params).toEqual({
                groupIds: ['group-a'],
                entityReferences: ['Patient/p1', 'Patient/p2']
            });
        });

        test('re-applies one $elemMatch per tag clause to the MongoDB fetch', async () => {
            mockClickHouseManager.queryAsync.mockResolvedValue([
                { group_id: GROUP_UUID_1, entity_reference: 'Patient/p1' }
            ]);
            mockMongoProvider.findAsync.mockResolvedValue({});

            await QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 10,
                securityTagClauses: {
                    accessTagClauses: [['scope-a'], ['caller-b', 'caller-c']],
                    ownerTagClauses: [['owner-1']]
                },
                options: {},
                extraInfo: {}
            });

            const accessMatch = (codes) => ({
                'meta.security': { $elemMatch: { system: 'https://www.icanbwell.com/access', code: { $in: codes } } }
            });
            expect(mockMongoProvider.findAsync).toHaveBeenCalledWith(
                expect.objectContaining({
                    query: {
                        $and: [
                            { _uuid: { $in: [GROUP_UUID_1] } },
                            accessMatch(['scope-a']),
                            accessMatch(['caller-b', 'caller-c']),
                            {
                                'meta.security': {
                                    $elemMatch: { system: 'https://www.icanbwell.com/owner', code: { $in: ['owner-1'] } }
                                }
                            }
                        ]
                    }
                })
            );
        });

        test('returns an empty result and logs when no row has an authority', async () => {
            mockClickHouseManager.queryAsync
                .mockResolvedValueOnce([{ group_id: 'orphan-group', entity_reference: 'Patient/p1' }])
                .mockResolvedValueOnce([]);
            const emptyResult = {};
            mockMongoProvider.findAsync.mockResolvedValue(emptyResult);

            const result = await QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 1,
                options: {},
                extraInfo: {}
            });

            expect(mockMongoProvider.findAsync).toHaveBeenCalledWith(
                expect.objectContaining({ query: { id: { $in: [] } } })
            );
            expect(logWarn).toHaveBeenCalledWith(
                'Group member row has no source assigning authority; leaving it out',
                { groupId: 'orphan-group' }
            );
            expect(result).toBe(emptyResult);
        });

        test('sets _hasMore flag when the page row count equals limit, even if rows share a Group', async () => {
            mockClickHouseManager.queryAsync.mockResolvedValue([
                { group_id: GROUP_UUID_1, entity_reference: 'Patient/p1' },
                { group_id: GROUP_UUID_1, entity_reference: 'Patient/p2' }
            ]);

            const mongoResult = {};
            mockMongoProvider.findAsync.mockResolvedValue(mongoResult);

            const result = await QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 2,
                options: {},
                extraInfo: {}
            });

            expect(result._hasMore).toBe(true);
        });

        test('does not set _hasMore when result count is less than limit', async () => {
            mockClickHouseManager.queryAsync.mockResolvedValue([
                { group_id: GROUP_UUID_1, entity_reference: 'Patient/p1' }
            ]);

            const mongoResult = {};
            mockMongoProvider.findAsync.mockResolvedValue(mongoResult);

            const result = await QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 10,
                options: {},
                extraInfo: {}
            });

            expect(result._hasMore).toBeUndefined();
        });

        test('handles null result from ClickHouse', async () => {
            mockClickHouseManager.queryAsync.mockResolvedValue(null);
            const emptyResult = {};
            mockMongoProvider.findAsync.mockResolvedValue(emptyResult);

            const result = await QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 10,
                options: {},
                extraInfo: {}
            });

            // null maps to empty array, so should go through empty path
            expect(mockMongoProvider.findAsync).toHaveBeenCalledWith(
                expect.objectContaining({
                    query: { id: { $in: [] } }
                })
            );
        });

        test('throws error when ClickHouse query fails', async () => {
            const queryError = new Error('ClickHouse connection failed');
            mockClickHouseManager.queryAsync.mockRejectedValue(queryError);

            await expect(QueryExecutor.executeGroupMemberSearch({
                clickHouseManager: mockClickHouseManager,
                mongoProvider: mockMongoProvider,
                queryDef,
                limit: 10,
                options: {},
                extraInfo: {}
            })).rejects.toThrow('ClickHouse connection failed');
        });
    });
});
