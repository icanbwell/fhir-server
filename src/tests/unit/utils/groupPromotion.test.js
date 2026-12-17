'use strict';

const { describe, test, expect, jest, beforeEach } = require('@jest/globals');

const mockLogInfo = jest.fn();
jest.mock('../../../operations/common/logging', () => ({
    ...jest.requireActual('../../../operations/common/logging'),
    logInfo: (...args) => mockLogInfo(...args)
}));

const {
    isGroupOverLimit,
    getGroupLimitDecision,
    getGroupMemberLimitError,
    promoteExistingGroupIfNeeded
} = require('../../../utils/groupPromotion');
const { EXTERNAL_STORAGE_TAG_SYSTEM, EXTERNAL_STORAGE_TAG_CODE } = require('../../../utils/clickHouseGroupPreSave');
const { USE_EXTERNAL_STORAGE_HEADER } = require('../../../utils/contextDataBuilder');

function buildConfigManager ({
    enableExtendedGroup = true,
    enableClickHouse = false,
    mongoWithClickHouseResources = []
} = {}) {
    return { enableExtendedGroup, enableClickHouse, mongoWithClickHouseResources };
}

function buildGroupDoc ({ memberCount = 0, extended = false, clickHouseTagged = false } = {}) {
    return {
        resourceType: 'Group',
        member: Array.from({ length: memberCount }, (_, i) => ({ entity: { reference: `Patient/${i}` } })),
        _extended: extended,
        meta: {
            tag: clickHouseTagged
                ? [{ system: EXTERNAL_STORAGE_TAG_SYSTEM, code: EXTERNAL_STORAGE_TAG_CODE }]
                : []
        }
    };
}

const MEMBER_SHAPES_WITHOUT_REFERENCE = {
    identifierOnly: () => ({ entity: { identifier: { value: 'member-identifier' } } }),
    emptyEntity: () => ({ entity: {} }),
    noEntity: () => ({}),
    emptyReference: () => ({ entity: { reference: '' } }),
    nullEntry: () => null
};

/**
 * Replaces the members at `indexes` with one that has no usable entity.reference.
 */
function withoutReference (doc, indexes, shape = 'identifierOnly') {
    for (const index of indexes) {
        doc.member[index] = MEMBER_SHAPES_WITHOUT_REFERENCE[shape]();
    }
    return doc;
}

const SKIP_LOG_MESSAGE = 'Group kept embedded past the promotion limit';

/**
 * The logInfo calls that report a Group kept embedded past the promotion limit.
 */
function skipLogCalls () {
    return mockLogInfo.mock.calls.filter(([message]) => message === SKIP_LOG_MESSAGE);
}

const REJECT_LOG_MESSAGE = 'Group rejected over the non-promotable member limit';

/**
 * The logInfo calls that report a Group rejected for having more members than
 * groupNonPromotableMemberLimit.
 */
function rejectLogCalls () {
    return mockLogInfo.mock.calls.filter(([message]) => message === REJECT_LOG_MESSAGE);
}

beforeEach(() => {
    mockLogInfo.mockClear();
});

function requestInfoWithHeader (headerValue) {
    return headerValue === undefined ? { headers: {} } : { headers: { [USE_EXTERNAL_STORAGE_HEADER]: headerValue } };
}

