'use strict';

const { describe, beforeEach, afterEach, it, expect, jest } = require('@jest/globals');

// NOTE: this project's jest config applies no transform to source files, so babel-jest's
// automatic hoisting of `jest.mock()` above requires does not happen here. Every `jest.mock()`
// below MUST stay physically above the `require('../../../utils/delegatedAccessRulesManager')`
// line (and any other require of a mocked module) -- otherwise the module under test captures
// the real (unmocked) dependency in its own closure at require-time, silently.
jest.mock('../../../utils/mongoQuerySimplifier', () => ({
    MongoQuerySimplifier: {
        simplifyFilter: jest.fn(({ filter }) => filter)
    }
}));

jest.mock('../../../operations/query/filters/searchFilterFromReference', () => ({
    SearchFilterFromReference: {
        buildFilter: jest.fn().mockReturnValue([{ 'patient._uuid': { $in: ['person.person-123'] } }])
    }
}));

jest.mock('../../../utils/referenceParser', () => ({
    ReferenceParser: {
        parseReference: jest.fn().mockReturnValue({
            id: 'actor-1',
            resourceType: 'Practitioner',
            sourceAssigningAuthority: undefined
        })
    }
}));

jest.mock('../../../utils/querybuilder.util', () => ({
    dateQueryBuilder: jest.fn().mockReturnValue({ $lte: '2026-01-01' })
}));

jest.mock('../../../operations/common/logging', () => ({
    logWarn: jest.fn()
}));

