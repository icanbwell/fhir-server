const { describe, test, expect, beforeEach, afterEach, jest } = require('@jest/globals');

// Mock logging
jest.mock('../../../../operations/common/logging', () => ({
    logInfo: jest.fn(),
    logError: jest.fn()
}));

const { MongoGroupMemberRepository } = require('../../../../dataLayer/repositories/mongoGroupMemberRepository');
const { DatabaseQueryFactory } = require('../../../../dataLayer/databaseQueryFactory');
const { FastDatabaseBulkInserter } = require('../../../../dataLayer/fastDatabaseBulkInserter');
const { RemoveHelper } = require('../../../../operations/remove/removeHelper');
const { ResourceLocatorFactory } = require('../../../../operations/common/resourceLocatorFactory');
const { ConfigManager } = require('../../../../utils/configManager');
const { logInfo } = require('../../../../operations/common/logging');

function createMockInstance (ClassRef, methods = {}) {
    const instance = Object.create(ClassRef.prototype);
    Object.assign(instance, methods);
    return instance;
}

describe('MongoGroupMemberRepository', () => {
    let repository;
    let mockDatabaseQueryFactory;
    let mockDatabaseBulkInserter;
    let mockRemoveHelper;
    let mockResourceLocatorFactory;
    let mockResourceLocator;
    let mockConfigManager;

    beforeEach(() => {
        jest.clearAllMocks();
        mockDatabaseQueryFactory = createMockInstance(DatabaseQueryFactory);
        mockDatabaseBulkInserter = createMockInstance(FastDatabaseBulkInserter);
        mockRemoveHelper = createMockInstance(RemoveHelper);
        mockResourceLocator = { getHistoryCollectionAsync: jest.fn() };
        mockResourceLocatorFactory = createMockInstance(ResourceLocatorFactory, {
            createResourceLocator: jest.fn().mockReturnValue(mockResourceLocator)
        });

        mockConfigManager = createMockInstance(ConfigManager);
        Object.defineProperty(mockConfigManager, 'groupMemberCascadeDeleteBatchSize', { get: () => 2 });

        repository = new MongoGroupMemberRepository({
            databaseQueryFactory: mockDatabaseQueryFactory,
            fastDatabaseBulkInserter: mockDatabaseBulkInserter,
            removeHelper: mockRemoveHelper,
            resourceLocatorFactory: mockResourceLocatorFactory,
            configManager: mockConfigManager
        });
    });

    describe('getPatientMemberReferencesPageAsync', () => {
        let findAsyncMock;
        let rows;

        beforeEach(() => {
            rows = [{ _uuid: 'a', member: { entity: { reference: 'Patient/p1' } } }];
            findAsyncMock = jest.fn().mockResolvedValue({ toArrayAsync: jest.fn().mockResolvedValue(rows) });
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: findAsyncMock });
        });

        test('first page: Patient-prefix filter, _uuid sort, limit, projection, no seek bound', async () => {
            const result = await repository.getPatientMemberReferencesPageAsync({
                base_version: '4_0_0', groupUuid: 'group-123', afterUuid: null, limit: 2
            });

            expect(mockDatabaseQueryFactory.createQuery).toHaveBeenCalledWith({
                resourceType: 'GroupMember', base_version: '4_0_0'
            });
            expect(findAsyncMock).toHaveBeenCalledWith({
                query: { groupUuid: 'group-123', 'member.entity.reference': { $regex: /^Patient\// } },
                options: {
                    projection: { _id: 0, _uuid: 1, 'member.entity.reference': 1 },
                    sort: { _uuid: 1 },
                    limit: 2
                }
            });
            expect(result).toBe(rows);
        });

        test('subsequent page: seeks strictly after afterUuid', async () => {
            await repository.getPatientMemberReferencesPageAsync({
                base_version: '4_0_0', groupUuid: 'group-123', afterUuid: 'a', limit: 2
            });

            expect(findAsyncMock.mock.calls[0][0].query).toEqual({
                groupUuid: 'group-123',
                'member.entity.reference': { $regex: /^Patient\// },
                _uuid: { $gt: 'a' }
            });
        });

        test('does not filter on member.inactive', async () => {
            await repository.getPatientMemberReferencesPageAsync({
                base_version: '4_0_0', groupUuid: 'group-123', afterUuid: null, limit: 2
            });

            expect(findAsyncMock.mock.calls[0][0].query).not.toHaveProperty(['member.inactive']);
        });
    });

    describe('getPatientMemberReferencesPageAsync', () => {
        let findAsyncMock;
        let rows;

        beforeEach(() => {
            rows = [{ _uuid: 'a', member: { entity: { reference: 'Patient/p1' } } }];
            findAsyncMock = jest.fn().mockResolvedValue({ toArrayAsync: jest.fn().mockResolvedValue(rows) });
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: findAsyncMock });
        });

        test('first page: Patient-prefix filter, _uuid sort, limit, projection, no seek bound', async () => {
            const result = await repository.getPatientMemberReferencesPageAsync({
                base_version: '4_0_0', groupUuid: 'group-123', afterUuid: null, limit: 2
            });

            expect(mockDatabaseQueryFactory.createQuery).toHaveBeenCalledWith({
                resourceType: 'GroupMember', base_version: '4_0_0'
            });
            expect(findAsyncMock).toHaveBeenCalledWith({
                query: { groupUuid: 'group-123', 'member.entity.reference': { $regex: /^Patient\// } },
                options: {
                    projection: { _id: 0, _uuid: 1, 'member.entity.reference': 1 },
                    sort: { _uuid: 1 },
                    limit: 2
                }
            });
            expect(result).toBe(rows);
        });

        test('subsequent page: seeks strictly after afterUuid', async () => {
            await repository.getPatientMemberReferencesPageAsync({
                base_version: '4_0_0', groupUuid: 'group-123', afterUuid: 'a', limit: 2
            });

            expect(findAsyncMock.mock.calls[0][0].query).toEqual({
                groupUuid: 'group-123',
                'member.entity.reference': { $regex: /^Patient\// },
                _uuid: { $gt: 'a' }
            });
        });

        test('does not filter on member.inactive', async () => {
            await repository.getPatientMemberReferencesPageAsync({
                base_version: '4_0_0', groupUuid: 'group-123', afterUuid: null, limit: 2
            });

            expect(findAsyncMock.mock.calls[0][0].query).not.toHaveProperty(['member.inactive']);
        });
    });

    describe('getMemberCursorAsync', () => {
        test('queries the GroupMember collection scoped by groupUuid and returns the resulting cursor', async () => {
            const fakeCursor = { toArrayAsync: jest.fn() };
            const findAsyncMock = jest.fn().mockResolvedValue(fakeCursor);
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: findAsyncMock });

            const result = await repository.getMemberCursorAsync({
                base_version: '4_0_0',
                groupUuid: 'group-123'
            });

            expect(mockDatabaseQueryFactory.createQuery).toHaveBeenCalledWith({
                resourceType: 'GroupMember',
                base_version: '4_0_0'
            });
            expect(findAsyncMock).toHaveBeenCalledWith({
                query: { groupUuid: 'group-123' }
            });
            expect(result).toBe(fakeCursor);
        });

        test('scopes strictly by the given groupUuid -- a different group\'s rows never leak into the query', async () => {
            const findAsyncMock = jest.fn().mockResolvedValue({});
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: findAsyncMock });

            await repository.getMemberCursorAsync({ base_version: '4_0_0', groupUuid: 'group-A' });

            const queryArg = findAsyncMock.mock.calls[0][0].query;
            expect(queryArg).toEqual({ groupUuid: 'group-A' });
            expect(queryArg.groupUuid).not.toBe('group-B');
        });

        test.each([
            ['not limited without memberUuids', undefined, { groupUuid: 'group-123' }],
            ['limited to the given memberUuids', ['Patient/own'], { groupUuid: 'group-123', 'member.entity._uuid': { $in: ['Patient/own'] } }],
            ['empty memberUuids match no rows', [], { groupUuid: 'group-123', 'member.entity._uuid': { $in: [] } }]
        ])('the cursor query is %s', async (_label, memberUuids, expectedQuery) => {
            const findAsyncMock = jest.fn().mockResolvedValue({});
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: findAsyncMock });

            await repository.getMemberCursorAsync({ base_version: '4_0_0', groupUuid: 'group-123', memberUuids });

            expect(findAsyncMock).toHaveBeenCalledWith({ query: expectedQuery });
        });

        test('propagates rejection from findAsync instead of swallowing it', async () => {
            const error = new Error('mongo exploded');
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({
                findAsync: jest.fn().mockRejectedValue(error)
            });

            await expect(
                repository.getMemberCursorAsync({ base_version: '4_0_0', groupUuid: 'group-x' })
            ).rejects.toThrow('mongo exploded');
        });
    });

    describe('findGroupUuidsByMemberQueryAsync maxTimeMS', () => {
        function mockCursor () {
            const cursor = { toArrayAsync: jest.fn().mockResolvedValue([{ groupUuid: 'g-1' }]) };
            cursor.maxTimeMS = jest.fn().mockReturnValue(cursor);
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({
                findAsync: jest.fn().mockResolvedValue(cursor)
            });
            return cursor;
        }

        test('bounds the lookup when maxTimeMS is given', async () => {
            const cursor = mockCursor();

            const { groupUuids } = await repository.findGroupUuidsByMemberQueryAsync({
                base_version: '4_0_0', query: { groupUuid: 'g-1' }, maxTimeMS: 120000
            });

            expect(cursor.maxTimeMS).toHaveBeenCalledWith({ milliSecs: 120000 });
            expect(groupUuids).toEqual(['g-1']);
        });

        test('sets no time limit when maxTimeMS is omitted', async () => {
            const cursor = mockCursor();

            await repository.findGroupUuidsByMemberQueryAsync({ base_version: '4_0_0', query: { groupUuid: 'g-1' } });

            expect(cursor.maxTimeMS).not.toHaveBeenCalled();
        });
    });

    describe('findMemberReferencesInGroupAsync', () => {
        function mockCursor (rows) {
            const cursor = { toArrayAsync: jest.fn().mockResolvedValue(rows) };
            cursor.maxTimeMS = jest.fn().mockReturnValue(cursor);
            const findAsync = jest.fn().mockResolvedValue(cursor);
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync });
            return { cursor, findAsync };
        }

        test('looks the references up in one Group\'s roster and returns those found', async () => {
            const { findAsync } = mockCursor([
                { member: { entity: { _uuid: 'Patient/p-1' } } },
                { member: { entity: { _uuid: 'Patient/p-2' } } }
            ]);

            const found = await repository.findMemberReferencesInGroupAsync({
                base_version: '4_0_0',
                groupUuid: 'g-1',
                memberReferences: ['Patient/p-1', 'Patient/p-2', 'Patient/p-3']
            });

            expect(found).toEqual(['Patient/p-1', 'Patient/p-2']);
            expect(findAsync).toHaveBeenCalledWith({
                query: { groupUuid: 'g-1', 'member.entity._uuid': { $in: ['Patient/p-1', 'Patient/p-2', 'Patient/p-3'] } },
                options: { projection: { 'member.entity._uuid': 1, _id: 0 } }
            });
        });

        test('does not query when there is nothing to look for', async () => {
            mockDatabaseQueryFactory.createQuery = jest.fn();

            const found = await repository.findMemberReferencesInGroupAsync({
                base_version: '4_0_0', groupUuid: 'g-1', memberReferences: []
            });

            expect(found).toEqual([]);
            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
        });

        test('bounds the lookup when maxTimeMS is given and sets no limit otherwise', async () => {
            const { cursor } = mockCursor([]);

            await repository.findMemberReferencesInGroupAsync({
                base_version: '4_0_0', groupUuid: 'g-1', memberReferences: ['Patient/p-1'], maxTimeMS: 120000
            });
            expect(cursor.maxTimeMS).toHaveBeenCalledWith({ milliSecs: 120000 });

            cursor.maxTimeMS.mockClear();
            await repository.findMemberReferencesInGroupAsync({
                base_version: '4_0_0', groupUuid: 'g-1', memberReferences: ['Patient/p-1']
            });
            expect(cursor.maxTimeMS).not.toHaveBeenCalled();
        });
    });

    describe('removeMembersNotAtVersionAsync', () => {
        const requestInfo = { requestId: 'req-1', method: 'PATCH', headers: {} };

        function mockFind (rows) {
            const findAsyncMock = jest.fn().mockResolvedValue({ toArrayAsync: jest.fn().mockResolvedValue(rows) });
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: findAsyncMock });
            mockRemoveHelper.deleteManyAsync = jest.fn().mockResolvedValue(undefined);
            return findAsyncMock;
        }

        test('queries the group\'s rows whose versionId is not the given version, as an exact string', async () => {
            const findAsyncMock = mockFind([]);

            await repository.removeMembersNotAtVersionAsync({
                requestInfo, base_version: '4_0_0', groupUuid: 'group-1', versionId: 10
            });

            expect(mockDatabaseQueryFactory.createQuery).toHaveBeenCalledWith({
                resourceType: 'GroupMember',
                base_version: '4_0_0'
            });
            expect(findAsyncMock).toHaveBeenCalledWith({
                query: { groupUuid: 'group-1', 'meta.versionId': { $ne: '10' } }
            });
        });

        test('deletes the rows it found as DELETE tombstones and returns how many', async () => {
            const rows = [{ _uuid: 'row-1' }, { _uuid: 'row-2' }];
            mockFind(rows);

            const removed = await repository.removeMembersNotAtVersionAsync({
                requestInfo, base_version: '4_0_0', groupUuid: 'group-1', versionId: 3
            });

            expect(removed).toBe(2);
            expect(mockRemoveHelper.deleteManyAsync).toHaveBeenCalledTimes(1);
            const deleteArgs = mockRemoveHelper.deleteManyAsync.mock.calls[0][0];
            expect(deleteArgs.resources).toBe(rows);
            expect(deleteArgs.resourceType).toBe('GroupMember');
            expect(deleteArgs.requestInfo.method).toBe('DELETE');
        });

        test('does not call the remove helper when every row is at the version', async () => {
            mockFind([]);

            const removed = await repository.removeMembersNotAtVersionAsync({
                requestInfo, base_version: '4_0_0', groupUuid: 'group-1', versionId: 3
            });

            expect(removed).toBe(0);
            expect(mockRemoveHelper.deleteManyAsync).not.toHaveBeenCalled();
        });
    });

    describe('resolveMemberWritesAsync per-member request limit', () => {
        const addOf = (entityUuid, i) => ({ entity: { reference: 'Patient/1', _uuid: entityUuid }, period: { start: `20${10 + i}-01-01` }, op: 'add' });

        beforeEach(() => {
            Object.defineProperty(mockConfigManager, 'groupMemberMaxEntriesPerMember', { get: () => 2 });
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({
                findAsync: jest.fn().mockResolvedValue({ toArrayAsync: jest.fn().mockResolvedValue([]) })
            });
        });

        test('rejects more requests for one member than the limit before reading anything', async () => {
            const writeRequests = [0, 1, 2].map((i) => addOf('patient-1-uuid', i));

            await expect(
                repository.resolveMemberWritesAsync({ base_version: '4_0_0', groupUuid: 'group-a', writeRequests })
            ).rejects.toThrow('Group.member has 3 entries for one member, more than the 2 allowed');
            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
        });

        test('resolves requests at the limit for each member', async () => {
            const writeRequests = [addOf('patient-1-uuid', 0), addOf('patient-2-uuid', 0), addOf('patient-1-uuid', 1), addOf('patient-2-uuid', 1)];

            const resolved = await repository.resolveMemberWritesAsync({ base_version: '4_0_0', groupUuid: 'group-a', writeRequests });

            expect([...resolved.values()].map((write) => write.writeType)).toEqual(['create', 'create']);
        });
    });

    describe('applyResolvedMemberWritesAsync', () => {
        const requestInfo = { requestId: 'req-1' };

        function buildParams (resolvedMemberWrites) {
            return {
                requestInfo,
                base_version: '4_0_0',
                groupUuid: 'group-a',
                groupVersionId: 2,
                groupLastUpdated: new Date('2026-09-29T00:00:00.000Z'),
                sourceAssigningAuthority: 'bwell',
                securityTags: [],
                resolvedMemberWrites
            };
        }

        function resolvedWrite (reference, writeType) {
            return {
                writeRequest: { entity: { reference } },
                writeType,
                member: { entity: { reference } }
            };
        }

        beforeEach(() => {
            mockDatabaseBulkInserter.insertOneAsync = jest.fn().mockResolvedValue(undefined);
            mockDatabaseBulkInserter.replaceOneAsync = jest.fn().mockResolvedValue(undefined);
            mockDatabaseBulkInserter.executeAsync = jest.fn().mockResolvedValue([]);
        });

        test('stages creates/updates and flushes them before returning', async () => {
            const outcomes = await repository.applyResolvedMemberWritesAsync(buildParams(new Map([
                ['member-a-1', resolvedWrite('Patient/1', 'create')],
                ['member-a-2', resolvedWrite('Patient/2', 'update')]
            ])));

            expect(mockDatabaseBulkInserter.insertOneAsync).toHaveBeenCalledTimes(1);
            expect(mockDatabaseBulkInserter.replaceOneAsync).toHaveBeenCalledTimes(1);
            expect(mockDatabaseBulkInserter.executeAsync).toHaveBeenCalledWith({ requestInfo, base_version: '4_0_0' });
            expect(outcomes).toEqual([
                { reference: 'Patient/1', operation: 'create' },
                { reference: 'Patient/2', operation: 'update' }
            ]);
        });

        test('throws when any member write comes back with an issue', async () => {
            mockDatabaseBulkInserter.executeAsync.mockResolvedValue([
                { _uuid: 'member-a-1', resourceType: 'GroupMember', created: true },
                { _uuid: 'member-a-2', resourceType: 'GroupMember', created: false, issue: { severity: 'error', code: 'exception' } }
            ]);

            await expect(
                repository.applyResolvedMemberWritesAsync(buildParams(new Map([
                    ['member-a-1', resolvedWrite('Patient/1', 'create')],
                    ['member-a-2', resolvedWrite('Patient/2', 'create')]
                ])))
            ).rejects.toThrow('Error writing Group members');
        });

        test('does not flush when every write resolved to none', async () => {
            await repository.applyResolvedMemberWritesAsync(buildParams(new Map([
                ['member-a-1', resolvedWrite('Patient/1', 'none')]
            ])));

            expect(mockDatabaseBulkInserter.executeAsync).not.toHaveBeenCalled();
        });
    });

    describe('getMemberCursorAtAsync', () => {
        test('queries the GroupMember history collection, not the live one', async () => {
            const fakeCursor = {};
            mockResourceLocator.getHistoryCollectionAsync.mockResolvedValue({
                aggregate: jest.fn().mockReturnValue(fakeCursor)
            });

            const result = await repository.getMemberCursorAtAsync({
                base_version: '4_0_0',
                groupUuid: 'group-123',
                targetLastUpdated: new Date('2026-01-01T00:00:00.000Z')
            });

            expect(mockResourceLocatorFactory.createResourceLocator).toHaveBeenCalledWith({
                resourceType: 'GroupMember',
                base_version: '4_0_0'
            });
            expect(mockResourceLocator.getHistoryCollectionAsync).toHaveBeenCalled();
            expect(result).toBe(fakeCursor);
        });

        test('matches by groupUuid and lastUpdated <= target, sorts/groups by _uuid keeping the ' +
            'latest row, excludes DELETE tombstones, and unwraps to the plain resource', async () => {
            const aggregateMock = jest.fn().mockReturnValue({});
            mockResourceLocator.getHistoryCollectionAsync.mockResolvedValue({ aggregate: aggregateMock });
            const target = new Date('2026-01-01T00:00:00.000Z');

            await repository.getMemberCursorAtAsync({
                base_version: '4_0_0',
                groupUuid: 'group-123',
                targetLastUpdated: target
            });

            expect(aggregateMock).toHaveBeenCalledWith([
                {
                    $match: {
                        'resource.groupUuid': 'group-123',
                        'resource.meta.lastUpdated': { $lte: target }
                    }
                },
                // Key order/directions here must match customIndexes.js's
                // GroupMember_4_0_0_History compound index exactly, or MongoDB falls back to an
                // in-memory SORT/GROUP instead of walking the index directly.
                {
                    $sort: {
                        'resource._uuid': 1,
                        'resource.meta.lastUpdated': -1,
                        _id: 1
                    }
                },
                {
                    $group: {
                        _id: '$resource._uuid',
                        latest: { $first: '$$ROOT' }
                    }
                },
                {
                    $match: {
                        'latest.request.method': { $ne: 'DELETE' }
                    }
                },
                {
                    $replaceRoot: { newRoot: '$latest.resource' }
                }
            ]);
        });

        test('propagates rejection from getHistoryCollectionAsync instead of swallowing it', async () => {
            const error = new Error('history collection unavailable');
            mockResourceLocator.getHistoryCollectionAsync.mockRejectedValue(error);

            await expect(
                repository.getMemberCursorAtAsync({
                    base_version: '4_0_0',
                    groupUuid: 'group-123',
                    targetLastUpdated: new Date()
                })
            ).rejects.toThrow('history collection unavailable');
        });

        test('adds a resource._uuid > afterUuid bound and a maxTimeMS option when resuming a ' +
            'stream past a mid-read failure', async () => {
            const aggregateMock = jest.fn().mockReturnValue({});
            mockResourceLocator.getHistoryCollectionAsync.mockResolvedValue({ aggregate: aggregateMock });
            const target = new Date('2026-01-01T00:00:00.000Z');

            await repository.getMemberCursorAtAsync({
                base_version: '4_0_0',
                groupUuid: 'group-123',
                targetLastUpdated: target,
                afterUuid: 'row-uuid-5',
                maxTimeMS: 60000
            });

            const [pipeline, options] = aggregateMock.mock.calls[0];
            expect(pipeline[0].$match).toEqual({
                'resource.groupUuid': 'group-123',
                'resource.meta.lastUpdated': { $lte: target },
                'resource._uuid': { $gt: 'row-uuid-5' }
            });
            expect(options).toEqual({ maxTimeMS: 60000 });
        });

        test('passes no options argument when maxTimeMS is not given', async () => {
            const aggregateMock = jest.fn().mockReturnValue({});
            mockResourceLocator.getHistoryCollectionAsync.mockResolvedValue({ aggregate: aggregateMock });

            await repository.getMemberCursorAtAsync({
                base_version: '4_0_0',
                groupUuid: 'group-123',
                targetLastUpdated: new Date()
            });

            expect(aggregateMock.mock.calls[0]).toHaveLength(1);
        });
    });

    describe('findGroupUuidsByMemberQueryAsync', () => {
        const query = { 'member.entity._uuid': { $in: ['Patient/u1'] } };

        function mockCursor () {
            const cursor = {
                toArrayAsync: jest.fn().mockResolvedValue([
                    { groupUuid: 'group-1' },
                    { groupUuid: 'group-2' },
                    { groupUuid: 'group-1' }
                ]),
                explainAsync: jest.fn().mockResolvedValue([{ queryPlanner: { namespace: 'fhir.GroupMember_4_0_0' } }]),
                getCollection: jest.fn().mockReturnValue('GroupMember_4_0_0')
            };
            const findAsyncMock = jest.fn().mockResolvedValue(cursor);
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: findAsyncMock });
            return { cursor, findAsyncMock };
        }

        test('runs the member predicate on GroupMember, projects only groupUuid, and de-dupes', async () => {
            const { findAsyncMock } = mockCursor();

            const result = await repository.findGroupUuidsByMemberQueryAsync({ base_version: '4_0_0', query });

            expect(mockDatabaseQueryFactory.createQuery).toHaveBeenCalledWith({
                resourceType: 'GroupMember',
                base_version: '4_0_0'
            });
            expect(findAsyncMock).toHaveBeenCalledTimes(1);
            expect(findAsyncMock).toHaveBeenCalledWith({
                query,
                options: { projection: { groupUuid: 1, _id: 0 } }
            });
            expect(result.groupUuids).toEqual(['group-1', 'group-2']);
        });

        test('does not explain unless asked to', async () => {
            const { cursor } = mockCursor();

            const result = await repository.findGroupUuidsByMemberQueryAsync({ base_version: '4_0_0', query });

            expect(cursor.explainAsync).not.toHaveBeenCalled();
            expect(result.explainedQuery).toBeUndefined();
        });

        test('explains and reads rows from the same single cursor when explain is set', async () => {
            const { cursor, findAsyncMock } = mockCursor();

            const result = await repository.findGroupUuidsByMemberQueryAsync({ base_version: '4_0_0', query, explain: true });

            expect(findAsyncMock).toHaveBeenCalledTimes(1);
            expect(cursor.explainAsync).toHaveBeenCalledTimes(1);
            expect(cursor.toArrayAsync).toHaveBeenCalledTimes(1);
            expect(cursor.explainAsync.mock.invocationCallOrder[0])
                .toBeLessThan(cursor.toArrayAsync.mock.invocationCallOrder[0]);
            expect(result.groupUuids).toEqual(['group-1', 'group-2']);
            expect(result.explainedQuery.queryItem).toMatchObject({
                query,
                resourceType: 'GroupMember',
                collectionName: 'GroupMember_4_0_0'
            });
            expect(result.explainedQuery.options).toEqual({ projection: { groupUuid: 1, _id: 0 } });
            expect(result.explainedQuery.explanations).toEqual([{ queryPlanner: { namespace: 'fhir.GroupMember_4_0_0' } }]);
            expect(result.explainedQuery.columns).toEqual(new Set(['member.entity._uuid']));
        });
    });

    describe('cascadeDeleteForGroupAsync', () => {
        const requestInfo = { requestId: 'req-1', method: 'DELETE', user: 'u', headers: {} };
        const makeRow = (n) => ({
            resourceType: 'GroupMember',
            id: `m-${n}`,
            _uuid: `m-${n}`,
            groupUuid: 'group-1',
            meta: { versionId: '2', lastUpdated: new Date('2026-01-01T00:00:00.000Z') },
            member: { entity: { _uuid: `p-${n}` } }
        });

        let findAsyncMock;

        /**
         * @param {Array<Array<Object>>} rounds - rows returned by successive find calls; an empty
         *   array is appended automatically so the loop terminates
         */
        function mockRounds(rounds) {
            findAsyncMock = jest.fn();
            for (const rows of [...rounds, []]) {
                findAsyncMock.mockResolvedValueOnce({ toArrayAsync: jest.fn().mockResolvedValue(rows) });
            }
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: findAsyncMock });
            mockRemoveHelper.deleteManyAsync = jest.fn().mockImplementation(async ({ resources }) => resources.length);
        }

        test('re-queries until the roster is empty, deleting one batchSize batch at a time', async () => {
            mockRounds([[makeRow(1), makeRow(2)], [makeRow(3), makeRow(4)], [makeRow(5)]]);

            const deleted = await repository.cascadeDeleteForGroupAsync({
                requestInfo, base_version: '4_0_0', groupUuid: 'group-1'
            });

            expect(deleted).toBe(5);
            expect(findAsyncMock).toHaveBeenCalledTimes(4);
            for (const call of findAsyncMock.mock.calls) {
                expect(call[0]).toEqual({
                    query: { groupUuid: 'group-1' },
                    options: { limit: 2, projection: { _id: 0 } }
                });
            }
            const batchSizes = mockRemoveHelper.deleteManyAsync.mock.calls.map(c => c[0].resources.length);
            expect(batchSizes).toEqual([2, 2, 1]);
        });

        test('returns 0 and deletes nothing when the Group has no member rows', async () => {
            mockRounds([]);

            const deleted = await repository.cascadeDeleteForGroupAsync({
                requestInfo, base_version: '4_0_0', groupUuid: 'group-1'
            });

            expect(deleted).toBe(0);
            expect(mockRemoveHelper.deleteManyAsync).not.toHaveBeenCalled();
        });

        test('hands the live rows to RemoveHelper unchanged, so each tombstone is the row\'s own last-known state', async () => {
            const row = makeRow(1);
            const snapshot = JSON.parse(JSON.stringify(row));
            mockRounds([[row]]);

            await repository.cascadeDeleteForGroupAsync({ requestInfo, base_version: '4_0_0', groupUuid: 'group-1' });

            const [{ resources }] = mockRemoveHelper.deleteManyAsync.mock.calls[0];
            expect(resources).toEqual([row]);
            expect(resources[0]).toBe(row);
            expect(JSON.parse(JSON.stringify(row))).toEqual(snapshot);
        });

        test('calls RemoveHelper as a batch delete with the DELETE method and without preserveLastUpdated', async () => {
            mockRounds([[makeRow(1)]]);

            await repository.cascadeDeleteForGroupAsync({
                requestInfo: { ...requestInfo, method: 'PATCH' }, base_version: '4_0_0', groupUuid: 'group-1'
            });

            const [args] = mockRemoveHelper.deleteManyAsync.mock.calls[0];
            expect(args.requestInfo.method).toBe('DELETE');
            expect(args.requestInfo.requestId).toBe('req-1');
            expect(args.resourceType).toBe('GroupMember');
            expect(args.base_version).toBe('4_0_0');
            expect(args.skipAccessLogAndPostSave).toBe(true);
            expect(args).not.toHaveProperty('preserveLastUpdated');
        });

        test('logs the comma-separated ids of the members each batch deleted', async () => {
            mockRounds([[makeRow(1), makeRow(2)], [makeRow(3)]]);

            await repository.cascadeDeleteForGroupAsync({ requestInfo, base_version: '4_0_0', groupUuid: 'group-1' });

            expect(logInfo).toHaveBeenCalledWith('Cascade deleted GroupMember rows for Group', {
                groupUuid: 'group-1', deleted: 2, totalDeleted: 2, memberUuids: 'm-1,m-2'
            });
            expect(logInfo).toHaveBeenCalledWith('Cascade deleted GroupMember rows for Group', {
                groupUuid: 'group-1', deleted: 1, totalDeleted: 3, memberUuids: 'm-3'
            });
            expect(logInfo).toHaveBeenCalledWith('Cascade delete of GroupMember rows for Group finished', {
                groupUuid: 'group-1', totalDeleted: 3
            });
        });

        test('deletes the batches sequentially: the next batch is not queried until the previous is deleted', async () => {
            mockRounds([[makeRow(1), makeRow(2)], [makeRow(3)]]);
            const events = [];
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({
                findAsync: jest.fn().mockImplementation(async (args) => {
                    events.push('find');
                    return await findAsyncMock(args);
                })
            });
            mockRemoveHelper.deleteManyAsync = jest.fn().mockImplementation(async ({ resources }) => {
                events.push('delete');
                return resources.length;
            });

            await repository.cascadeDeleteForGroupAsync({ requestInfo, base_version: '4_0_0', groupUuid: 'group-1' });

            expect(events).toEqual(['find', 'delete', 'find', 'delete', 'find']);
        });

        describe('after a pass that deleted nothing', () => {
            beforeEach(() => {
                jest.useFakeTimers();
            });

            afterEach(() => {
                jest.useRealTimers();
            });

            test('treats rows already deleted by a concurrent or retried delete as done instead of failing', async () => {
                // First pass finds rows another delete removes first (0 deleted), the re-query finds none
                mockRounds([[makeRow(1), makeRow(2)]]);
                mockRemoveHelper.deleteManyAsync = jest.fn().mockResolvedValue(0);

                const promise = repository.cascadeDeleteForGroupAsync({
                    requestInfo, base_version: '4_0_0', groupUuid: 'group-1'
                });
                await jest.advanceTimersByTimeAsync(100);
                const deleted = await promise;

                expect(deleted).toBe(0);
                expect(findAsyncMock).toHaveBeenCalledTimes(2);
            });

            test('waits before re-querying, doubling per consecutive pass and resetting after progress', async () => {
                mockRounds([[makeRow(1)], [makeRow(2)], [makeRow(3)], [makeRow(4)], [makeRow(5)]]);
                mockRemoveHelper.deleteManyAsync = jest.fn()
                    .mockResolvedValueOnce(0)
                    .mockResolvedValueOnce(0)
                    .mockResolvedValueOnce(0)
                    .mockResolvedValueOnce(1)
                    .mockResolvedValueOnce(0)
                    .mockResolvedValue(0);

                const promise = repository.cascadeDeleteForGroupAsync({
                    requestInfo, base_version: '4_0_0', groupUuid: 'group-1'
                });

                // Pass 1 deletes 0: no re-query until 100ms have passed
                await jest.advanceTimersByTimeAsync(99);
                expect(findAsyncMock).toHaveBeenCalledTimes(1);
                await jest.advanceTimersByTimeAsync(1);
                expect(findAsyncMock).toHaveBeenCalledTimes(2);

                // Pass 2 deletes 0: the wait doubles to 200ms
                await jest.advanceTimersByTimeAsync(199);
                expect(findAsyncMock).toHaveBeenCalledTimes(2);
                await jest.advanceTimersByTimeAsync(1);
                expect(findAsyncMock).toHaveBeenCalledTimes(3);

                // Pass 3 deletes 0: 400ms. Pass 4 then deletes 1 and goes straight on to pass 5
                await jest.advanceTimersByTimeAsync(399);
                expect(findAsyncMock).toHaveBeenCalledTimes(3);
                await jest.advanceTimersByTimeAsync(1);
                expect(findAsyncMock).toHaveBeenCalledTimes(5);

                // Pass 5 deletes 0: the wait is back to 100ms, not 800ms
                await jest.advanceTimersByTimeAsync(99);
                expect(findAsyncMock).toHaveBeenCalledTimes(5);
                await jest.advanceTimersByTimeAsync(1);
                expect(findAsyncMock).toHaveBeenCalledTimes(6);

                expect(await promise).toBe(1);
            });

            test('throws after 10 consecutive passes that delete nothing, leaving the Group for a retry', async () => {
                mockRounds(Array.from({ length: 12 }, (_, i) => [makeRow(i + 1)]));
                mockRemoveHelper.deleteManyAsync = jest.fn().mockResolvedValue(0);

                const promise = repository.cascadeDeleteForGroupAsync({
                    requestInfo, base_version: '4_0_0', groupUuid: 'group-1'
                });
                const assertion = expect(promise).rejects.toThrow(/no progress.*10 times in a row/);
                await jest.advanceTimersByTimeAsync(60000);
                await assertion;

                expect(findAsyncMock).toHaveBeenCalledTimes(10);
                expect(mockRemoveHelper.deleteManyAsync).toHaveBeenCalledTimes(10);
            });

            test('does not throw after 9 consecutive empty passes followed by progress', async () => {
                mockRounds(Array.from({ length: 10 }, (_, i) => [makeRow(i + 1)]));
                const deleteMock = jest.fn();
                for (let i = 0; i < 9; i++) {
                    deleteMock.mockResolvedValueOnce(0);
                }
                deleteMock.mockResolvedValueOnce(1);
                mockRemoveHelper.deleteManyAsync = deleteMock;

                const promise = repository.cascadeDeleteForGroupAsync({
                    requestInfo, base_version: '4_0_0', groupUuid: 'group-1'
                });
                await jest.advanceTimersByTimeAsync(60000);

                expect(await promise).toBe(1);
            });

            test('caps the wait at 2000ms', async () => {
                const rounds = Array.from({ length: 8 }, (_, i) => [makeRow(i + 1)]);
                mockRounds(rounds);
                mockRemoveHelper.deleteManyAsync = jest.fn().mockResolvedValue(0);

                const promise = repository.cascadeDeleteForGroupAsync({
                    requestInfo, base_version: '4_0_0', groupUuid: 'group-1'
                });
                // 100 + 200 + 400 + 800 + 1600 = 3100ms for the first five waits
                await jest.advanceTimersByTimeAsync(3100);
                expect(findAsyncMock).toHaveBeenCalledTimes(6);
                // The sixth wait would be 3200ms uncapped; capped, it is 2000ms
                await jest.advanceTimersByTimeAsync(2000);
                expect(findAsyncMock).toHaveBeenCalledTimes(7);

                await jest.advanceTimersByTimeAsync(10000);
                await promise;
            });
        });

        test('propagates a failed batch and stops without querying further batches', async () => {
            mockRounds([[makeRow(1), makeRow(2)], [makeRow(3)]]);
            mockRemoveHelper.deleteManyAsync = jest.fn()
                .mockResolvedValueOnce(2)
                .mockRejectedValueOnce(new Error('mongo down'));

            await expect(
                repository.cascadeDeleteForGroupAsync({ requestInfo, base_version: '4_0_0', groupUuid: 'group-1' })
            ).rejects.toThrow('mongo down');
            expect(findAsyncMock).toHaveBeenCalledTimes(2);
        });
    });
});