describe('isGroupOverLimit', () => {
    test('false for a non-Group resource, regardless of member count', () => {
        const doc = { ...buildGroupDoc({ memberCount: 10 }), resourceType: 'Patient' };
        expect(isGroupOverLimit({ doc, configManager: buildConfigManager(), limit: 3 })).toBe(false);
    });

    test('false when ENABLE_EXTENDED_GROUP is disabled, regardless of member count', () => {
        const doc = buildGroupDoc({ memberCount: 10 });
        const configManager = buildConfigManager({ enableExtendedGroup: false });
        expect(isGroupOverLimit({ doc, configManager, limit: 3 })).toBe(false);
    });

    test('false when the Group is already extended (Mongo-native), regardless of member count', () => {
        const doc = buildGroupDoc({ memberCount: 10, extended: true });
        expect(isGroupOverLimit({ doc, configManager: buildConfigManager(), limit: 3 })).toBe(false);
    });

    test('true when over the limit and ClickHouse is not enabled for Group', () => {
        const doc = buildGroupDoc({ memberCount: 4 });
        const configManager = buildConfigManager({ enableClickHouse: true, mongoWithClickHouseResources: ['Patient'] });
        expect(isGroupOverLimit({ doc, configManager, limit: 3 })).toBe(true);
    });

    test('false when this request opts into ClickHouse via the useexternalstorage header, even without the persisted tag', () => {
        const doc = buildGroupDoc({ memberCount: 4 });
        const configManager = buildConfigManager({ enableClickHouse: true, mongoWithClickHouseResources: ['Group'] });
        const requestInfo = requestInfoWithHeader('true');
        expect(isGroupOverLimit({ doc, configManager, limit: 3, requestInfo })).toBe(false);
    });

    test('true when ClickHouse is enabled server-wide but neither this request\'s header nor the persisted tag opts this Group in', () => {
        const doc = buildGroupDoc({ memberCount: 4 });
        const configManager = buildConfigManager({ enableClickHouse: true, mongoWithClickHouseResources: ['Group'] });
        const requestInfo = requestInfoWithHeader(undefined);
        expect(isGroupOverLimit({ doc, configManager, limit: 3, requestInfo })).toBe(true);
    });

    test('false when the Group already carries the persisted ClickHouse tag, even though this request omits the header', () => {
        const doc = buildGroupDoc({ memberCount: 4, clickHouseTagged: true });
        const configManager = buildConfigManager({ enableClickHouse: true, mongoWithClickHouseResources: ['Group'] });
        const requestInfo = requestInfoWithHeader(undefined);
        expect(isGroupOverLimit({ doc, configManager, limit: 3, requestInfo })).toBe(false);
    });

    test('false when the Group carries the persisted ClickHouse tag even with no requestInfo at all', () => {
        const doc = buildGroupDoc({ memberCount: 4, clickHouseTagged: true });
        const configManager = buildConfigManager({ enableClickHouse: true, mongoWithClickHouseResources: ['Group'] });
        expect(isGroupOverLimit({ doc, configManager, limit: 3 })).toBe(false);
    });

    test('false when under the limit', () => {
        const doc = buildGroupDoc({ memberCount: 2 });
        expect(isGroupOverLimit({ doc, configManager: buildConfigManager(), limit: 3 })).toBe(false);
    });

    test('false when over the limit and a member has no entity.reference', () => {
        const doc = withoutReference(buildGroupDoc({ memberCount: 4 }), [1]);
        const configManager = buildConfigManager();
        expect(isGroupOverLimit({ doc, configManager, limit: 3 })).toBe(false);
    });
});