const { DelegatedAccessRulesManager } = require('../../../utils/delegatedAccessRulesManager');
const { ConfigManager } = require('../../../utils/configManager');
const { DatabaseQueryFactory } = require('../../../dataLayer/databaseQueryFactory');
const { CustomTracer } = require('../../../utils/customTracer');
const { ReferenceParser } = require('../../../utils/referenceParser');
const { generateUUIDv5 } = require('../../../utils/uid.util');
const { logWarn } = require('../../../operations/common/logging');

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
                'read and write',
                ['c', 'r', 'u', 'd', 's'],
                ['QuestionnaireResponse'],
                [['QuestionnaireResponse', ['c', 'r', 'u', 'd', 's']]]
            ],
            ['letters out of order and repeated', ['s', 'r', 's', 'c'], ['Task'], [['Task', ['c', 'r', 's']]]],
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
                'letters other than c, r, u, d and s',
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
                resourceEntry({ letters: ['r'], classCodes: ['Condition'] }),
                resourceEntry({ letters: ['s', 'u'], classCodes: ['Condition'] })
            ]);

            const result = manager.parseConsentFilteringRules({ consent });

            expect(result.resourcePermissions).toEqual(new Map([['Condition', ['r', 'u', 's']]]));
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
            expect(result.actorConsentQueryOptions).toEqual([]);
            // customTracer.trace should NOT have been called (cache hit)
            expect(mockCustomTracer.trace).not.toHaveBeenCalled();
        });

        it('should bypass cache when _debug is true', async () => {
            const actor = {
                reference: 'Practitioner/actor-1',
                _filteringRules: {
                    consentId: 'cached-consent',
                    consentVersion: '1'
                }
            };

            // Mock the fetch to return something different
            const mockCursor = {
                maxTimeMS: jest.fn(),
                hint: jest.fn(),
                getCollection: jest.fn().mockReturnValue('Consent_4_0_0'),
                explainAsync: jest.fn().mockResolvedValue([{ stage: 'IXSCAN' }]),
                toArrayAsync: jest.fn().mockResolvedValue([{
                    _uuid: 'new-consent',
                    meta: { versionId: '2' },
                    provision: { period: { start: '2025-01-01' } }
                }])
            };

            const mockDatabaseQueryManager = {
                findAsync: jest.fn().mockResolvedValue(mockCursor)
            };
            mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);

            const result = await manager.getFilteringRulesAsync({
                actor,
                personIdFromJwtToken: 'person-123',
                _debug: true
            });

            // Should have queried the DB (not used cache)
            expect(mockCustomTracer.trace).toHaveBeenCalled();
            expect(result.filteringRules.consentId).toBe('new-consent');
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

        it('should return null filteringRules when no consent found', async () => {
            const actor = { reference: 'Practitioner/actor-1' };

            const mockCursor = {
                maxTimeMS: jest.fn(),
                hint: jest.fn(),
                getCollection: jest.fn().mockReturnValue('Consent_4_0_0'),
                explainAsync: jest.fn().mockResolvedValue([]),
                toArrayAsync: jest.fn().mockResolvedValue([])
            };

            const mockDatabaseQueryManager = {
                findAsync: jest.fn().mockResolvedValue(mockCursor)
            };
            mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);

            const result = await manager.getFilteringRulesAsync({
                actor,
                personIdFromJwtToken: 'person-123'
            });

            expect(result.filteringRules).toBeNull();
            // Should cache the null result on actor
            expect(actor._filteringRules).toBeNull();
        });

        it('should throw ForbiddenError when multiple consents found', async () => {
            const actor = { reference: 'Practitioner/actor-1' };

            const mockCursor = {
                maxTimeMS: jest.fn(),
                hint: jest.fn(),
                getCollection: jest.fn().mockReturnValue('Consent_4_0_0'),
                explainAsync: jest.fn().mockResolvedValue([]),
                toArrayAsync: jest.fn().mockResolvedValue([
                    { _uuid: 'consent-1', meta: { versionId: '1' } },
                    { _uuid: 'consent-2', meta: { versionId: '1' } }
                ])
            };

            const mockDatabaseQueryManager = {
                findAsync: jest.fn().mockResolvedValue(mockCursor)
            };
            mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);

            await expect(
                manager.getFilteringRulesAsync({
                    actor,
                    personIdFromJwtToken: 'person-123'
                })
            ).rejects.toThrow('ambiguous permissions');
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
            const actor = { reference: 'Practitioner/actor-1' };

            const mockCursor = {
                maxTimeMS: jest.fn(),
                hint: jest.fn(),
                getCollection: jest.fn().mockReturnValue('Consent_4_0_0'),
                explainAsync: jest.fn().mockResolvedValue([]),
                toArrayAsync: jest.fn().mockResolvedValue([])
            };

            const mockDatabaseQueryManager = {
                findAsync: jest.fn().mockResolvedValue(mockCursor)
            };
            mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);

            const result = await manager.hasValidConsentAsync({
                actor,
                personIdFromJwtToken: 'person-123'
            });

            expect(result).toBe(false);
            expect(actor.consentPolicy).toBeUndefined();
        });

        it('should return true and set consentPolicy when consent found', async () => {
            const actor = { reference: 'Practitioner/actor-1' };

            const mockCursor = {
                maxTimeMS: jest.fn(),
                hint: jest.fn(),
                getCollection: jest.fn().mockReturnValue('Consent_4_0_0'),
                explainAsync: jest.fn().mockResolvedValue([]),
                toArrayAsync: jest.fn().mockResolvedValue([{
                    _uuid: 'consent-abc',
                    meta: { versionId: '3' },
                    provision: { period: { start: '2024-01-01', end: '2026-12-31' } }
                }])
            };

            const mockDatabaseQueryManager = {
                findAsync: jest.fn().mockResolvedValue(mockCursor)
            };
            mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);

            const result = await manager.hasValidConsentAsync({
                actor,
                personIdFromJwtToken: 'person-123'
            });

            expect(result).toBe(true);
            expect(actor.consentPolicy).toBe('Consent/consent-abc?version=3');
        });

        it('BUG: consentVersion undefined produces malformed consentPolicy string', async () => {
            // When consent has no meta.versionId, consentVersion will be undefined
            // The consentPolicy string becomes: "Consent/consent-id?version=undefined"
            const actor = { reference: 'Practitioner/actor-1' };

            const mockCursor = {
                maxTimeMS: jest.fn(),
                hint: jest.fn(),
                getCollection: jest.fn().mockReturnValue('Consent_4_0_0'),
                explainAsync: jest.fn().mockResolvedValue([]),
                toArrayAsync: jest.fn().mockResolvedValue([{
                    _uuid: 'consent-no-meta',
                    // No meta field!
                    provision: { period: { start: '2024-01-01', end: '2026-12-31' } }
                }])
            };

            const mockDatabaseQueryManager = {
                findAsync: jest.fn().mockResolvedValue(mockCursor)
            };
            mockDatabaseQueryFactory.createQuery.mockReturnValue(mockDatabaseQueryManager);

            const result = await manager.hasValidConsentAsync({
                actor,
                personIdFromJwtToken: 'person-123'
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
                message: 'mongo timeout',
                isTransient: true,
                statusCode: 503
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
                ReferenceParser.parseReference.mockReturnValue({
                    id: consentUuid,
                    resourceType: 'Consent',
                    sourceAssigningAuthority: undefined
                });
                mockDatabaseQueryFactory.createQuery.mockReturnValue({
                    findAsync: jest.fn().mockResolvedValue({
                        maxTimeMS: jest.fn(),
                        toArrayAsync: jest.fn().mockResolvedValue([
                            { _uuid: consentUuid, provision: { purpose: [{ code: 'TREAT' }], securityLabel } }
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
