const { describe, test, expect, beforeEach, jest: jestGlobal } = require('@jest/globals');

/**
 * Unit tests for the real DelegatedAccessScopeManager (src/operations/security/
 * delegatedAccessScopeManager.js), composed with the real DelegatedAccessRulesManager letters
 * check. Only the Consent lookup (hasValidConsentAsync, getFilteringRulesAsync), which reads the
 * database, is stubbed.
 *
 * decideAccessAsync's job: guard against a missing actor/personIdFromJwtToken, find the Consent,
 * exempt an Organization actor, and apply the Consent's letters for the resource type to the
 * letters it enforces (always the write letters, the read letters only when the read flag is on).
 */
jestGlobal.mock('../../../../utils/assertType', () => ({
    assertIsValid: () => {},
    assertTypeEquals: () => {}
}));

const { DelegatedAccessScopeManager } = require('../../../../operations/security/delegatedAccessScopeManager');
const { DelegatedAccessRulesManager } = require('../../../../utils/delegatedAccessRulesManager');

const DENIED = { allowed: false, reason: 'resource_type_not_permitted' };
const ALLOWED = { allowed: true, reason: null };
const NO_CONSENT = { allowed: false, reason: 'no_consent' };

describe('DelegatedAccessScopeManager', () => {
    let rulesManager;
    let configManager;
    let manager;

    const useConsent = (filteringRules) => {
        rulesManager.hasValidConsentAsync = jestGlobal.fn().mockResolvedValue(!!filteringRules);
        rulesManager.getFilteringRulesAsync = jestGlobal.fn().mockResolvedValue({ filteringRules });
    };
    const rulesWith = (entries) => ({ consentId: 'consent-1', resourcePermissions: new Map(entries) });

    beforeEach(() => {
        rulesManager = new DelegatedAccessRulesManager({
            configManager: {},
            databaseQueryFactory: {},
            customTracer: {}
        });
        configManager = {
            enableDelegatedReadConsentResourcePermissions: false
        };
        manager = new DelegatedAccessScopeManager({
            delegatedAccessRulesManager: rulesManager,
            configManager
        });
        useConsent(rulesWith([['Observation', ['r', 's']]]));
    });

    describe('decideAccessAsync', () => {
        const actor = { reference: 'RelatedPerson/rp-1' };
        const decide = (overrides = {}) =>
            manager.decideAccessAsync({
                actor,
                personIdFromJwtToken: 'person-1',
                base_version: '4_0_0',
                resourceType: 'Observation',
                accessRequested: 'read',
                ...overrides
            });

        test.each([
            ['null actor', { actor: null }],
            ['undefined actor', { actor: undefined }],
            ['null personIdFromJwtToken', { personIdFromJwtToken: null }],
            ['empty personIdFromJwtToken', { personIdFromJwtToken: '' }],
            ['missing personIdFromJwtToken', { personIdFromJwtToken: undefined }]
        ])('%s is refused with no_consent without consulting the rules manager', async (_label, overrides) => {
            const result = await decide(overrides);

            expect(result).toEqual(NO_CONSENT);
            expect(rulesManager.hasValidConsentAsync).not.toHaveBeenCalled();
        });

        test('no Consent is refused with no_consent', async () => {
            useConsent(null);

            expect(await decide()).toEqual(NO_CONSENT);
        });

        test('looks the Consent up through hasValidConsentAsync with the version', async () => {
            await decide();

            expect(rulesManager.hasValidConsentAsync).toHaveBeenCalledWith({
                actor,
                personIdFromJwtToken: 'person-1',
                base_version: '4_0_0'
            });
        });

        test.each([
            ['read flag off: read of a type the Consent does not list', false, 'read', 'Condition', ALLOWED],
            ['read flag off: s of a type the Consent does not list', false, 's', 'Condition', ALLOWED],
            ['read flag on: read of a listed type', true, 'read', 'Observation', ALLOWED],
            ['read flag on: rs of a listed type', true, 'rs', 'Observation', ALLOWED],
            ['read flag on: read of a type the Consent does not list', true, 'read', 'Condition', DENIED],
            ['read flag on: r of a type the Consent does not list', true, 'r', 'Condition', DENIED],
            ['write letter u on a type without u, flag off', false, 'u', 'Observation', DENIED],
            ['write letter c on a type without c, flag on', true, 'c', 'Observation', DENIED],
            ['legacy write on a type without c and u', false, 'write', 'Observation', DENIED],
            ['write letter d on a type without d', false, 'd', 'Observation', DENIED],
            ['write letter c on an unlisted type', false, 'c', 'Condition', DENIED],
            ['mixed rc, flag off: only c is enforced and is missing', false, 'rc', 'Observation', DENIED],
            ['mixed rs with c missing, flag on', true, 'rsc', 'Observation', DENIED]
        ])('%s', async (_label, readFlag, accessRequested, resourceType, expected) => {
            configManager.enableDelegatedReadConsentResourcePermissions = readFlag;

            expect(await decide({ accessRequested, resourceType })).toEqual(expected);
        });

        test.each([
            ['an empty', '', false],
            ['an empty (read flag on)', '', true],
            ['an undefined', undefined, false],
            ['a null (read flag on)', null, true]
        ])('%s accessRequested is refused with resource_type_not_permitted', async (_label, accessRequested, readFlag) => {
            configManager.enableDelegatedReadConsentResourcePermissions = readFlag;
            useConsent(rulesWith([['Observation', ['c', 'r', 'u', 'd', 's']]]));

            expect(await decide({ accessRequested })).toEqual(DENIED);
        });

        test.each([
            ['c', ['c']],
            ['u', ['u']],
            ['d', ['d']],
            ['write', ['c', 'u']],
            ['cu', ['c', 'u']]
        ])('write access %s is allowed when the Consent lists every letter', async (accessRequested, letters) => {
            useConsent(rulesWith([['Observation', letters]]));

            expect(await decide({ accessRequested })).toEqual(ALLOWED);
        });

        test.each([
            ['read', false],
            ['read', true],
            ['c', false],
            ['u', true]
        ])('%s with the read flag %s is refused when resourcePermissions is undefined, except an unenforced read', async (accessRequested, readFlag) => {
            configManager.enableDelegatedReadConsentResourcePermissions = readFlag;
            useConsent({ consentId: 'consent-1' });
            const isWrite = accessRequested !== 'read';

            const result = await decide({ accessRequested });

            expect(result).toEqual(isWrite || readFlag ? DENIED : ALLOWED);
        });

        test.each([
            ['read', false],
            ['read', true],
            ['write', false],
            ['u', true],
            ['d', true]
        ])('an Organization actor is exempt from the letters check (%s, read flag %s)', async (accessRequested, readFlag) => {
            configManager.enableDelegatedReadConsentResourcePermissions = readFlag;
            useConsent({ consentId: null });

            const result = await decide({
                actor: { reference: 'Organization/org-1', isOrganizationActor: true },
                accessRequested,
                resourceType: 'Condition'
            });

            expect(result).toEqual(ALLOWED);
        });

        test('an Organization actor with no Consent found is still refused with no_consent', async () => {
            useConsent(null);

            const result = await decide({
                actor: { reference: 'Organization/org-1', isOrganizationActor: true }
            });

            expect(result).toEqual(NO_CONSENT);
        });
    });
});