describe('getGroupLimitDecision', () => {
    const OVER_LIMIT = { overLimit: true, membersWithoutReference: 0 };
    const NOT_OVER_LIMIT = { overLimit: false, membersWithoutReference: 0 };
    const clickHouseGroupConfig = buildConfigManager({
        enableClickHouse: true,
        mongoWithClickHouseResources: ['Group']
    });

    test.each([
        {
            name: 'a non-Group resource',
            doc: {
                ...withoutReference(buildGroupDoc({ memberCount: 5 }), [1]),
                resourceType: 'Patient'
            },
            configManager: buildConfigManager(),
            expected: NOT_OVER_LIMIT
        },
        {
            name: 'ENABLE_EXTENDED_GROUP off',
            doc: withoutReference(buildGroupDoc({ memberCount: 5 }), [1]),
            configManager: buildConfigManager({ enableExtendedGroup: false }),
            expected: NOT_OVER_LIMIT
        },
        {
            name: 'an already extended Group',
            doc: withoutReference(buildGroupDoc({ memberCount: 5, extended: true }), [1]),
            configManager: buildConfigManager(),
            expected: NOT_OVER_LIMIT
        },
        {
            name: 'a ClickHouse-tracked Group',
            doc: withoutReference(buildGroupDoc({ memberCount: 5, clickHouseTagged: true }), [1]),
            configManager: clickHouseGroupConfig,
            expected: NOT_OVER_LIMIT
        },
        {
            name: 'a Group exactly at the limit with a member without entity.reference',
            doc: withoutReference(buildGroupDoc({ memberCount: 3 }), [1]),
            configManager: buildConfigManager(),
            expected: NOT_OVER_LIMIT
        },
        {
            name: 'a Group over the limit where every member has entity.reference',
            doc: buildGroupDoc({ memberCount: 4 }),
            configManager: buildConfigManager(),
            expected: OVER_LIMIT
        },
        {
            name: 'a Group over the limit where every member lacks entity.reference',
            doc: withoutReference(buildGroupDoc({ memberCount: 4 }), [0, 1, 2, 3]),
            configManager: buildConfigManager(),
            expected: { overLimit: false, membersWithoutReference: 4 }
        },
        {
            name: 'a Group whose member is not an array',
            doc: { ...buildGroupDoc({ memberCount: 0 }), member: 'not-an-array-over-the-limit' },
            configManager: buildConfigManager(),
            expected: NOT_OVER_LIMIT
        },
        ...Object.keys(MEMBER_SHAPES_WITHOUT_REFERENCE).map((shape) => ({
            name: `a Group over the limit with one member that has ${shape}`,
            doc: withoutReference(buildGroupDoc({ memberCount: 4 }), [2], shape),
            configManager: buildConfigManager(),
            expected: { overLimit: false, membersWithoutReference: 1 }
        }))
    ])('$name', ({ doc, configManager, expected }) => {
        expect(getGroupLimitDecision({ doc, configManager, limit: 3 })).toEqual(expected);
    });
});

