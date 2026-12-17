const { describe, test, expect } = require('@jest/globals');
const {
    DELEGATED_ACCESS_REASON,
    allowDecision,
    refuseDecision,
    delegatedOperationKind
} = require('../../../utils/delegatedAccessDecision');

describe('delegatedAccessDecision', () => {
    describe('delegatedOperationKind', () => {
        test.each([
            ['c', 'write'],
            ['u', 'write'],
            ['d', 'write'],
            ['r', 'read'],
            ['s', 'read'],
            ['rs', 'read'],
            ['read', 'read'],
            ['write', 'write']
        ])('maps %s to %s', (accessRequested, expected) => {
            expect(delegatedOperationKind(accessRequested)).toBe(expected);
        });
    });

    describe('DELEGATED_ACCESS_REASON', () => {
        test('is frozen and carries every reason', () => {
            expect(Object.isFrozen(DELEGATED_ACCESS_REASON)).toBe(true);
            expect(Object.values(DELEGATED_ACCESS_REASON).sort()).toStrictEqual(
                [
                    'writes_disabled',
                    'operation_not_allowed',
                    'delete_refused',
                    'organization_actor_write',
                    'no_consent',
                    'consent_not_active',
                    'scope_missing',
                    'resource_type_not_permitted',
                    'sensitive_label_denied',
                    'sensitive_label_not_permitted',
                    'unclassified_stored',
                    'own_consent_write',
                    'write_filter_not_satisfied'
                ].sort()
            );
        });
    });

    describe('decision factories', () => {
        test('allowDecision is frozen and allows with no reason', () => {
            const decision = allowDecision();
            expect(decision).toStrictEqual({ allowed: true, reason: null });
            expect(Object.isFrozen(decision)).toBe(true);
        });

        test('refuseDecision is frozen and carries the reason', () => {
            const decision = refuseDecision(DELEGATED_ACCESS_REASON.NO_CONSENT);
            expect(decision).toStrictEqual({ allowed: false, reason: 'no_consent' });
            expect(Object.isFrozen(decision)).toBe(true);
        });
    });
});
