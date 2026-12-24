'use strict';

const { describe, beforeEach, afterEach, it, expect, jest } = require('@jest/globals');

// NOTE: this project's jest config applies no transform to source files, so babel-jest's
// automatic hoisting of `jest.mock()` above requires does not happen here. Every `jest.mock()`
// below MUST stay physically above the `require('../../../utils/delegatedAccessRulesManager')`
// line (and any other require of a mocked module) -- otherwise the module under test captures
// the real (unmocked) dependency in its own closure at require-time, silently.
jest.mock('../../../utils/referenceParser', () => ({
    ReferenceParser: {
        parseReference: jest.fn().mockReturnValue({
            id: 'actor-1',
            resourceType: 'Practitioner',
            sourceAssigningAuthority: undefined
        })
    }
}));

jest.mock('../../../operations/common/logging', () => ({
    logWarn: jest.fn()
}));

const {
    DelegatedAccessRulesManager,
    DELEGATED_CONSENT_REFUSAL_REASON: REASON
} = require('../../../utils/delegatedAccessRulesManager');
const { ConfigManager } = require('../../../utils/configManager');
const { DatabaseQueryFactory } = require('../../../dataLayer/databaseQueryFactory');
const { CustomTracer } = require('../../../utils/customTracer');
const { ReferenceParser } = require('../../../utils/referenceParser');
const { generateUUIDv5 } = require('../../../utils/uid.util');
const { logWarn } = require('../../../operations/common/logging');
const { RethrownError } = require('../../../utils/rethrownError');

const RELATED_PERSON_UUID = 'fc2b3779-1db9-4780-bea1-73dc941b02a7';
const GRANTOR_PERSON_UUID = '7b99904f-2f85-51a3-9398-e2eed6854639';
const CONSENT_UUID = '6db13a4f-fee5-485a-b245-18881c0232ac';
const ACTOR_REFERENCE = `RelatedPerson/${RELATED_PERSON_UUID}`;
const CONSENT_REFERENCE = `Consent/${CONSENT_UUID}`;

/**
 * A stored Consent that passes every check for ACTOR_REFERENCE acting for GRANTOR_PERSON_UUID.
 * References carry the `_uuid`/`_sourceId` fields the server adds on write.
 */
const buildValidConsent = () => ({
    _uuid: CONSENT_UUID,
    meta: { versionId: '3' },
    status: 'active',
    category: [{
        coding: [{ system: 'http://www.icanbwell.com/consent-category', code: 'dataSharingAccess' }]
    }],
    patient: {
        reference: `Patient/person.${GRANTOR_PERSON_UUID}`,
        _uuid: `Patient/person.${GRANTOR_PERSON_UUID}`,
        _sourceId: `Patient/person.${GRANTOR_PERSON_UUID}`
    },
    provision: {
        type: 'permit',
        period: { start: '2024-01-01T00:00:00.000Z', end: '2099-12-31T00:00:00.000Z' },
        actor: [{ reference: { reference: ACTOR_REFERENCE, _uuid: ACTOR_REFERENCE } }]
    }
});

const useRealReferenceParser = () => {
    ReferenceParser.parseReference.mockImplementation(
        jest.requireActual('../../../utils/referenceParser').ReferenceParser.parseReference
    );
};

const restoreDefaultReferenceParserMock = () => {
    ReferenceParser.parseReference.mockReset();
    ReferenceParser.parseReference.mockReturnValue({
        id: 'actor-1',
        resourceType: 'Practitioner',
        sourceAssigningAuthority: undefined
    });
};