describe('getGroupMemberLimitError', () => {
    const configManager = { ...buildConfigManager(), groupMemberPromotionLimit: 3, groupMemberLimit: 100 };

    test('returns a too-costly error when member[] exceeds groupMemberPromotionLimit, regardless of groupMemberLimit', () => {
        const error = getGroupMemberLimitError({ doc: buildGroupDoc({ memberCount: 4 }), configManager });

        expect(error.statusCode).toBe(400);
        expect(error.message).toBe('Group members count exceeds maximum (4 > 3)');
        expect(error.issue[0].code).toBe('too-costly');
        expect(error.issue[0].diagnostics).toContain('PATCH');
    });

    test('returns undefined for PATCH, which promotes the Group instead', () => {
        const doc = buildGroupDoc({ memberCount: 4 });
        expect(getGroupMemberLimitError({ doc, configManager, requestInfo: { method: 'PATCH' } })).toBeUndefined();
    });

    test('returns undefined at exactly groupMemberPromotionLimit', () => {
        expect(getGroupMemberLimitError({ doc: buildGroupDoc({ memberCount: 3 }), configManager })).toBeUndefined();
    });

    test('returns undefined when ENABLE_EXTENDED_GROUP is off', () => {
        const disabledConfigManager = { ...configManager, enableExtendedGroup: false };
        expect(getGroupMemberLimitError({ doc: buildGroupDoc({ memberCount: 4 }), configManager: disabledConfigManager })).toBeUndefined();
    });

    test('returns undefined for an extended Group (its member changes are rejected separately)', () => {
        const doc = buildGroupDoc({ memberCount: 4, extended: true });
        expect(getGroupMemberLimitError({ doc, configManager })).toBeUndefined();
    });

    test('returns undefined for a ClickHouse-tracked Group', () => {
        const doc = buildGroupDoc({ memberCount: 4, clickHouseTagged: true });
        const clickHouseConfigManager = { ...configManager, enableClickHouse: true, mongoWithClickHouseResources: ['Group'] };
        expect(getGroupMemberLimitError({ doc, configManager: clickHouseConfigManager })).toBeUndefined();
    });

    // PUT and $merge bodies reach the validator before the merge carries the stored Group's
    // storage markers onto them, so the markers are also read from the stored Group.
    test('returns undefined when the stored Group is extended, even if the incoming body is not marked', () => {
        const incoming = buildGroupDoc({ memberCount: 4 });
        const currentResource = buildGroupDoc({ memberCount: 0, extended: true });
        expect(getGroupMemberLimitError({ doc: incoming, configManager, currentResource })).toBeUndefined();
    });

    test('returns undefined when the stored Group is ClickHouse-tracked, even if the incoming body is not tagged', () => {
        const incoming = buildGroupDoc({ memberCount: 4 });
        const currentResource = buildGroupDoc({ memberCount: 0, clickHouseTagged: true });
        const clickHouseConfigManager = { ...configManager, enableClickHouse: true, mongoWithClickHouseResources: ['Group'] };
        expect(getGroupMemberLimitError({ doc: incoming, configManager: clickHouseConfigManager, currentResource })).toBeUndefined();
    });

    test('still returns the error when the stored Group is an ordinary embedded one', () => {
        const incoming = buildGroupDoc({ memberCount: 4 });
        const currentResource = buildGroupDoc({ memberCount: 2 });
        expect(getGroupMemberLimitError({ doc: incoming, configManager, currentResource }).issue[0].code).toBe('too-costly');
    });

    describe('a Group with a member without entity.reference', () => {
        function buildOverLimitDocWithoutReference () {
            const doc = withoutReference(buildGroupDoc({ memberCount: 4 }), [1]);
            return Object.assign(doc, { id: 'group-1' });
        }

        test('is not rejected and logs the skip once with the operation', () => {
            const doc = buildOverLimitDocWithoutReference();

            const error = getGroupMemberLimitError({ doc, configManager, operation: 'update' });

            expect(error).toBeUndefined();
            expect(skipLogCalls()).toEqual([[
                SKIP_LOG_MESSAGE,
                {
                    groupId: 'group-1',
                    operation: 'update',
                    memberCount: 4,
                    membersWithoutReference: 1
                }
            ]]);
        });

        test.each([
            { name: 'the caller passes no operation', args: {} },
            {
                name: 'the request is a PATCH',
                args: { operation: 'patch', requestInfo: { method: 'PATCH' } }
            },
            {
                name: 'the Group is exactly at the limit',
                args: { operation: 'update' },
                memberCount: 3
            }
        ])('is not rejected and logs nothing when $name', ({ args, memberCount = 4 }) => {
            const doc = Object.assign(
                withoutReference(buildGroupDoc({ memberCount }), [1]),
                { id: 'group-1' }
            );

            expect(getGroupMemberLimitError({ doc, configManager, ...args })).toBeUndefined();

            expect(skipLogCalls()).toEqual([]);
        });

        test('still rejects an over-limit Group where every member has a reference', () => {
            const error = getGroupMemberLimitError({
                doc: buildGroupDoc({ memberCount: 4 }), configManager, operation: 'update'
            });

            expect(error.issue[0].code).toBe('too-costly');
            expect(skipLogCalls()).toEqual([]);
        });
    });

    describe('a Group with a member without entity.reference, against groupNonPromotableMemberLimit', () => {
        const cappedConfigManager = { ...configManager, groupNonPromotableMemberLimit: 5 };

        function buildDocWithoutReference (memberCount) {
            return Object.assign(
                withoutReference(buildGroupDoc({ memberCount }), [1]),
                { id: 'group-1' }
            );
        }

        test.each([
            { name: 'a POST, PUT or $merge', args: { operation: 'update' } },
            { name: 'a PATCH', args: { operation: 'patch', requestInfo: { method: 'PATCH' } } },
            { name: 'a $validate, which passes no operation', args: {} }
        ])('is rejected with too-costly for $name and is not logged as kept embedded', ({ args }) => {
            const error = getGroupMemberLimitError({
                doc: buildDocWithoutReference(6), configManager: cappedConfigManager, ...args
            });

            expect(error.statusCode).toBe(400);
            expect(error.message).toBe('Group members count exceeds maximum (6 > 5)');
            expect(error.issue[0].code).toBe('too-costly');
            expect(skipLogCalls()).toEqual([]);
        });

        test.each([
            { name: 'a POST, PUT or $merge', args: { operation: 'update' } },
            { name: 'a PATCH', args: { operation: 'patch', requestInfo: { method: 'PATCH' } } }
        ])('logs the rejection once, with ids and counts only, for $name', ({ args }) => {
            getGroupMemberLimitError({
                doc: buildDocWithoutReference(6), configManager: cappedConfigManager, ...args
            });

            expect(rejectLogCalls()).toEqual([[
                REJECT_LOG_MESSAGE,
                {
                    groupId: 'group-1',
                    operation: args.operation,
                    memberCount: 6,
                    membersWithoutReference: 1,
                    limit: 5
                }
            ]]);
        });

        test('logs no rejection for a $validate, which passes no operation', () => {
            getGroupMemberLimitError({ doc: buildDocWithoutReference(6), configManager: cappedConfigManager });

            expect(rejectLogCalls()).toEqual([]);
        });

        test('points the caller at entity.reference, not at adding more members with PATCH', () => {
            const error = getGroupMemberLimitError({
                doc: buildDocWithoutReference(6), configManager: cappedConfigManager, operation: 'update'
            });

            expect(error.issue[0].diagnostics).toContain('entity.reference');
            expect(error.issue[0].diagnostics).not.toContain('Use PATCH');
        });

        test('is not rejected at exactly the cap, and logs the skip once and no rejection', () => {
            const error = getGroupMemberLimitError({
                doc: buildDocWithoutReference(5), configManager: cappedConfigManager, operation: 'update'
            });

            expect(error).toBeUndefined();
            expect(skipLogCalls()).toHaveLength(1);
            expect(rejectLogCalls()).toEqual([]);
        });

        test('does not apply to a Group where every member has a reference', () => {
            const doc = buildGroupDoc({ memberCount: 6 });

            const error = getGroupMemberLimitError({ doc, configManager: cappedConfigManager });
            const patchError = getGroupMemberLimitError({
                doc, configManager: cappedConfigManager, requestInfo: { method: 'PATCH' }
            });

            expect(error.message).toBe('Group members count exceeds maximum (6 > 3)');
            expect(patchError).toBeUndefined();
        });

        test.each([
            {
                name: 'ENABLE_EXTENDED_GROUP is off',
                configManager: { ...cappedConfigManager, enableExtendedGroup: false },
                extended: false
            },
            {
                name: 'the Group is already extended',
                configManager: cappedConfigManager,
                extended: true
            }
        ])('is not rejected when $name', ({ configManager: configManagerUnderTest, extended }) => {
            const doc = withoutReference(buildGroupDoc({ memberCount: 6, extended }), [1]);

            expect(getGroupMemberLimitError({ doc, configManager: configManagerUnderTest })).toBeUndefined();
        });
    });
});

