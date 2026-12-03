'use strict';

/**
 * Bug-hunting tests for GroupMemberPatchStrategy
 *
 * Targets:
 * 1. MEMBER_PREFIX path collision: startsWith('/member') matches '/memberOf', '/membership' etc.
 * 2. Null safety: missing _sourceAssigningAuthority
 */
const { describe, test, expect, beforeEach, jest: jestGlobal } = require('@jest/globals');

// Mock logging to avoid console noise
jestGlobal.mock('../../../../../operations/common/logging', () => ({
    logInfo: jestGlobal.fn(),
    logDebug: jestGlobal.fn(),
    logError: jestGlobal.fn(),
    logWarn: jestGlobal.fn()
}));

const { GroupMemberPatchStrategy } = require('../../../../../operations/patch/strategies/groupMemberPatchStrategy');

describe('GroupMemberPatchStrategy — Bug Detection', () => {
    let strategy;
    let mockPostSaveHandlerFactory;
    let mockConfigManager;

    beforeEach(() => {
        mockPostSaveHandlerFactory = {
            getHandlers: jestGlobal.fn().mockReturnValue([{ writeEventsAsync: jestGlobal.fn() }])
        };
        mockConfigManager = {
            groupPatchOperationsLimit: 5000
        };
        strategy = new GroupMemberPatchStrategy({
            postSaveHandlerFactory: mockPostSaveHandlerFactory,
            configManager: mockConfigManager,
            mongoGroupMemberRepository: { applyResolvedMemberWritesAsync: jestGlobal.fn() }
        });
    });

    describe('BUG: MEMBER_PREFIX path collision with startsWith("/member")', () => {
        /**
         * BUG: PATCH_PATHS.MEMBER_PREFIX = '/member'
         * Line 66: op.path.startsWith(PATCH_PATHS.MEMBER_PREFIX) matches '/memberOf', '/membership', etc.
         *
         * A PATCH operation on '/memberOf' (a hypothetical field or future FHIR extension)
         * would be incorrectly classified as a member operation.
         */
        test('paths starting with "/member" but NOT member paths should NOT be classified as memberOps', () => {
            const patchContent = [
                { op: 'replace', path: '/memberOf', value: 'some-value' }
            ];

            const result = strategy.detectMemberOperations({
                patchContent,
                resourceType: 'Group'
            });

            // EXPECTED: correct behavior (will fail until bug is fixed)
            // '/memberOf' is NOT a member operation path — it should not be classified as one.
            // The prefix check should use '/member/' or exact match, not startsWith('/member').
            expect(result).toBeNull();
        });

        test('/membership path should NOT be classified as a member operation', () => {
            const patchContent = [
                { op: 'add', path: '/membership', value: 'group-A' }
            ];

            const result = strategy.detectMemberOperations({
                patchContent,
                resourceType: 'Group'
            });

            expect(result).toBeNull();
        });

        test('mixed ops with /memberOf should treat /memberOf as a non-member operation', () => {
            const patchContent = [
                { op: 'replace', path: '/name', value: 'New Name' },
                { op: 'replace', path: '/memberOf', value: 'other-group' }
            ];

            const result = strategy.detectMemberOperations({
                patchContent,
                resourceType: 'Group'
            });

            expect(result).toBeNull();
        });
    });

    describe('BUG: enrichMemberReferences with undefined sourceAssigningAuthority', () => {
        /**
         * When foundResource._sourceAssigningAuthority is undefined,
         * enrichMemberReferences generates UUIDs with "undefined" in the seed string.
         * This creates non-deterministic/incorrect UUIDs.
         */
        test('undefined _sourceAssigningAuthority should throw or use empty string instead of "undefined"', () => {
            const memberOperations = [
                { op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/abc' } } }
            ];

            // EXPECTED: correct behavior (will fail until bug is fixed)
            // When _sourceAssigningAuthority is undefined, the operation should either:
            // - Throw an error indicating the missing field, OR
            // - Use an empty string/default value (not the literal string "undefined")
            // Currently it silently generates a UUID from "abc|undefined" which is data corruption.
            expect(() =>
                strategy.prepareClickHouseMemberWrites({
                    resourceType: 'Group',
                    memberOperations,
                    foundResource: {
                        id: 'group-1',
                        resourceType: 'Group'
                    }
                })
            ).toThrow();
        });
    });
});