describe('DelegatedAccessRulesManager', () => {
    let manager;
    let mockConfigManager;
    let mockDatabaseQueryFactory;
    let mockCustomTracer;

    beforeEach(() => {
        mockConfigManager = Object.create(ConfigManager.prototype);
        Object.defineProperty(mockConfigManager, 'mongoTimeout', { get: () => 30000, configurable: true });
        Object.defineProperty(mockConfigManager, 'dataSharingAccessCodes', { get: () => ['dataSharingAccess'], configurable: true });

        mockDatabaseQueryFactory = Object.create(DatabaseQueryFactory.prototype);
        mockDatabaseQueryFactory.createQuery = jest.fn();

        mockCustomTracer = Object.create(CustomTracer.prototype);
        mockCustomTracer.trace = jest.fn(({ func }) => func());

        manager = new DelegatedAccessRulesManager({
            configManager: mockConfigManager,
            databaseQueryFactory: mockDatabaseQueryFactory,
            customTracer: mockCustomTracer
        });
    });

    /**
     * Makes the Consent collection return `consents` for any query.
     * @param {Object[]} consents
     * @return {{ findAsync: jest.Mock }}
     */
    const mockConsentLookupReturning = (consents) => {
        const mockCursor = {
            maxTimeMS: jest.fn(),
            getCollection: jest.fn().mockReturnValue('Consent_4_0_0'),
            explainAsync: jest.fn().mockResolvedValue([{ stage: 'IDHACK' }]),
            toArrayAsync: jest.fn().mockResolvedValue(consents)
        };
        const mockDatabaseQueryManager = {
            findAsync: jest.fn().mockResolvedValue(mockCursor)
        };
        mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);
        return mockDatabaseQueryManager;
    };

    describe('parseConsentFilteringRules', () => {
        it('should extract basic consent filtering rules', () => {
            const consent = {
                _uuid: 'consent-uuid-123',
                meta: { versionId: '2' },
                provision: {
                    period: {
                        start: '2024-01-01',
                        end: '2025-12-31'
                    }
                }
            };

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.consentId).toBe('consent-uuid-123');
            expect(result.consentVersion).toBe('2');
            expect(result.provisionPeriodStart).toBe('2024-01-01');
            expect(result.provisionPeriodEnd).toBe('2025-12-31');
        });

        it('should handle consent without provision period', () => {
            const consent = {
                _uuid: 'consent-uuid-456',
                meta: { versionId: '1' },
                provision: {}
            };

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.consentId).toBe('consent-uuid-456');
            expect(result.consentVersion).toBe('1');
            expect(result.provisionPeriodStart).toBeUndefined();
            expect(result.provisionPeriodEnd).toBeUndefined();
        });

        it('should handle consent without meta', () => {
            const consent = {
                _uuid: 'consent-uuid-789',
                provision: {
                    period: { start: '2024-01-01' }
                }
            };

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.consentId).toBe('consent-uuid-789');
            expect(result.consentVersion).toBeUndefined();
            expect(result.provisionPeriodStart).toBe('2024-01-01');
            expect(result.provisionPeriodEnd).toBeUndefined();
        });

        it('should extract denied sensitive categories from nested provisions', () => {
            const consent = {
                _uuid: 'consent-uuid-abc',
                meta: { versionId: '1' },
                provision: {
                    period: { start: '2024-01-01' },
                    provision: [
                        {
                            type: 'deny',
                            securityLabel: [
                                {
                                    system: 'https://www.icanbwell.com/sensitivity-category',
                                    code: 'mental-health'
                                },
                                {
                                    system: 'https://www.icanbwell.com/sensitivity-category',
                                    code: 'substance-abuse'
                                }
                            ]
                        }
                    ]
                }
            };

            const result = manager.parseConsentFilteringRules({ consent });

            // deniedSensitiveCategories is stored as non-enumerable
            expect(result.deniedSensitiveCategories).toEqual(['mental-health', 'substance-abuse']);
        });

        it('should handle case-insensitive system matching for sensitive categories', () => {
            const consent = {
                _uuid: 'consent-uuid-case',
                meta: { versionId: '1' },
                provision: {
                    period: { start: '2024-01-01' },
                    provision: [
                        {
                            type: 'deny',
                            securityLabel: [
                                {
                                    system: 'HTTPS://WWW.ICANBWELL.COM/SENSITIVITY-CATEGORY',
                                    code: 'mental-health'
                                }
                            ]
                        }
                    ]
                }
            };

            const result = manager.parseConsentFilteringRules({ consent });

            // Case insensitive matching should find the category
            expect(result.deniedSensitiveCategories).toEqual(['mental-health']);
        });

        it('should skip non-deny provisions', () => {
            const consent = {
                _uuid: 'consent-uuid-permit',
                meta: { versionId: '1' },
                provision: {
                    period: { start: '2024-01-01' },
                    provision: [
                        {
                            type: 'permit',
                            securityLabel: [
                                {
                                    system: 'https://www.icanbwell.com/sensitivity-category',
                                    code: 'mental-health'
                                }
                            ]
                        }
                    ]
                }
            };

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.deniedSensitiveCategories).toEqual([]);
        });

        it('should skip security labels without code', () => {
            const consent = {
                _uuid: 'consent-uuid-nocode',
                meta: { versionId: '1' },
                provision: {
                    period: { start: '2024-01-01' },
                    provision: [
                        {
                            type: 'deny',
                            securityLabel: [
                                {
                                    system: 'https://www.icanbwell.com/sensitivity-category'
                                    // no code!
                                }
                            ]
                        }
                    ]
                }
            };

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.deniedSensitiveCategories).toEqual([]);
        });

        it('BUG: securityLabel that is not an array causes TypeError', () => {
            // If securityLabel is a single object instead of an array,
            // the for...of loop on line 159 will try to iterate a non-iterable
            const consent = {
                _uuid: 'consent-uuid-badlabel',
                meta: { versionId: '1' },
                provision: {
                    period: { start: '2024-01-01' },
                    provision: [
                        {
                            type: 'deny',
                            securityLabel: {
                                system: 'https://www.icanbwell.com/sensitivity-category',
                                code: 'mental-health'
                            }
                            // securityLabel is a single object, not an array!
                        }
                    ]
                }
            };

            // EXPECTED: correct behavior (will fail until bug is fixed)
            // Should handle non-array securityLabel gracefully (wrap in array or skip)
            const result = manager.parseConsentFilteringRules({ consent });
            expect(result.deniedSensitiveCategories).toEqual(['mental-health']);
        });

        it('should store deniedSensitiveCategories as non-enumerable', () => {
            const consent = {
                _uuid: 'consent-uuid-enum',
                meta: { versionId: '1' },
                provision: {
                    period: { start: '2024-01-01' },
                    provision: [
                        {
                            type: 'deny',
                            securityLabel: [
                                {
                                    system: 'https://www.icanbwell.com/sensitivity-category',
                                    code: 'hiv'
                                }
                            ]
                        }
                    ]
                }
            };

            const result = manager.parseConsentFilteringRules({ consent });

            // Should not appear in JSON serialization
            const serialized = JSON.stringify(result);
            expect(serialized).not.toContain('deniedSensitiveCategories');
            // But should be accessible directly
            expect(result.deniedSensitiveCategories).toEqual(['hiv']);
        });

        it('should handle provision.provision that is not an array', () => {
            const consent = {
                _uuid: 'consent-uuid-notarray',
                meta: { versionId: '1' },
                provision: {
                    period: { start: '2024-01-01' },
                    provision: 'not-an-array'
                }
            };

            // The check on line 155 does Array.isArray(consent.provision.provision)
            // so this should be handled gracefully (non-array skipped)
            const result = manager.parseConsentFilteringRules({ consent });
            expect(result.deniedSensitiveCategories).toEqual([]);
        });
    });

    describe('parseConsentFilteringRules with enableDelegatedConsentResourcePermissions', () => {
        const PERMISSION_SYSTEM =
            'https://fhir.icanbwell.com/4_0_0/CodeSystem/resource-access-permission';
        const RESOURCE_TYPE_SYSTEM = 'http://hl7.org/fhir/resource-types';
        const SENSITIVITY_SYSTEM = 'https://www.icanbwell.com/sensitivity-category';
        const CONSENT_ACTION_SYSTEM = 'http://terminology.hl7.org/CodeSystem/consentaction';

        /**
         * @param {boolean} value
         */
        const setFlag = (value) => {
            Object.defineProperty(mockConfigManager, 'enableDelegatedConsentResourcePermissions', {
                get: () => value,
                configurable: true
            });
        };

        const permissionCodings = (letters, system = PERMISSION_SYSTEM) =>
            letters.map((code) => ({ coding: [{ system, code }] }));

        const resourceEntry = ({
            type = 'permit',
            letters,
            classCodes,
            permissionSystem = PERMISSION_SYSTEM,
            classSystem = RESOURCE_TYPE_SYSTEM
        }) => ({
            type,
            action: permissionCodings(letters, permissionSystem),
            class: classCodes.map((code) => ({ system: classSystem, code }))
        });

        const consentWith = (nestedProvisions) => ({
            _uuid: 'consent-uuid-permissions',
            meta: { versionId: '1' },
            provision: {
                period: { start: '2024-01-01' },
                provision: nestedProvisions
            }
        });

        const sensitivityEntry = ({ type, codes, system = SENSITIVITY_SYSTEM }) => ({
            type,
            securityLabel: codes.map((code) => ({ system, code }))
        });

        beforeEach(() => {
            setFlag(true);
        });

        it.each([
            ['read only', ['r', 's'], ['Condition'], [['Condition', ['r', 's']]]],
            [
                'read and write, without the delete letter',
                ['c', 'r', 'u', 'd', 's'],
                ['QuestionnaireResponse'],
                [['QuestionnaireResponse', ['c', 'r', 'u', 's']]]
            ],
            ['the delete letter alone', ['d'], ['Task'], []],
            [
                'letters out of order and repeated',
                ['s', 'r', 's', 'c'],
                ['Appointment'],
                [['Appointment', ['c', 'r', 's']]]
            ],
            [
                'write letters on a type the allow mapping does not list',
                ['c', 'r', 'u', 's'],
                ['Observation'],
                [['Observation', ['r', 's']]]
            ],
            [
                'several classes in one entry',
                ['r', 's'],
                ['Condition', 'Observation'],
                [
                    ['Condition', ['r', 's']],
                    ['Observation', ['r', 's']]
                ]
            ]
        ])('should read the permissions of a permit entry: %s', (_name, letters, classCodes, expected) => {
            const consent = consentWith([resourceEntry({ letters, classCodes })]);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.resourcePermissions).toEqual(new Map(expected));
        });

        it.each([
            [
                'a deny entry',
                resourceEntry({ type: 'deny', letters: ['r', 's'], classCodes: ['Condition'] })
            ],
            [
                'letters from another code system',
                resourceEntry({
                    letters: ['r', 's'],
                    classCodes: ['Condition'],
                    permissionSystem: CONSENT_ACTION_SYSTEM
                })
            ],
            [
                'a class from another code system',
                resourceEntry({
                    letters: ['r', 's'],
                    classCodes: ['Condition'],
                    classSystem: 'http://example.org/other'
                })
            ],
            [
                'letters other than c, r, u and s',
                resourceEntry({ letters: ['read', 'x'], classCodes: ['Condition'] })
            ],
            ['an entry without class', { type: 'permit', action: permissionCodings(['r', 's']) }],
            [
                'an entry without action',
                { type: 'permit', class: [{ system: RESOURCE_TYPE_SYSTEM, code: 'Condition' }] }
            ],
            [
                'an action coding without a code',
                {
                    type: 'permit',
                    action: [{ coding: [{ system: PERMISSION_SYSTEM }] }],
                    class: [{ system: RESOURCE_TYPE_SYSTEM, code: 'Condition' }]
                }
            ]
        ])('should ignore %s', (_name, entry) => {
            const consent = consentWith([entry]);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.resourcePermissions).toEqual(new Map());
        });

        it('should match the code systems case-insensitively', () => {
            const consent = consentWith([
                resourceEntry({
                    letters: ['r', 's'],
                    classCodes: ['Condition'],
                    permissionSystem: PERMISSION_SYSTEM.toUpperCase(),
                    classSystem: RESOURCE_TYPE_SYSTEM.toUpperCase()
                })
            ]);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.resourcePermissions).toEqual(new Map([['Condition', ['r', 's']]]));
        });

        it('should combine the letters of several entries for the same resource type', () => {
            const consent = consentWith([
                resourceEntry({ letters: ['r'], classCodes: ['CareTeam'] }),
                resourceEntry({ letters: ['s', 'u'], classCodes: ['CareTeam'] })
            ]);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.resourcePermissions).toEqual(new Map([['CareTeam', ['r', 'u', 's']]]));
        });

        it('should accept a single action and class that are not wrapped in an array', () => {
            const consent = consentWith([
                {
                    type: 'permit',
                    action: { coding: [{ system: PERMISSION_SYSTEM, code: 'r' }] },
                    class: { system: RESOURCE_TYPE_SYSTEM, code: 'Condition' }
                }
            ]);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.resourcePermissions).toEqual(new Map([['Condition', ['r']]]));
        });

        it('should return no permissions for a consent without nested provisions', () => {
            const consent = consentWith(undefined);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.resourcePermissions).toEqual(new Map());
            expect(result.permittedSensitiveCategories).toEqual([]);
        });

        it('should keep the denied sensitive categories next to the resource entries', () => {
            const consent = consentWith([
                sensitivityEntry({ type: 'deny', codes: ['HIV_AIDS'] }),
                resourceEntry({ letters: ['r', 's'], classCodes: ['Condition'] })
            ]);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.deniedSensitiveCategories).toEqual(['HIV_AIDS']);
            expect(result.resourcePermissions).toEqual(new Map([['Condition', ['r', 's']]]));
        });

        it.each([
            [
                'only permit entries',
                [
                    sensitivityEntry({ type: 'permit', codes: ['MENTAL_HEALTH', 'SUBSTANCE_USE'] }),
                    sensitivityEntry({ type: 'deny', codes: ['HIV_AIDS'] })
                ],
                ['MENTAL_HEALTH', 'SUBSTANCE_USE']
            ],
            [
                'only labels of the sensitivity system',
                [sensitivityEntry({ type: 'permit', codes: ['MENTAL_HEALTH'], system: 'http://example.org/other' })],
                []
            ],
            [
                'the sensitivity system in any letter case',
                [
                    sensitivityEntry({
                        type: 'permit',
                        codes: ['MENTAL_HEALTH'],
                        system: SENSITIVITY_SYSTEM.toUpperCase()
                    })
                ],
                ['MENTAL_HEALTH']
            ],
            [
                'a label that is not wrapped in an array',
                [
                    {
                        type: 'permit',
                        securityLabel: { system: SENSITIVITY_SYSTEM, code: 'MENTAL_HEALTH' }
                    }
                ],
                ['MENTAL_HEALTH']
            ],
            [
                'skipping a label without a code',
                [{ type: 'permit', securityLabel: [{ system: SENSITIVITY_SYSTEM }] }],
                []
            ]
        ])('should collect permitted sensitive categories: %s', (_name, nested, expected) => {
            const consent = consentWith(nested);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.permittedSensitiveCategories).toEqual(expected);
        });

        it('should store the new rules as non-enumerable', () => {
            const consent = consentWith([
                sensitivityEntry({ type: 'permit', codes: ['MENTAL_HEALTH'] }),
                resourceEntry({ letters: ['r', 's'], classCodes: ['Condition'] })
            ]);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(Object.keys(result)).toEqual([
                'consentId',
                'consentVersion',
                'provisionPeriodStart',
                'provisionPeriodEnd'
            ]);
            const serialized = JSON.stringify(result);
            expect(serialized).not.toContain('resourcePermissions');
            expect(serialized).not.toContain('permittedSensitiveCategories');
            expect(result.permittedSensitiveCategories).toEqual(['MENTAL_HEALTH']);
        });

        it('should leave the rules as they are today when the flag is off', () => {
            setFlag(false);
            const consent = consentWith([
                sensitivityEntry({ type: 'permit', codes: ['MENTAL_HEALTH'] }),
                resourceEntry({ letters: ['r', 's'], classCodes: ['Condition'] })
            ]);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(Object.getOwnPropertyNames(result).sort()).toEqual(
                [
                    'consentId',
                    'consentVersion',
                    'provisionPeriodStart',
                    'provisionPeriodEnd',
                    'deniedSensitiveCategories'
                ].sort()
            );
            expect(result.resourcePermissions).toBeUndefined();
            expect(result.permittedSensitiveCategories).toBeUndefined();
        });
    });

    describe('getFilteringRulesAsync', () => {
        beforeEach(() => {
            useRealReferenceParser();
            logWarn.mockClear();
        });

        afterEach(() => {
            restoreDefaultReferenceParserMock();
        });

        it('should return cached filtering rules when available', async () => {
            const actor = {
                reference: 'Practitioner/actor-1',
                _filteringRules: {
                    consentId: 'cached-consent',
                    consentVersion: '1',
                    provisionPeriodStart: '2024-01-01',
                    provisionPeriodEnd: '2025-12-31'
                }
            };

            const result = await manager.getFilteringRulesAsync({
                actor,
                personIdFromJwtToken: 'person-123'
            });

            expect(result.filteringRules).toBe(actor._filteringRules);
            expect(result.actorConsentQueries).toEqual([]);
            // customTracer.trace should NOT have been called (cache hit)
            expect(mockCustomTracer.trace).not.toHaveBeenCalled();
        });

        it('should bypass cache when _debug is true', async () => {
            const actor = {
                reference: ACTOR_REFERENCE,
                entitlements: [CONSENT_REFERENCE],
                _filteringRules: {
                    consentId: 'cached-consent',
                    consentVersion: '1'
                }
            };
            mockConsentLookupReturning([buildValidConsent()]);

            const result = await manager.getFilteringRulesAsync({
                actor,
                personIdFromJwtToken: GRANTOR_PERSON_UUID,
                _debug: true
            });

            // Should have queried the DB (not used cache)
            expect(mockCustomTracer.trace).toHaveBeenCalled();
            expect(result.filteringRules.consentId).toBe(CONSENT_UUID);
            expect(result.actorConsentQueries[0].explanations).toEqual([{ stage: 'IDHACK' }]);
        });

        it('BUG: cached _filteringRules set to null is treated as "no cache" on subsequent calls', async () => {
            // When filteringRules is null (no consent found), it gets cached as:
            // actor._filteringRules = null
            // On next call, the cache check is:
            // if (!_debug && actor._filteringRules !== undefined)
            // null !== undefined is TRUE, so cache IS used. This is correct.
            const actor = {
                reference: 'Practitioner/actor-1',
                _filteringRules: null  // cached null (no consent)
            };

            const result = await manager.getFilteringRulesAsync({
                actor,
                personIdFromJwtToken: 'person-123'
            });

            expect(result.filteringRules).toBeNull();
            expect(mockCustomTracer.trace).not.toHaveBeenCalled();
        });

        it.each([
            ['no entitlements', undefined, REASON.CONSENT_REFERENCE_MISSING],
            ['only a purpose code', ['FAMRQT'], REASON.CONSENT_REFERENCE_MISSING],
            ['a non-string entry', [42], REASON.CONSENT_REFERENCE_MISSING],
            [
                'two Consent entries',
                [CONSENT_REFERENCE, 'Consent/0b0f8a4e-2c7d-4e1a-9f3b-5d6c7e8f9a0b'],
                REASON.CONSENT_REFERENCE_MULTIPLE
            ]
        ])('refuses without reading Consent when the token has %s', async (_label, entitlements, reason) => {
            const actor = { reference: ACTOR_REFERENCE, entitlements };

            const result = await manager.getFilteringRulesAsync({
                actor,
                personIdFromJwtToken: GRANTOR_PERSON_UUID
            });

            expect(result.filteringRules).toBeNull();
            expect(actor._filteringRules).toBeNull();
            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
            expect(logWarn).toHaveBeenCalledWith('Delegated Consent refused', expect.objectContaining({
                reason,
                args: { consentReference: null }
            }));
        });

        it.each([
            ['a sourceId', 'Consent/consent-source-id', REASON.CONSENT_ID_NOT_UUID],
            ['a sourceId with an authority', 'Consent/consent-source-id|bwell', REASON.CONSENT_ID_NOT_UUID],
            ['a uuid with an authority', `Consent/${CONSENT_UUID}|bwell`, REASON.CONSENT_ID_HAS_AUTHORITY]
        ])('refuses without reading Consent when the Consent id is %s', async (_label, consentReference, reason) => {
            const actor = { reference: ACTOR_REFERENCE, entitlements: [consentReference, 'FAMRQT'] };

            const result = await manager.getFilteringRulesAsync({
                actor,
                personIdFromJwtToken: GRANTOR_PERSON_UUID
            });

            expect(result.filteringRules).toBeNull();
            expect(actor._filteringRules).toBeNull();
            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
            expect(logWarn).toHaveBeenCalledWith('Delegated Consent refused', expect.objectContaining({
                reason,
                args: { consentReference }
            }));
        });

        it.each([
            ['is not found', [], REASON.CONSENT_NOT_FOUND],
            ['matches more than one Consent', [buildValidConsent(), buildValidConsent()], REASON.CONSENT_AMBIGUOUS],
            ['fails a check', [{ ...buildValidConsent(), status: 'inactive' }], REASON.CONSENT_NOT_ACTIVE]
        ])('refuses when the named Consent %s', async (_label, consents, reason) => {
            const actor = { reference: ACTOR_REFERENCE, entitlements: [CONSENT_REFERENCE] };
            mockConsentLookupReturning(consents);

            const result = await manager.getFilteringRulesAsync({
                actor,
                personIdFromJwtToken: GRANTOR_PERSON_UUID
            });

            expect(result.filteringRules).toBeNull();
            expect(actor._filteringRules).toBeNull();
            expect(logWarn).toHaveBeenCalledWith('Delegated Consent refused', expect.objectContaining({
                reason,
                args: { consentReference: CONSENT_REFERENCE }
            }));
        });

        it('reads the named Consent by uuid once per actor and leaves purposeOfUse to the token', async () => {
            const actor = { reference: ACTOR_REFERENCE, entitlements: [CONSENT_REFERENCE, 'FAMRQT'] };
            const mockDatabaseQueryManager = mockConsentLookupReturning([buildValidConsent()]);

            const first = await manager.getFilteringRulesAsync({
                actor,
                personIdFromJwtToken: GRANTOR_PERSON_UUID
            });
            const second = await manager.getFilteringRulesAsync({
                actor,
                personIdFromJwtToken: GRANTOR_PERSON_UUID
            });

            expect(first.filteringRules.consentId).toBe(CONSENT_UUID);
            expect(second.filteringRules).toBe(first.filteringRules);
            expect(actor.purposeOfUse).toBeUndefined();
            expect(mockDatabaseQueryManager.findAsync).toHaveBeenCalledTimes(1);
            expect(mockDatabaseQueryManager.findAsync).toHaveBeenCalledWith({ query: { _uuid: CONSENT_UUID } });
        });

        it.each([
            ['a plain error', () => new Error('connection reset')],
            // DatabaseCursor/DatabaseQueryManager wrap driver errors in RethrownError, which sets 500.
            ['a RethrownError from the data layer', () => new RethrownError({ error: new Error('server selection timed out') })]
        ])('surfaces %s from the lookup as a generic transient 503, not the driver text or a 403', async (_label, buildError) => {
            const actor = { reference: ACTOR_REFERENCE, entitlements: [CONSENT_REFERENCE] };
            const lookupError = buildError();
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockRejectedValue(lookupError)
            });

            await expect(
                manager.getFilteringRulesAsync({ actor, personIdFromJwtToken: GRANTOR_PERSON_UUID })
            ).rejects.toMatchObject({
                message: 'Consent lookup temporarily unavailable',
                isTransient: true,
                statusCode: 503,
                cause: lookupError
            });
            expect(actor._filteringRules).toBeUndefined();
        });
    });

    describe('hasValidConsentAsync', () => {
        afterEach(() => {
            ReferenceParser.parseReference.mockReturnValue({
                id: 'actor-1',
                resourceType: 'Practitioner',
                sourceAssigningAuthority: undefined
            });
        });

        it('returns true for an Organization actor without querying the database or setting a bogus consentPolicy', async () => {
            ReferenceParser.parseReference.mockReturnValueOnce({
                id: 'org-1',
                resourceType: 'Organization',
                sourceAssigningAuthority: undefined
            });
            const actor = { reference: 'Organization/org-1', isOrganizationActor: true };

            const result = await manager.hasValidConsentAsync({
                actor,
                personIdFromJwtToken: 'person-123'
            });

            expect(result).toBe(true);
            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
            expect(actor.consentPolicy).toBeUndefined();
        });

        it('should return false when no consent found', async () => {
            useRealReferenceParser();
            const actor = { reference: ACTOR_REFERENCE, entitlements: [CONSENT_REFERENCE] };
            mockConsentLookupReturning([]);

            const result = await manager.hasValidConsentAsync({
                actor,
                personIdFromJwtToken: GRANTOR_PERSON_UUID
            });

            expect(result).toBe(false);
            expect(actor.consentPolicy).toBeUndefined();
        });

        it('should return true and set consentPolicy when consent found', async () => {
            useRealReferenceParser();
            const actor = { reference: ACTOR_REFERENCE, entitlements: [CONSENT_REFERENCE] };
            mockConsentLookupReturning([buildValidConsent()]);

            const result = await manager.hasValidConsentAsync({
                actor,
                personIdFromJwtToken: GRANTOR_PERSON_UUID
            });

            expect(result).toBe(true);
            expect(actor.consentPolicy).toBe(`Consent/${CONSENT_UUID}?version=3`);
        });

        it('BUG: consentVersion undefined produces malformed consentPolicy string', async () => {
            // When consent has no meta.versionId, consentVersion will be undefined
            // The consentPolicy string becomes: "Consent/consent-id?version=undefined"
            useRealReferenceParser();
            const actor = { reference: ACTOR_REFERENCE, entitlements: [CONSENT_REFERENCE] };
            const consentWithoutMeta = buildValidConsent();
            delete consentWithoutMeta.meta;
            mockConsentLookupReturning([consentWithoutMeta]);

            const result = await manager.hasValidConsentAsync({
                actor,
                personIdFromJwtToken: GRANTOR_PERSON_UUID
            });

            expect(result).toBe(true);
            // EXPECTED: correct behavior (will fail until bug is fixed)
            // consentPolicy should NOT contain "version=undefined" - should omit version or handle gracefully
            expect(actor.consentPolicy).not.toContain('undefined');
        });
    });

    describe('resolvePurposeOfEventCodesAsync', () => {
        afterEach(() => {
            ReferenceParser.parseReference.mockReset();
            ReferenceParser.parseReference.mockReturnValue({
                id: 'actor-1',
                resourceType: 'Practitioner',
                sourceAssigningAuthority: undefined
            });
        });

        it('should return null when entitlements is null', async () => {
            const result = await manager.resolvePurposeOfEventCodesAsync({ entitlements: null });
            expect(result).toBeNull();
        });

        it('should return an empty array unchanged when entitlements is empty', async () => {
            const result = await manager.resolvePurposeOfEventCodesAsync({ entitlements: [] });
            expect(result).toEqual([]);
        });

        it('should pass legacy bare v3-ActReason codes through unchanged', async () => {
            ReferenceParser.parseReference.mockImplementation((reference) => ({
                id: reference,
                resourceType: undefined,
                sourceAssigningAuthority: undefined
            }));

            const result = await manager.resolvePurposeOfEventCodesAsync({
                entitlements: ['FAMRQT', 'TREAT']
            });

            expect(result).toEqual(['FAMRQT', 'TREAT']);
            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
        });

        it("should resolve a Consent/<id> reference to the Consent's provision.purpose codes", async () => {
            const consentUuid = '123e4567-e89b-12d3-a456-426614174000';
            ReferenceParser.parseReference.mockReturnValue({
                id: consentUuid,
                resourceType: 'Consent',
                sourceAssigningAuthority: undefined
            });

            const mockCursor = {
                maxTimeMS: jest.fn(),
                toArrayAsync: jest.fn().mockResolvedValue([
                    {
                        provision: {
                            purpose: [
                                { system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: 'TREAT' }
                            ]
                        }
                    }
                ])
            };
            const mockDatabaseQueryManager = { findAsync: jest.fn().mockResolvedValue(mockCursor) };
            mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);

            const result = await manager.resolvePurposeOfEventCodesAsync({
                entitlements: [`Consent/${consentUuid}`]
            });

            expect(result).toEqual(['TREAT']);
            expect(mockDatabaseQueryFactory.createQuery).toHaveBeenCalledWith({
                resourceType: 'Consent',
                base_version: '4_0_0'
            });
            expect(mockDatabaseQueryManager.findAsync).toHaveBeenCalledWith({
                query: { _uuid: consentUuid }
            });
        });

        it('should resolve multiple purpose codings from a single Consent', async () => {
            const consentUuid = '123e4567-e89b-12d3-a456-426614174001';
            ReferenceParser.parseReference.mockReturnValue({
                id: consentUuid,
                resourceType: 'Consent',
                sourceAssigningAuthority: undefined
            });

            const mockCursor = {
                maxTimeMS: jest.fn(),
                toArrayAsync: jest.fn().mockResolvedValue([
                    {
                        provision: {
                            purpose: [
                                { system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: 'TREAT' },
                                { system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: 'HPAYMT' }
                            ]
                        }
                    }
                ])
            };
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockResolvedValue(mockCursor)
            });

            const result = await manager.resolvePurposeOfEventCodesAsync({
                entitlements: [`Consent/${consentUuid}`]
            });

            expect(result).toEqual(['TREAT', 'HPAYMT']);
        });

        it('should mix legacy bare codes and a resolved Consent reference in one entitlements array', async () => {
            const consentUuid = '123e4567-e89b-12d3-a456-426614174002';
            ReferenceParser.parseReference.mockImplementation((reference) => {
                if (reference === `Consent/${consentUuid}`) {
                    return { id: consentUuid, resourceType: 'Consent', sourceAssigningAuthority: undefined };
                }
                return { id: reference, resourceType: undefined, sourceAssigningAuthority: undefined };
            });

            const mockCursor = {
                maxTimeMS: jest.fn(),
                toArrayAsync: jest.fn().mockResolvedValue([
                    { provision: { purpose: [{ code: 'TREAT' }] } }
                ])
            };
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockResolvedValue(mockCursor)
            });

            const result = await manager.resolvePurposeOfEventCodesAsync({
                entitlements: ['FAMRQT', `Consent/${consentUuid}`]
            });

            expect(result).toEqual(['FAMRQT', 'TREAT']);
        });

        it('should return null (and log a warning), not throw, when the referenced Consent cannot be found', async () => {
            ReferenceParser.parseReference.mockReturnValue({
                id: 'missing-consent-id',
                resourceType: 'Consent',
                sourceAssigningAuthority: undefined
            });

            const mockCursor = {
                maxTimeMS: jest.fn(),
                toArrayAsync: jest.fn().mockResolvedValue([])
            };
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockResolvedValue(mockCursor)
            });

            const result = await manager.resolvePurposeOfEventCodesAsync({
                entitlements: ['Consent/missing-consent-id']
            });

            // null (not []) signals "could not resolve" to the caller, which now fails the
            // request closed instead of silently proceeding with an empty purposeOfEvent.
            expect(result).toBeNull();
            expect(logWarn).toHaveBeenCalled();
        });

        it('records on the actor the Consent reference that cannot be found when an earlier one resolves', async () => {
            const foundUuid = '123e4567-e89b-12d3-a456-426614174010';
            const missingUuid = '123e4567-e89b-12d3-a456-426614174011';
            ReferenceParser.parseReference.mockImplementation((reference) => ({
                id: reference.split('/')[1],
                resourceType: reference.split('/')[0],
                sourceAssigningAuthority: undefined
            }));
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockImplementation(({ query }) => Promise.resolve({
                    maxTimeMS: jest.fn(),
                    toArrayAsync: jest.fn().mockResolvedValue(
                        query._uuid === foundUuid
                            ? [{
                                status: 'active',
                                provision: {
                                    type: 'permit',
                                    actor: [{ reference: { reference: 'Organization/org-1', _sourceId: 'Organization/org-1' } }],
                                    purpose: [{ code: 'TREAT' }]
                                }
                            }]
                            : []
                    )
                }))
            });
            const actor = { reference: 'Organization/org-1', isOrganizationActor: true };

            const result = await manager.resolvePurposeOfEventCodesAsync({
                entitlements: [`Consent/${foundUuid}`, `Consent/${missingUuid}`],
                actor
            });

            expect(result).toBeNull();
            expect(actor.unresolvedConsentReference).toBe(`Consent/${missingUuid}`);
        });

        it('should reject as a transient error (isTransient/503), not resolve to null, when the Consent lookup errors', async () => {
            // A DB/lookup error is not proof the Consent doesn't exist -- it must surface as a
            // retryable error, not the permanent 401 a genuine "not found"
            // produces. See authService.verify()'s existing .catch() handling for this class of
            // error (mirrors getUserInfoFromUserInfoEndpoint/JWKS failures).
            ReferenceParser.parseReference.mockReturnValue({
                id: 'consent-id',
                resourceType: 'Consent',
                sourceAssigningAuthority: undefined
            });

            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockRejectedValue(new Error('mongo timeout'))
            });

            await expect(
                manager.resolvePurposeOfEventCodesAsync({ entitlements: ['Consent/consent-id'] })
            ).rejects.toMatchObject({
                message: 'Consent lookup temporarily unavailable',
                isTransient: true,
                statusCode: 503,
                cause: expect.objectContaining({ message: 'mongo timeout' })
            });
            expect(logWarn).toHaveBeenCalled();
        });

        it('should not overwrite an already-set statusCode on a transient lookup error', async () => {
            ReferenceParser.parseReference.mockReturnValue({
                id: 'consent-id',
                resourceType: 'Consent',
                sourceAssigningAuthority: undefined
            });

            const customError = new Error('rate limited');
            customError.statusCode = 429;
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockRejectedValue(customError)
            });

            await expect(
                manager.resolvePurposeOfEventCodesAsync({ entitlements: ['Consent/consent-id'] })
            ).rejects.toMatchObject({ isTransient: true, statusCode: 429 });
        });

        it('should return null (ambiguous) when a bare, authority-less id matches more than one Consent, without leaking either match', async () => {
            ReferenceParser.parseReference.mockReturnValue({
                id: 'shared-bare-id',
                resourceType: 'Consent',
                sourceAssigningAuthority: undefined
            });

            const mockCursor = {
                maxTimeMS: jest.fn(),
                toArrayAsync: jest.fn().mockResolvedValue([
                    { provision: { purpose: [{ code: 'TREAT' }] } },
                    { provision: { purpose: [{ code: 'HPAYMT' }] } }
                ])
            };
            const mockDatabaseQueryManager = { findAsync: jest.fn().mockResolvedValue(mockCursor) };
            mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);

            const result = await manager.resolvePurposeOfEventCodesAsync({
                entitlements: ['Consent/shared-bare-id']
            });

            expect(result).toBeNull();
            expect(mockDatabaseQueryManager.findAsync).toHaveBeenCalledWith({ query: { _sourceId: 'shared-bare-id' } });
            expect(logWarn).toHaveBeenCalled();
        });

        it('should return null overall when a Consent-reference entitlement is unresolvable, even alongside other entitlements', async () => {
            ReferenceParser.parseReference.mockImplementation((reference) => {
                if (reference === 'Consent/missing-consent-id') {
                    return { id: 'missing-consent-id', resourceType: 'Consent', sourceAssigningAuthority: undefined };
                }
                return { id: reference, resourceType: undefined, sourceAssigningAuthority: undefined };
            });

            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockResolvedValue({
                    maxTimeMS: jest.fn(),
                    toArrayAsync: jest.fn().mockResolvedValue([])
                })
            });

            const result = await manager.resolvePurposeOfEventCodesAsync({
                entitlements: ['FAMRQT', 'Consent/missing-consent-id']
            });

            expect(result).toBeNull();
        });

        it('should query by a deterministic uuid when the reference carries a sourceAssigningAuthority', async () => {
            ReferenceParser.parseReference.mockReturnValue({
                id: 'raw-id-123',
                resourceType: 'Consent',
                sourceAssigningAuthority: 'authority-1'
            });

            const mockCursor = {
                maxTimeMS: jest.fn(),
                toArrayAsync: jest.fn().mockResolvedValue([{ provision: { purpose: [{ code: 'TREAT' }] } }])
            };
            const mockDatabaseQueryManager = { findAsync: jest.fn().mockResolvedValue(mockCursor) };
            mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);

            await manager.resolvePurposeOfEventCodesAsync({
                entitlements: ['Consent/raw-id-123|authority-1']
            });

            expect(mockDatabaseQueryManager.findAsync).toHaveBeenCalledWith({
                query: { _uuid: generateUUIDv5('raw-id-123|authority-1') }
            });
        });

        it('should query by _sourceId when there is no uuid and no sourceAssigningAuthority', async () => {
            ReferenceParser.parseReference.mockReturnValue({
                id: 'raw-id-456',
                resourceType: 'Consent',
                sourceAssigningAuthority: undefined
            });

            const mockCursor = {
                maxTimeMS: jest.fn(),
                toArrayAsync: jest.fn().mockResolvedValue([{ provision: { purpose: [{ code: 'TREAT' }] } }])
            };
            const mockDatabaseQueryManager = { findAsync: jest.fn().mockResolvedValue(mockCursor) };
            mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);

            await manager.resolvePurposeOfEventCodesAsync({
                entitlements: ['Consent/raw-id-456']
            });

            expect(mockDatabaseQueryManager.findAsync).toHaveBeenCalledWith({
                query: { _sourceId: 'raw-id-456' }
            });
        });

        it('should return an empty array when the Consent has no provision.purpose', async () => {
            const consentUuid = '123e4567-e89b-12d3-a456-426614174003';
            ReferenceParser.parseReference.mockReturnValue({
                id: consentUuid,
                resourceType: 'Consent',
                sourceAssigningAuthority: undefined
            });

            const mockCursor = {
                maxTimeMS: jest.fn(),
                toArrayAsync: jest.fn().mockResolvedValue([{ provision: {} }])
            };
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockResolvedValue(mockCursor)
            });

            const result = await manager.resolvePurposeOfEventCodesAsync({
                entitlements: [`Consent/${consentUuid}`]
            });

            expect(result).toEqual([]);
        });

        describe('allowed connection types', () => {
            const consentUuid = '123e4567-e89b-12d3-a456-426614174004';
            const connectionTypeSystem = 'https://www.icanbwell.com/connectionType';

            const mockConsentLookup = (securityLabel) => {
                useRealReferenceParser();
                mockDatabaseQueryFactory.createQuery.mockReturnValue({
                    findAsync: jest.fn().mockResolvedValue({
                        maxTimeMS: jest.fn(),
                        toArrayAsync: jest.fn().mockResolvedValue([
                            {
                                _uuid: consentUuid,
                                status: 'active',
                                provision: {
                                    type: 'permit',
                                    actor: [{ reference: { reference: 'Organization/org-1', _sourceId: 'Organization/org-1' } }],
                                    purpose: [{ code: 'TREAT' }],
                                    securityLabel
                                }
                            }
                        ])
                    })
                });
            };

            it.each([
                ['no securityLabel (fails closed)', undefined, []],
                ['only non-connectionType labels (fails closed)', [{ system: 'https://www.icanbwell.com/other', code: 'x' }], []],
                ['one connection type', [{ system: connectionTypeSystem, code: 'treatment' }], ['treatment']],
                [
                    'several connection types',
                    [{ system: connectionTypeSystem, code: 'treatment' }, { system: connectionTypeSystem, code: 'proa' }],
                    ['treatment', 'proa']
                ],
                ['a differently-cased system', [{ system: connectionTypeSystem.toUpperCase(), code: 'treatment' }], ['treatment']],
                ['a single label object instead of an array', { system: connectionTypeSystem, code: 'treatment' }, ['treatment']],
                ['a label with no code (fails closed)', [{ system: connectionTypeSystem }], []],
                [
                    'a valid and a malformed label (fails closed)',
                    [{ system: connectionTypeSystem, code: 'treatment' }, { system: connectionTypeSystem, code: '' }],
                    []
                ]
            ])('sets actor.allowedConnectionTypes for a Consent with %s', async (_label, securityLabel, expected) => {
                mockConsentLookup(securityLabel);
                const actor = { reference: 'Organization/org-1', isOrganizationActor: true };

                const result = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [`Consent/${consentUuid}`],
                    actor
                });

                expect(result).toEqual(['TREAT']);
                expect(actor.allowedConnectionTypes).toEqual(expected);
            });

            it('logs the Consent id, not the label contents, when a connectionType label is malformed', async () => {
                mockConsentLookup([{ system: connectionTypeSystem }]);

                await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [`Consent/${consentUuid}`],
                    actor: { reference: 'Organization/org-1', isOrganizationActor: true }
                });

                expect(logWarn).toHaveBeenCalledWith(
                    expect.stringContaining('malformed'),
                    expect.objectContaining({ args: { consentId: consentUuid } })
                );
            });

            it.each([
                ['no securityLabel', undefined],
                ['a connectionType label', [{ system: connectionTypeSystem, code: 'treatment' }]]
            ])('does not set allowedConnectionTypes for a RelatedPerson actor whose Consent has %s', async (_label, securityLabel) => {
                mockConsentLookup(securityLabel);
                const actor = { reference: 'RelatedPerson/rp-1', isOrganizationActor: false };

                const result = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [`Consent/${consentUuid}`],
                    actor
                });

                expect(result).toEqual(['TREAT']);
                expect(actor).not.toHaveProperty('allowedConnectionTypes');
            });

            it('resolves purpose codes without an actor', async () => {
                mockConsentLookup([{ system: connectionTypeSystem, code: 'treatment' }]);

                const result = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [`Consent/${consentUuid}`]
                });

                expect(result).toEqual(['TREAT']);
            });
        });
    });

    describe('Consent checks', () => {
        beforeEach(() => {
            useRealReferenceParser();
        });

        afterEach(() => {
            restoreDefaultReferenceParserMock();
        });

        it.each([
            ['a uuid reference by _uuid', { _uuid: ACTOR_REFERENCE }, ACTOR_REFERENCE, true],
            ['a uuid reference stored under another uuid', { _uuid: 'RelatedPerson/other' }, ACTOR_REFERENCE, false],
            [
                'an id with its source assigning authority',
                { _sourceId: 'RelatedPerson/rp-1', _sourceAssigningAuthority: 'client-1' },
                'RelatedPerson/rp-1|client-1',
                true
            ],
            [
                'an id with another source assigning authority',
                { _sourceId: 'RelatedPerson/rp-1', _sourceAssigningAuthority: 'client-2' },
                'RelatedPerson/rp-1|client-1',
                false
            ],
            [
                'a person proxy patient as the server stores it',
                {
                    _uuid: `Patient/person.${GRANTOR_PERSON_UUID}`,
                    _sourceId: `Patient/person.${GRANTOR_PERSON_UUID}`
                },
                `Patient/person.${GRANTOR_PERSON_UUID}`,
                true
            ],
            ['a missing stored reference', undefined, ACTOR_REFERENCE, false]
        ])('referenceMatches %s', (_label, storedReference, reference, expected) => {
            expect(DelegatedAccessRulesManager.referenceMatches(storedReference, reference)).toBe(expected);
        });

        it.each([
            ['a uuid Consent reference', `Consent/${CONSENT_UUID}`, true],
            ['a Consent reference with an authority', 'Consent/consent-source-id|bwell', true],
            ['a purpose-of-use code', 'FAMRQT', false],
            ['a reference to another resource type', 'Patient/patient-1', false],
            ['a Consent url', 'https://fhir.example.com/Consent/1', false],
            ['a number', 42, false],
            ['null', null, false],
            ['an object', { reference: `Consent/${CONSENT_UUID}` }, false]
        ])('isConsentReference is %s for %s', (_label, entitlement, expected) => {
            expect(DelegatedAccessRulesManager.isConsentReference(entitlement)).toBe(expected);
        });

        const now = new Date('2025-12-24T20:00:00.000Z');
        const otherRelatedPerson = 'RelatedPerson/0e6f9a35-8b0c-4c47-9b1a-2f3d4e5f6a7b';

        it.each([
            ['the valid Consent', () => {}, null],
            ['an inactive Consent', (c) => { c.status = 'inactive'; }, REASON.CONSENT_NOT_ACTIVE],
            ['a deny provision', (c) => { c.provision.type = 'deny'; }, REASON.PROVISION_NOT_PERMIT],
            [
                'no data-sharing category',
                (c) => { c.category = [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'IDSCL' }] }]; },
                REASON.CATEGORY_NOT_ALLOWED
            ],
            ['no period', (c) => { delete c.provision.period; }, REASON.PERIOD_MISSING],
            ['a start in the future', (c) => { c.provision.period.start = '2025-12-25T00:00:00.000Z'; }, REASON.PERIOD_NOT_STARTED],
            ['an unparseable start', (c) => { c.provision.period.start = 'not-a-date'; }, REASON.PERIOD_INVALID],
            ['an empty-string start', (c) => { c.provision.period.start = ''; }, REASON.PERIOD_INVALID],
            ['an empty-string end', (c) => { c.provision.period.end = ''; }, REASON.PERIOD_INVALID],
            ['empty-string start and end', (c) => { c.provision.period = { start: '', end: '' }; }, REASON.PERIOD_INVALID],
            ['an end in the past', (c) => { c.provision.period.end = '2025-12-24T00:00:00.000Z'; }, REASON.PERIOD_ENDED],
            ['a date-only end earlier today', (c) => { c.provision.period.end = '2025-12-24'; }, REASON.PERIOD_ENDED],
            ['only a past start', (c) => { delete c.provision.period.end; }, null],
            ['only a future end', (c) => { delete c.provision.period.start; }, null],
            [
                'another grantor',
                (c) => { c.patient = { reference: 'Patient/person.other', _sourceId: 'Patient/person.other' }; },
                REASON.GRANTOR_MISMATCH
            ],
            [
                'another delegate',
                (c) => { c.provision.actor = [{ reference: { reference: otherRelatedPerson, _uuid: otherRelatedPerson } }]; },
                REASON.ACTOR_MISMATCH
            ],
            ['no provision actor', (c) => { delete c.provision.actor; }, REASON.ACTOR_MISMATCH],
            [
                'the delegate as the second actor',
                (c) => { c.provision.actor.unshift({ reference: { reference: otherRelatedPerson, _uuid: otherRelatedPerson } }); },
                null
            ]
        ])('consentGrantsAccess for %s', (_label, mutate, reason) => {
            const consent = buildValidConsent();
            mutate(consent);
            logWarn.mockClear();

            const grantsAccess = manager.consentGrantsAccess({
                consent,
                actorReference: ACTOR_REFERENCE,
                personIdFromJwtToken: GRANTOR_PERSON_UUID,
                now
            });

            expect(grantsAccess).toBe(reason === null);
            expect(logWarn.mock.calls).toEqual(reason === null ? [] : [[
                'Delegated Consent refused',
                expect.objectContaining({ reason, args: { consentReference: CONSENT_REFERENCE } })
            ]]);
        });

        const ORGANIZATION_REFERENCE = 'Organization/0b6a3c1e-7d2f-4e8a-9c4b-5f6e7d8c9a0b';
        const OTHER_ORGANIZATION_REFERENCE = 'Organization/1c7b4d2f-8e3a-4f9b-8d5c-6a7f8e9d0b1c';
        /**
         * A stored org-level treatment attestation (no `patient`) naming ORGANIZATION_REFERENCE.
         */
        const buildValidAttestation = () => ({
            _uuid: CONSENT_UUID,
            status: 'active',
            provision: {
                type: 'permit',
                period: { start: '2024-01-01T00:00:00.000Z', end: '2099-12-31T00:00:00.000Z' },
                actor: [{ reference: { reference: ORGANIZATION_REFERENCE, _uuid: ORGANIZATION_REFERENCE } }],
                purpose: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: 'TREAT' }]
            }
        });

        it.each([
            ['the valid attestation', () => {}, null],
            ['an inactive attestation', (c) => { c.status = 'inactive'; }, REASON.CONSENT_NOT_ACTIVE],
            ['a rejected attestation', (c) => { c.status = 'rejected'; }, REASON.CONSENT_NOT_ACTIVE],
            ['a deny provision', (c) => { c.provision.type = 'deny'; }, REASON.PROVISION_NOT_PERMIT],
            ['no provision type', (c) => { delete c.provision.type; }, REASON.PROVISION_NOT_PERMIT],
            ['no period (unbounded, as the identity gateway treats it)', (c) => { delete c.provision.period; }, null],
            ['a start in the future', (c) => { c.provision.period.start = '2025-12-25T00:00:00.000Z'; }, REASON.PERIOD_NOT_STARTED],
            ['an end in the past', (c) => { c.provision.period.end = '2025-12-24T00:00:00.000Z'; }, REASON.PERIOD_ENDED],
            ['an unparseable end', (c) => { c.provision.period.end = 'not-a-date'; }, REASON.PERIOD_INVALID],
            ['an empty-string start', (c) => { c.provision.period.start = ''; }, REASON.PERIOD_INVALID],
            ['only a past start', (c) => { delete c.provision.period.end; }, null],
            [
                'another Organization as actor',
                (c) => { c.provision.actor = [{ reference: { reference: OTHER_ORGANIZATION_REFERENCE, _uuid: OTHER_ORGANIZATION_REFERENCE } }]; },
                REASON.ACTOR_MISMATCH
            ],
            ['no provision actor', (c) => { delete c.provision.actor; }, REASON.ACTOR_MISMATCH],
            [
                'the Organization as the second actor',
                (c) => { c.provision.actor.unshift({ reference: { reference: OTHER_ORGANIZATION_REFERENCE, _uuid: OTHER_ORGANIZATION_REFERENCE } }); },
                null
            ]
        ])('getOrganizationConsentRefusalReason for %s', (_label, mutate, reason) => {
            const consent = buildValidAttestation();
            mutate(consent);

            expect(manager.getOrganizationConsentRefusalReason({
                consent,
                actorReference: ORGANIZATION_REFERENCE,
                now
            })).toBe(reason);
        });

        describe('resolvePurposeOfEventCodesAsync for an Organization actor', () => {
            const organizationActor = () => ({ reference: ORGANIZATION_REFERENCE, isOrganizationActor: true });

            it('resolves a valid attestation as today, with no refusal logged', async () => {
                mockConsentLookupReturning([buildValidAttestation()]);
                logWarn.mockClear();
                const actor = organizationActor();

                const result = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [CONSENT_REFERENCE],
                    actor
                });

                expect(result).toEqual(['TREAT']);
                expect(actor.allowedConnectionTypes).toEqual([]);
                expect(logWarn).not.toHaveBeenCalled();
            });

            it.each([
                ['revoked', (c) => { c.status = 'inactive'; }, REASON.CONSENT_NOT_ACTIVE],
                ['expired', (c) => { c.provision.period.end = '2000-01-01T00:00:00.000Z'; }, REASON.PERIOD_ENDED],
                ['not yet started', (c) => { c.provision.period.start = '2098-01-01T00:00:00.000Z'; }, REASON.PERIOD_NOT_STARTED],
                ['a deny', (c) => { c.provision.type = 'deny'; }, REASON.PROVISION_NOT_PERMIT],
                [
                    'for another Organization',
                    (c) => { c.provision.actor = [{ reference: { reference: OTHER_ORGANIZATION_REFERENCE, _uuid: OTHER_ORGANIZATION_REFERENCE } }]; },
                    REASON.ACTOR_MISMATCH
                ]
            ])('rejects with a 403 carrying the reason when the attestation is %s', async (_label, mutate, reason) => {
                const consent = buildValidAttestation();
                mutate(consent);
                mockConsentLookupReturning([consent]);
                logWarn.mockClear();

                const error = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [CONSENT_REFERENCE],
                    actor: organizationActor()
                }).catch((e) => e);

                expect(error.statusCode).toBe(403);
                expect(error.reason).toBe(reason);
                expect(error.message).not.toContain(reason);
                expect(logWarn).toHaveBeenCalledWith('Delegated Consent refused', expect.objectContaining({
                    reason,
                    args: { consentReference: CONSENT_REFERENCE }
                }));
            });

            it('does not check the Consent for a RelatedPerson actor', async () => {
                const consent = buildValidAttestation();
                consent.status = 'inactive';
                mockConsentLookupReturning([consent]);

                const result = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [CONSENT_REFERENCE],
                    actor: { reference: ACTOR_REFERENCE, isOrganizationActor: false }
                });

                expect(result).toEqual(['TREAT']);
            });

            it.each([
                ['an inactive Consent and no actor', undefined],
                ['an inactive Consent and an actor that is not an Organization', { reference: ACTOR_REFERENCE }]
            ])('resolves %s without checking the Consent', async (_label, actor) => {
                const consent = buildValidAttestation();
                consent.status = 'inactive';
                mockConsentLookupReturning([consent]);

                const result = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [CONSENT_REFERENCE],
                    actor
                });

                expect(result).toEqual(['TREAT']);
            });

            it.each([
                ['not found', []],
                ['ambiguous', [buildValidAttestation(), buildValidAttestation()]]
            ])('still returns null, not a 403, when the Consent is %s', async (_label, consents) => {
                mockConsentLookupReturning(consents);

                const result = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [CONSENT_REFERENCE],
                    actor: organizationActor()
                });

                expect(result).toBeNull();
            });

            it('still rejects with a transient 503, not a 403, when the lookup fails', async () => {
                mockDatabaseQueryFactory.createQuery.mockReturnValue({
                    findAsync: jest.fn().mockRejectedValue(new Error('connection reset'))
                });

                const error = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [CONSENT_REFERENCE],
                    actor: organizationActor()
                }).catch((e) => e);

                expect(error).toMatchObject({ isTransient: true, statusCode: 503 });
            });

            it('keeps bare codes alongside a valid attestation\'s purpose codes', async () => {
                mockConsentLookupReturning([buildValidAttestation()]);

                const result = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: ['FAMRQT', CONSENT_REFERENCE],
                    actor: organizationActor()
                });

                expect(result).toEqual(['FAMRQT', 'TREAT']);
            });

            it('refuses when any of several named Consents no longer grants access', async () => {
                const revoked = buildValidAttestation();
                revoked.status = 'inactive';
                const lookup = mockConsentLookupReturning([buildValidAttestation()]);
                lookup.findAsync
                    .mockResolvedValueOnce({
                        maxTimeMS: jest.fn(),
                        toArrayAsync: jest.fn().mockResolvedValue([buildValidAttestation()])
                    })
                    .mockResolvedValueOnce({
                        maxTimeMS: jest.fn(),
                        toArrayAsync: jest.fn().mockResolvedValue([revoked])
                    });

                const error = await manager.resolvePurposeOfEventCodesAsync({
                    entitlements: [CONSENT_REFERENCE, 'Consent/7e2f5b1a-4c3d-4e8f-9a6b-1c2d3e4f5a6b'],
                    actor: organizationActor()
                }).catch((e) => e);

                expect(error).toMatchObject({ statusCode: 403, reason: REASON.CONSENT_NOT_ACTIVE });
            });
        });
    });
    describe('decideResourceAccess', () => {
        const rulesWith = (entries) => ({ resourcePermissions: new Map(entries) });
        const observationRs = rulesWith([['Observation', ['r', 's']]]);

        it.each([
            ['r', true, null],
            ['s', true, null],
            ['rs', true, null],
            ['read', true, null],
            ['u', false, 'resource_type_not_permitted'],
            ['ru', false, 'resource_type_not_permitted'],
            ['write', false, 'resource_type_not_permitted'],
            ['c', false, 'resource_type_not_permitted']
        ])('accessRequested %s for a type with letters r and s: allowed %s', (accessRequested, allowed, reason) => {
            const decision = manager.decideResourceAccess({
                filteringRules: observationRs,
                resourceType: 'Observation',
                accessRequested
            });

            expect(decision).toEqual({ allowed, reason });
        });

        it.each([
            ['write maps to c and u', 'write', ['c', 'u'], true],
            ['write needs u too', 'write', ['c'], false],
            ['read maps to r and s', 'read', ['r', 's'], true],
            ['read needs s too', 'read', ['r'], false],
            ['d needs d', 'd', ['c', 'r', 'u', 's'], false]
        ])('legacy and combined letters: %s', (_label, accessRequested, letters, allowed) => {
            const decision = manager.decideResourceAccess({
                filteringRules: rulesWith([['Observation', letters]]),
                resourceType: 'Observation',
                accessRequested
            });

            expect(decision.allowed).toBe(allowed);
        });

        it.each([
            ['the type has no entry', rulesWith([['Condition', ['r', 's']]])],
            ['the map is empty', rulesWith([])],
            ['resourcePermissions is undefined', {}],
            ['the rules are missing', null]
        ])('refuses with resource_type_not_permitted when %s', (_label, filteringRules) => {
            const decision = manager.decideResourceAccess({
                filteringRules,
                resourceType: 'Observation',
                accessRequested: 'r'
            });

            expect(decision).toEqual({ allowed: false, reason: 'resource_type_not_permitted' });
        });

        it('does not read the entry of a type by prototype name', () => {
            const decision = manager.decideResourceAccess({
                filteringRules: observationRs,
                resourceType: 'constructor',
                accessRequested: 'r'
            });

            expect(decision.allowed).toBe(false);
        });
    });

    describe('decideStoredLabels', () => {
        const SYSTEM = 'https://www.icanbwell.com/sensitivity-category';
        const buildRules = ({ denied, permitted }) => {
            const rules = { consentId: 'consent-1' };
            Object.defineProperty(rules, 'deniedSensitiveCategories', { value: denied, enumerable: false });
            if (permitted !== undefined) {
                Object.defineProperty(rules, 'permittedSensitiveCategories', {
                    value: permitted,
                    enumerable: false
                });
            }
            return rules;
        };
        const wikiRules = buildRules({
            denied: ['HL-SENS-HIVST', 'HL-SENS-MHSM'],
            permitted: ['BWELL-SENS-MAMMO', 'HL-SENS-GD', 'HL-SENS-STI']
        });
        const storedWith = (...codes) => ({
            resourceType: 'Observation',
            meta: { security: codes.map((code) => ({ system: SYSTEM, code })) }
        });

        beforeEach(() => {
            Object.defineProperty(mockConfigManager, 'resourceTypesForUnclassifiedTagging', {
                get: () => new Set(['Observation']),
                configurable: true
            });
        });

        it.each([
            ['a tagged type with no label', 'Observation', [], true, null],
            ['a tagged type with a permitted label', 'Observation', ['BWELL-SENS-MAMMO'], true, null],
            ['an untagged type with no label', 'DiagnosticReport', [], true, null],
            ['an untagged type with a permitted label', 'DiagnosticReport', ['BWELL-SENS-MAMMO'], true, null],
            ['an untagged type with two permitted labels', 'DiagnosticReport', ['BWELL-SENS-MAMMO', 'HL-SENS-STI'], true, null],
            ['an untagged type with a denied label', 'DiagnosticReport', ['HL-SENS-HIVST'], false, 'sensitive_label_denied'],
            ['an untagged type with a label that is not permitted', 'DiagnosticReport', ['HL-SENS-UNLISTED'], false, 'sensitive_label_not_permitted'],
            ['an untagged type with the unclassified label', 'DiagnosticReport', ['unclassified'], false, 'unclassified_stored'],
            ['a stored resource without a resource type and a permitted label', undefined, ['BWELL-SENS-MAMMO'], true, null]
        ])('decides %s', (_label, resourceType, codes, allowed, reason) => {
            const storedResource = { ...storedWith(...codes), resourceType };

            const decision = manager.decideStoredLabels({ filteringRules: wikiRules, storedResource });

            expect(decision).toEqual({ allowed, reason });
        });

        it.each([
            ['no labels', [], true, null],
            ['a permitted label', ['BWELL-SENS-MAMMO'], true, null],
            ['another permitted label', ['HL-SENS-STI'], true, null],
            ['a denied label', ['HL-SENS-HIVST'], false, 'sensitive_label_denied'],
            ['a denied and a permitted label', ['HL-SENS-HIVST', 'BWELL-SENS-MAMMO'], false, 'sensitive_label_denied'],
            ['a permitted then a denied label', ['BWELL-SENS-MAMMO', 'HL-SENS-MHSM'], false, 'sensitive_label_denied'],
            ['a label that is neither permitted nor denied', ['HL-SENS-UNLISTED'], false, 'sensitive_label_not_permitted'],
            ['the unclassified label', ['unclassified'], false, 'unclassified_stored'],
            ['unclassified and a permitted label', ['BWELL-SENS-MAMMO', 'unclassified'], false, 'unclassified_stored']
        ])('with %s on the stored resource', (_label, codes, allowed, reason) => {
            const decision = manager.decideStoredLabels({
                filteringRules: wikiRules,
                storedResource: storedWith(...codes)
            });

            expect(decision).toEqual({ allowed, reason });
        });

        it('treats a missing permitted list as empty so any label is refused', () => {
            const decision = manager.decideStoredLabels({
                filteringRules: buildRules({ denied: [] }),
                storedResource: storedWith('BWELL-SENS-MAMMO')
            });

            expect(decision).toEqual({ allowed: false, reason: 'sensitive_label_not_permitted' });
        });

        it('compares the system case-insensitively', () => {
            const decision = manager.decideStoredLabels({
                filteringRules: wikiRules,
                storedResource: {
                    meta: { security: [{ system: SYSTEM.toUpperCase(), code: 'HL-SENS-HIVST' }] }
                }
            });

            expect(decision.reason).toBe('sensitive_label_denied');
        });

        it.each([
            ['no meta', {}],
            ['meta without security', { meta: {} }],
            ['security that is not an array', { meta: { security: 'x' } }],
            [
                'entries of other systems, null entries and a non-string system',
                {
                    meta: {
                        security: [
                            null,
                            { system: 'https://www.icanbwell.com/owner', code: 'HL-SENS-HIVST' },
                            { system: 42, code: 'HL-SENS-HIVST' },
                            { code: 'HL-SENS-HIVST' },
                            { system: SYSTEM }
                        ]
                    }
                }
            ]
        ])('allows when the stored resource has no sensitivity label (%s)', (_label, storedResource) => {
            const decision = manager.decideStoredLabels({ filteringRules: wikiRules, storedResource });

            expect(decision).toEqual({ allowed: true, reason: null });
        });
    });

    describe('isDataSharingAccessConsent', () => {
        const SYSTEM = 'http://www.icanbwell.com/consent-category';
        const consentWith = (category) => ({ resourceType: 'Consent', category });

        it.each([
            ['the data-sharing access category', consentWith([{ coding: [{ system: SYSTEM, code: 'dataSharingAccess' }] }])],
            [
                'the category among other categories and codings',
                consentWith([
                    { coding: [{ system: SYSTEM, code: 'dataConnectionViewControl' }] },
                    { coding: [{ system: 'urn:other', code: 'x' }, { system: SYSTEM, code: 'dataSharingAccess' }] }
                ])
            ]
        ])('is true for a Consent with %s', (_label, resource) => {
            expect(manager.isDataSharingAccessConsent(resource)).toBe(true);
        });

        it('follows the configured data-sharing access codes', () => {
            Object.defineProperty(mockConfigManager, 'dataSharingAccessCodes', {
                get: () => ['customSharingCode'],
                configurable: true
            });

            expect(
                manager.isDataSharingAccessConsent(
                    consentWith([{ coding: [{ system: SYSTEM, code: 'customSharingCode' }] }])
                )
            ).toBe(true);
            expect(
                manager.isDataSharingAccessConsent(
                    consentWith([{ coding: [{ system: SYSTEM, code: 'dataSharingAccess' }] }])
                )
            ).toBe(false);
        });

        it.each([
            ['a Consent of another category', consentWith([{ coding: [{ system: SYSTEM, code: 'dataConnectionViewControl' }] }])],
            ['the right code in another system', consentWith([{ coding: [{ system: 'urn:other', code: 'dataSharingAccess' }] }])],
            ['a Consent with no category', { resourceType: 'Consent' }],
            ['a category that is not an array', consentWith({ coding: [{ system: SYSTEM, code: 'dataSharingAccess' }] })],
            ['a null category entry', consentWith([null])],
            ['a coding that is not an array', consentWith([{ coding: 'dataSharingAccess' }])],
            ['a resource that is not a Consent', { resourceType: 'Observation', category: [{ coding: [{ system: SYSTEM, code: 'dataSharingAccess' }] }] }],
            ['null', null],
            ['undefined', undefined]
        ])('is false for %s', (_label, resource) => {
            expect(manager.isDataSharingAccessConsent(resource)).toBe(false);
        });
    });
});