describe('promoteExistingGroupIfNeeded', () => {
    const requestInfo = { headers: {} };

    function buildPromotableDoc (versionId) {
        const doc = buildGroupDoc({ memberCount: 4 });
        return Object.assign(doc, {
            id: 'group-1',
            _uuid: 'group-uuid-1',
            _sourceAssigningAuthority: 'test-authority',
            meta: { versionId, lastUpdated: new Date(), security: [], tag: [] }
        });
    }

    function buildRepository () {
        return {
            removeMembersNotAtVersionAsync: jest.fn().mockResolvedValue(0),
            resolveMemberWritesAsync: jest.fn().mockResolvedValue(new Map()),
            applyResolvedMemberWritesAsync: jest.fn().mockResolvedValue([])
        };
    }

    test('deletes the rows stamped with any other version than the one it claims before writing the roster', async () => {
        const doc = buildPromotableDoc('7');
        const mongoGroupMemberRepository = buildRepository();
        const configManager = { ...buildConfigManager(), groupMemberPromotionLimit: 3 };

        await promoteExistingGroupIfNeeded({
            doc, requestInfo, base_version: '4_0_0', configManager, mongoGroupMemberRepository
        });

        expect(mongoGroupMemberRepository.removeMembersNotAtVersionAsync).toHaveBeenCalledWith({
            requestInfo, base_version: '4_0_0', groupUuid: 'group-uuid-1', versionId: 7
        });
        const deleteOrder = mongoGroupMemberRepository.removeMembersNotAtVersionAsync.mock.invocationCallOrder[0];
        const resolveOrder = mongoGroupMemberRepository.resolveMemberWritesAsync.mock.invocationCallOrder[0];
        const writeOrder = mongoGroupMemberRepository.applyResolvedMemberWritesAsync.mock.invocationCallOrder[0];
        expect(deleteOrder).toBeLessThan(resolveOrder);
        expect(resolveOrder).toBeLessThan(writeOrder);
        expect(doc._extended).toBe(true);
        expect(doc.member).toBeUndefined();
    });

    test('keeps a Group with an unreferenced member embedded and logs the skip', async () => {
        const doc = buildPromotableDoc('7');
        doc.member[1] = { entity: { identifier: { value: 'private-member-id' } } };
        const mongoGroupMemberRepository = buildRepository();
        const configManager = { ...buildConfigManager(), groupMemberPromotionLimit: 3 };

        const result = await promoteExistingGroupIfNeeded({
            doc, requestInfo, base_version: '4_0_0', configManager, mongoGroupMemberRepository
        });

        expect(result).toBeUndefined();
        expect(mongoGroupMemberRepository.removeMembersNotAtVersionAsync).not.toHaveBeenCalled();
        expect(mongoGroupMemberRepository.resolveMemberWritesAsync).not.toHaveBeenCalled();
        expect(mongoGroupMemberRepository.applyResolvedMemberWritesAsync).not.toHaveBeenCalled();
        expect(doc.member).toHaveLength(4);
        expect(doc._extended).toBe(false);
        expect(skipLogCalls()).toEqual([[
            SKIP_LOG_MESSAGE,
            { groupId: 'group-1', operation: 'patch', memberCount: 4, membersWithoutReference: 1 }
        ]]);
        expect(JSON.stringify(mockLogInfo.mock.calls)).not.toContain('private-member-id');
    });

    test('promotes without a skip log when every member has an entity.reference', async () => {
        const doc = buildPromotableDoc('7');
        const mongoGroupMemberRepository = buildRepository();
        const configManager = { ...buildConfigManager(), groupMemberPromotionLimit: 3 };

        const result = await promoteExistingGroupIfNeeded({
            doc, requestInfo, base_version: '4_0_0', configManager, mongoGroupMemberRepository
        });

        expect(result).toBeInstanceOf(Map);
        expect(doc._extended).toBe(true);
        expect(skipLogCalls()).toEqual([]);
    });

    test('logs no skip at exactly the limit, even with an unreferenced member', async () => {
        const doc = withoutReference(buildGroupDoc({ memberCount: 3 }), [1]);
        const mongoGroupMemberRepository = buildRepository();
        const configManager = { ...buildConfigManager(), groupMemberPromotionLimit: 3 };

        const result = await promoteExistingGroupIfNeeded({
            doc, requestInfo, base_version: '4_0_0', configManager, mongoGroupMemberRepository
        });

        expect(result).toBeUndefined();
        expect(skipLogCalls()).toEqual([]);
    });

    test('does nothing, and deletes nothing, when the Group is not over the limit', async () => {
        const doc = buildGroupDoc({ memberCount: 3 });
        const mongoGroupMemberRepository = buildRepository();
        const configManager = { ...buildConfigManager(), groupMemberPromotionLimit: 3 };

        const result = await promoteExistingGroupIfNeeded({
            doc, requestInfo, base_version: '4_0_0', configManager, mongoGroupMemberRepository
        });

        expect(result).toBeUndefined();
        expect(mongoGroupMemberRepository.removeMembersNotAtVersionAsync).not.toHaveBeenCalled();
    });

    test('does nothing for an already-extended Group', async () => {
        const doc = buildGroupDoc({ memberCount: 4, extended: true });
        const mongoGroupMemberRepository = buildRepository();
        const configManager = { ...buildConfigManager(), groupMemberPromotionLimit: 3 };

        await promoteExistingGroupIfNeeded({
            doc, requestInfo, base_version: '4_0_0', configManager, mongoGroupMemberRepository
        });

        expect(mongoGroupMemberRepository.removeMembersNotAtVersionAsync).not.toHaveBeenCalled();
    });
});
