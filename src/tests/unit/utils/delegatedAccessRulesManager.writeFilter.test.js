const { describe, beforeEach, test, expect, jest } = require('@jest/globals');

jest.mock('../../../operations/common/logging', () => ({
    ...jest.requireActual('../../../operations/common/logging'),
    logError: jest.fn(),
    logWarn: jest.fn()
}));

const { logError, logWarn } = require('../../../operations/common/logging');
const { DELEGATED_ACCESS } = require('../../../constants');
const { DelegatedAccessRulesManager } = require('../../../utils/delegatedAccessRulesManager');
const { DELEGATED_ACCESS_REASON } = require('../../../utils/delegatedAccessDecision');

const { PERMISSION_SYSTEM, RESOURCE_TYPE_SYSTEM, FILTER_EXTENSION_URL, FILTER_EXPRESSION_LANGUAGE } =
    DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS;
const UUID_1 = '00000000-0000-5000-8000-000000000001';
const UUID_2 = '00000000-0000-5000-8000-000000000002';
const PATIENT_1 = `Patient/${UUID_1}`;
const PATIENT_2 = `Patient/${UUID_2}`;

/**
 * Builds an action naming the letter, filtered by the expression when one is given.
 */
const action = (letter, expression) => ({
    coding: [{ system: PERMISSION_SYSTEM, code: letter }],
    ...(expression
        ? {
            extension: [
                {
                    url: FILTER_EXTENSION_URL,
                    valueExpression: { language: FILTER_EXPRESSION_LANGUAGE, expression }
                }
            ]
        }
        : {})
});

/**
 * Builds a permit provision for a resource type.
 */
const permit = (resourceType, ...actions) => ({
    type: 'permit',
    class: [{ system: RESOURCE_TYPE_SYSTEM, code: resourceType }],
    action: actions
});

const questionnaireResponseFilter = (...references) => `QuestionnaireResponse?patient:exact=${references.join(',')}`;

describe('DelegatedAccessRulesManager write filters', () => {
    let manager;

    beforeEach(() => {
        manager = Object.create(DelegatedAccessRulesManager.prototype);
        logError.mockClear();
        logWarn.mockClear();
    });

    describe('parseResourceAccess', () => {
        test('keeps the letters and has no filter when no action carries an extension', () => {
            const { resourcePermissions, writeFilters } = manager.parseResourceAccess({
                nestedProvisions: [permit('QuestionnaireResponse', action('c'), action('u'), action('r'))]
            });

            expect(resourcePermissions.get('QuestionnaireResponse')).toEqual(['c', 'r', 'u']);
            expect(writeFilters.size).toBe(0);
            expect(logError).not.toHaveBeenCalled();
        });

        test('reads the filter of the letters of the action that carries it', () => {
            const { resourcePermissions, writeFilters } = manager.parseResourceAccess({
                nestedProvisions: [
                    permit(
                        'QuestionnaireResponse',
                        action('c', questionnaireResponseFilter(PATIENT_1, PATIENT_2)),
                        action('u', questionnaireResponseFilter(PATIENT_1)),
                        action('r')
                    )
                ]
            });

            expect(resourcePermissions.get('QuestionnaireResponse')).toEqual(['c', 'r', 'u']);
            expect([...writeFilters.get('QuestionnaireResponse').keys()].sort()).toEqual(['c', 'u']);
            expect([...writeFilters.get('QuestionnaireResponse').get('c').values].sort()).toEqual([UUID_1, UUID_2]);
            expect([...writeFilters.get('QuestionnaireResponse').get('u').values]).toEqual([UUID_1]);
        });

        test.each([
            ['Composition, which a delegate never writes', 'Composition', `Composition?patient:exact=${PATIENT_1}`],
            ['Composition when no filter is given', 'Composition', undefined],
            ['Observation, a clinical type the allow mapping does not list', 'Observation', `Observation?patient:exact=${PATIENT_1}`],
            ['Condition, a clinical type the allow mapping does not list', 'Condition', undefined],
            ['Binary, which has no search parameter on its patient field', 'Binary', undefined],
            ['Subscription, whose person link is a query and not a field', 'Subscription', undefined],
            ['Organization, which is linked to no patient', 'Organization', undefined]
        ])('drops the write letters of %s and keeps the read letters', (_label, resourceType, expression) => {
            const { resourcePermissions, writeFilters } = manager.parseResourceAccess({
                nestedProvisions: [
                    permit(
                        resourceType,
                        action('c', expression),
                        action('u', expression),
                        action('r'),
                        action('s')
                    )
                ]
            });

            expect(resourcePermissions.get(resourceType)).toEqual(['r', 's']);
            expect(writeFilters.size).toBe(0);
            expect(logWarn).toHaveBeenCalled();
            expect(logError).not.toHaveBeenCalled();
        });

        test('does not permit the delete letter and does not read its filter', () => {
            const { resourcePermissions, writeFilters } = manager.parseResourceAccess({
                nestedProvisions: [
                    permit('QuestionnaireResponse', action('d', 'garbage'), action('c', questionnaireResponseFilter(PATIENT_1)))
                ]
            });

            expect(resourcePermissions.get('QuestionnaireResponse')).toEqual(['c']);
            expect([...writeFilters.get('QuestionnaireResponse').keys()]).toEqual(['c']);
            expect(logError).not.toHaveBeenCalled();
        });

        test('leaves a type out when the delete letter is all it grants', () => {
            const { resourcePermissions, writeFilters } = manager.parseResourceAccess({
                nestedProvisions: [permit('QuestionnaireResponse', action('d', questionnaireResponseFilter(PATIENT_1)))]
            });

            expect(resourcePermissions.size).toBe(0);
            expect(writeFilters.size).toBe(0);
            expect(logError).not.toHaveBeenCalled();
        });

        test('does not read a filter on the read letters', () => {
            const { resourcePermissions, writeFilters } = manager.parseResourceAccess({
                nestedProvisions: [
                    permit('QuestionnaireResponse', action('r', questionnaireResponseFilter(PATIENT_1)), action('s', 'garbage'))
                ]
            });

            expect(resourcePermissions.get('QuestionnaireResponse')).toEqual(['r', 's']);
            expect(writeFilters.size).toBe(0);
            expect(logError).not.toHaveBeenCalled();
        });

        test.each([
            {
                name: 'an unusable filter',
                actions: [action('c', 'QuestionnaireResponse?code:exact=x'), action('u')],
                permitted: ['u'],
                reason: 'parameter_not_supported',
                letter: 'c'
            },
            {
                name: 'a letter that is filtered in one action and not in another',
                actions: [action('u', questionnaireResponseFilter(PATIENT_1)), action('u'), action('c')],
                permitted: ['c'],
                reason: 'mixed_filtered_and_unfiltered',
                letter: 'u'
            },
            {
                name: 'a letter that is filtered differently in two actions',
                actions: [action('u', questionnaireResponseFilter(PATIENT_1)), action('u', questionnaireResponseFilter(PATIENT_2))],
                permitted: [],
                reason: 'conflicting_filters',
                letter: 'u'
            }
        ])('does not permit the letter of $name, and logs the reason once', ({ actions, permitted, reason, letter }) => {
            const { resourcePermissions, writeFilters } = manager.parseResourceAccess({
                nestedProvisions: [permit('QuestionnaireResponse', ...actions)],
                consentId: 'synthetic-consent'
            });

            expect(resourcePermissions.get('QuestionnaireResponse') ?? []).toEqual(permitted);
            expect(writeFilters.get('QuestionnaireResponse')?.has(letter) ?? false).toBe(false);
            expect(logError).toHaveBeenCalledTimes(1);
            expect(logError).toHaveBeenCalledWith(expect.any(String), {
                consentId: 'synthetic-consent',
                resourceType: 'QuestionnaireResponse',
                letter,
                reason
            });
        });

        test('combines the filters of two entries that name the same type', () => {
            const { writeFilters } = manager.parseResourceAccess({
                nestedProvisions: [
                    permit('QuestionnaireResponse', action('c', questionnaireResponseFilter(PATIENT_1))),
                    permit('QuestionnaireResponse', action('c', questionnaireResponseFilter(PATIENT_1)))
                ]
            });

            expect([...writeFilters.get('QuestionnaireResponse').get('c').values]).toEqual([UUID_1]);
        });

        test('does not put the filter of one type on another', () => {
            const { resourcePermissions, writeFilters } = manager.parseResourceAccess({
                nestedProvisions: [
                    permit('QuestionnaireResponse', action('c', questionnaireResponseFilter(PATIENT_1))),
                    permit('CareTeam', action('c'))
                ]
            });

            expect(resourcePermissions.get('CareTeam')).toEqual(['c']);
            expect(writeFilters.has('CareTeam')).toBe(false);
        });

        test('ignores a filter on a deny entry', () => {
            const { resourcePermissions, writeFilters } = manager.parseResourceAccess({
                nestedProvisions: [
                    { ...permit('QuestionnaireResponse', action('c', questionnaireResponseFilter(PATIENT_1))), type: 'deny' }
                ]
            });

            expect(resourcePermissions.size).toBe(0);
            expect(writeFilters.size).toBe(0);
        });
    });

    describe('parseResourcePermissions', () => {
        test('returns only the permitted letters by type', () => {
            const permissions = manager.parseResourcePermissions({
                nestedProvisions: [permit('QuestionnaireResponse', action('c', questionnaireResponseFilter(PATIENT_1)), action('s'))]
            });

            expect(permissions).toEqual(new Map([['QuestionnaireResponse', ['c', 's']]]));
        });
    });

    describe('getWriteFilters and decideWriteFilter', () => {
        const filteringRules = () => {
            const rules = {};
            Object.defineProperty(rules, 'writeFilters', {
                value: manager.parseResourceAccess({
                    nestedProvisions: [
                        permit(
                            'QuestionnaireResponse',
                            action('c', questionnaireResponseFilter(PATIENT_1)),
                            action('u', questionnaireResponseFilter(PATIENT_1, PATIENT_2))
                        )
                    ]
                }).writeFilters,
                enumerable: false
            });
            return rules;
        };

        test.each([
            { name: 'a create', resourceType: 'QuestionnaireResponse', accessRequested: 'c', isCreate: true, count: 1 },
            { name: 'an update', resourceType: 'QuestionnaireResponse', accessRequested: 'u', isCreate: false, count: 1 },
            { name: 'a create through an update operation', resourceType: 'QuestionnaireResponse', accessRequested: 'u', isCreate: true, count: 2 },
            { name: 'a write of both letters', resourceType: 'QuestionnaireResponse', accessRequested: 'write', isCreate: false, count: 2 },
            { name: 'the delete letter', resourceType: 'QuestionnaireResponse', accessRequested: 'd', isCreate: false, count: 0 },
            { name: 'the read letters', resourceType: 'QuestionnaireResponse', accessRequested: 'read', isCreate: false, count: 0 },
            { name: 'a type with no filter', resourceType: 'CareTeam', accessRequested: 'c', isCreate: true, count: 0 }
        ])('returns the filters of $name', ({ resourceType, accessRequested, isCreate, count }) => {
            expect(
                manager.getWriteFilters({ filteringRules: filteringRules(), resourceType, accessRequested, isCreate })
            ).toHaveLength(count);
        });

        test('returns no filter when the rules have none or there are no rules', () => {
            const request = { resourceType: 'QuestionnaireResponse', accessRequested: 'c', isCreate: true };

            expect(manager.getWriteFilters({ filteringRules: {}, ...request })).toEqual([]);
            expect(manager.getWriteFilters({ filteringRules: null, ...request })).toEqual([]);
        });

        test.each([
            { name: 'no filter', accessRequested: 'r', values: [UUID_2], allowed: true },
            { name: 'a listed patient', accessRequested: 'c', values: [UUID_1], allowed: true },
            { name: 'an unlisted patient', accessRequested: 'c', values: [UUID_2], allowed: false },
            { name: 'a listed patient and an unlisted one', accessRequested: 'c', values: [UUID_1, UUID_2], allowed: false },
            { name: 'no patient', accessRequested: 'c', values: [], allowed: false },
            { name: 'a patient only one of two filters lists', accessRequested: 'cu', values: [UUID_2], allowed: false },
            { name: 'a patient both filters list', accessRequested: 'cu', values: [UUID_1], allowed: true }
        ])('decides $name', ({ accessRequested, values, allowed }) => {
            const filters = manager.getWriteFilters({
                filteringRules: filteringRules(),
                resourceType: 'QuestionnaireResponse',
                accessRequested,
                isCreate: false
            });

            const decision = manager.decideWriteFilter({ filters, patientValues: values });

            expect(decision).toEqual({
                allowed,
                reason: allowed ? null : DELEGATED_ACCESS_REASON.WRITE_FILTER_NOT_SATISFIED
            });
        });
    });
});
