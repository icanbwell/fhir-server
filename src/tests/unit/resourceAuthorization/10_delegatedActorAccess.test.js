'use strict';

/**
 * Regression tests for docs/resource-authorization.md §10 "Delegated actor access".
 *
 * A delegated actor (`userType: 'delegatedUser'`) is a RelatedPerson-like caller acting on behalf
 * of a Person via a JWT `act` claim. §10 documents six composed steps; this file verifies each one
 * against the REAL implementations (never a stand-in class):
 *
 *   1. Detection            - AuthService.processForDelegatedActor / processUserInfo
 *   2. Operation restriction - DelegatedAccessManager.verifyAccess
 *   3. Pre-query consent gate - DelegatedAccessScopeManager.decideAccessAsync
 *   4. Query path            - not re-tested here (covered by the patient-scope routing tests)
 *   5. Sensitive-data exclusion - DataSharingManager.updateQueryForDelegatedAccessSensitiveData,
 *      composed with the REAL DelegatedAccessRulesManager (only its DB/tracer collaborators are
 *      stubbed) so the request-scoped `actor._filteringRules` cache is exercised for real.
 *   6. Content-level filtering - CompositionSectionFilterEnrichmentProvider, composed with the REAL
 *      filterCompositionSensitiveSections util, proving that an `unclassified`-only section IS
 *      stripped here too, mirroring step 5's query-level filter (which always excludes
 *      `unclassified` regardless of the grantor's Consent-derived denylist).
 *
 * IMPORTANT: `src/tests/unit/operations/security/delegatedAccessScopeManager.test.js` is excluded
 * from CI (see jest.config.js testPathIgnorePatterns) because it asserts against an inline
 * stand-in class instead of the real DelegatedAccessScopeManager, producing a fabricated
 * "CRITICAL: null actor fail-open" finding that does NOT reproduce against the real code. The
 * real `decideAccessAsync` already refuses a null/undefined actor or personId -
 * this file proves that against the real class instead of repeating the fabrication.
 */
const { describe, test, it, expect, beforeEach, jest } = require('@jest/globals');

const { AuthService } = require('../../../strategies/authService');
const { ConfigManager } = require('../../../utils/configManager');
const {
    WellKnownConfigurationManager
} = require('../../../utils/wellKnownConfiguration/wellKnownConfigurationManager');

const { DelegatedAccessManager } = require('../../../utils/delegatedAccessManager');
const {
    DelegatedAccessScopeManager
} = require('../../../operations/security/delegatedAccessScopeManager');
const { DelegatedAccessRulesManager } = require('../../../utils/delegatedAccessRulesManager');
const { CallerPersonLoader } = require('../../../utils/callerPersonLoader');
const { DataSharingManager } = require('../../../operations/search/dataSharingManager');
const {
    CompositionSectionFilterEnrichmentProvider
} = require('../../../enrich/providers/compositionSectionFilterEnrichmentProvider');

const { DatabaseQueryFactory } = require('../../../dataLayer/databaseQueryFactory');
const { CustomTracer } = require('../../../utils/customTracer');
const { PatientFilterManager } = require('../../../fhir/patientFilterManager');
const { SearchQueryBuilder } = require('../../../operations/search/searchQueryBuilder');
const { BwellPersonFinder } = require('../../../utils/bwellPersonFinder');
const { ProaConsentManager } = require('../../../operations/search/proaConsentManager');
const { CmsConsentManager } = require('../../../operations/search/cmsConsentManager');
const { RequestSpecificCache } = require('../../../utils/requestSpecificCache');

const { AUTH_USER_TYPES, DELEGATED_ACCESS, SENSITIVE_CATEGORY } = require('../../../constants');

jest.mock('../../../operations/common/logging', () => ({
    logError: jest.fn(),
    logInfo: jest.fn(),
    logDebug: jest.fn(),
    logWarn: jest.fn()
}));

// These mocks are registered after the modules above are required, so those modules keep the
// real implementations. DelegatedAccessRulesManager's caching, Consent checks, and parsing under
// test are the real class, exercised end-to-end through DataSharingManager; only the database is
// stubbed (mockDatabaseQueryFactory).
jest.mock('../../../operations/query/filters/searchFilterFromReference', () => ({
    SearchFilterFromReference: {
        buildFilter: jest.fn().mockReturnValue([{ 'patient._uuid': { $in: ['person.person-1'] } }])
    }
}));
jest.mock('../../../utils/referenceParser', () => ({
    ReferenceParser: {
        parseReference: jest.fn().mockReturnValue({
            id: 'rp-1',
            resourceType: 'RelatedPerson',
            sourceAssigningAuthority: undefined
        })
    }
}));
jest.mock('../../../utils/querybuilder.util', () => ({
    dateQueryBuilder: jest.fn().mockReturnValue({ $lte: '2026-01-01' })
}));

function createMockInstance(ClassType) {
    return Object.create(ClassType.prototype);
}

function createCursor(consentResources) {
    return {
        maxTimeMS: jest.fn(),
        hint: jest.fn(),
        getCollection: jest.fn().mockReturnValue('Consent_4_0_0'),
        explainAsync: jest.fn().mockResolvedValue([]),
        toArrayAsync: jest.fn().mockResolvedValue(consentResources)
    };
}

/**
 * A CallerPersonLoader that finds a Person for every caller
 */
function createCallerPersonLoader () {
    const loader = Object.create(CallerPersonLoader.prototype);
    loader.loadAsync = async () => ({});
    return loader;
}

describe('Resource Authorization §10 — Delegated actor access', () => {
    // ------------------------------------------------------------------
    // 1. Detection - AuthService.processForDelegatedActor / processUserInfo
    // ------------------------------------------------------------------
    describe('1. Detection (AuthService)', () => {
        /** @type {AuthService} */
        let authService;
        let mockConfigManager;
        let mockWellKnownConfigManager;
        let mockDelegatedAccessRulesManagerForAuth;

        beforeEach(() => {
            AuthService.jwksCache = undefined;
            AuthService.userInfoCache = undefined;

            mockConfigManager = createMockInstance(ConfigManager);
            Object.defineProperty(mockConfigManager, 'externalRequestTimeoutSec', {
                get: () => 30,
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'externalAuthJwksUrls', {
                get: () => [],
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'externalAuthWellKnownUrls', {
                get: () => [],
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'authCustomScope', {
                get: () => [],
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'authCustomGroup', {
                get: () => [],
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'authCustomUserName', {
                get: () => [],
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'authCustomSubject', {
                get: () => [],
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'authCustomClientId', {
                get: () => [],
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'authRemoveScopePrefixes', {
                get: () => [],
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'authCidCheckIssuer', {
                get: () => '',
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'authCidCheckClientIds', {
                get: () => [],
                configurable: true
            });
            Object.defineProperty(mockConfigManager, 'enableDelegatedAccessDetection', {
                get: () => true,
                configurable: true
            });

            mockWellKnownConfigManager = createMockInstance(WellKnownConfigurationManager);
            mockWellKnownConfigManager.getJwksUrlsAsync = jest.fn().mockResolvedValue([]);
            mockWellKnownConfigManager.getWellKnownConfigurationForIssuerAsync = jest
                .fn()
                .mockResolvedValue(null);

            mockDelegatedAccessRulesManagerForAuth = createMockInstance(DelegatedAccessRulesManager);
            mockDelegatedAccessRulesManagerForAuth.resolvePurposeOfEventCodesAsync = jest.fn().mockImplementation(
                ({ entitlements }) => Promise.resolve(entitlements ?? null)
            );

            authService = new AuthService({
                configManager: mockConfigManager,
                wellKnownConfigurationManager: mockWellKnownConfigManager,
                delegatedAccessRulesManager: mockDelegatedAccessRulesManagerForAuth,
                callerPersonLoader: createCallerPersonLoader()
            });
        });

        const requiredJwtFields = {
            clientFhirPersonId: 'person-1',
            clientFhirPatientId: 'patient-1',
            bwellFhirPersonId: 'bwell-person-1',
            bwellFhirPatientId: 'bwell-patient-1',
            sub: 'subject-1'
        };

        test('a valid RelatedPerson `act` claim sets userType=delegatedUser and actor on the context', async () => {
            const done = jest.fn();
            await authService.processUserInfo({
                username: 'testuser',
                subject: 'sub1',
                isUser: true,
                jwt_payload: {
                    ...requiredJwtFields,
                    act: { reference: 'RelatedPerson/rp-1', sub: 'delegate-sub' }
                },
                done,
                client_id: 'client1',
                scope: 'patient/Patient.read'
            });

            expect(done).toHaveBeenCalledWith(
                null,
                expect.any(Object),
                expect.objectContaining({
                    context: expect.objectContaining({
                        userType: AUTH_USER_TYPES.delegatedUser,
                        actor: { reference: 'RelatedPerson/rp-1', sub: 'delegate-sub', isOrganizationActor: false }
                    })
                })
            );
        });

        test('`entitlements`, when present, become `purposeOfUse` on the context', async () => {
            const done = jest.fn();
            await authService.processUserInfo({
                username: 'testuser',
                subject: 'sub1',
                isUser: true,
                jwt_payload: {
                    ...requiredJwtFields,
                    act: { reference: 'RelatedPerson/rp-1', sub: 'delegate-sub' },
                    entitlements: ['treatment']
                },
                done,
                client_id: 'client1',
                scope: 'patient/Patient.read'
            });

            expect(done).toHaveBeenCalledWith(
                null,
                expect.any(Object),
                expect.objectContaining({
                    context: expect.objectContaining({ purposeOfUse: ['treatment'] })
                })
            );
        });

        test('an Organization actor\'s `Consent/<id>` entitlement is resolved via delegatedAccessRulesManager instead of passed through verbatim', async () => {
            mockDelegatedAccessRulesManagerForAuth.resolvePurposeOfEventCodesAsync.mockResolvedValue(['TREAT']);

            const done = jest.fn();
            await authService.processUserInfo({
                username: 'testuser',
                subject: 'sub1',
                isUser: true,
                jwt_payload: {
                    ...requiredJwtFields,
                    act: { reference: 'Organization/org-1', sub: 'delegate-sub' },
                    entitlements: ['Consent/consent-uuid-1']
                },
                done,
                client_id: 'client1',
                scope: 'patient/Patient.read'
            });

            expect(mockDelegatedAccessRulesManagerForAuth.resolvePurposeOfEventCodesAsync).toHaveBeenCalledWith({
                entitlements: ['Consent/consent-uuid-1'],
                actor: expect.any(Object)
            });
            expect(done).toHaveBeenCalledWith(
                null,
                expect.any(Object),
                expect.objectContaining({
                    context: expect.objectContaining({ purposeOfUse: ['TREAT'] })
                })
            );
        });

        test('gated by configManager.enableDelegatedAccessDetection: `act` claim is ignored entirely when the flag is off', async () => {
            Object.defineProperty(mockConfigManager, 'enableDelegatedAccessDetection', {
                get: () => false,
                configurable: true
            });
            AuthService.jwksCache = undefined;
            AuthService.userInfoCache = undefined;
            authService = new AuthService({
                configManager: mockConfigManager,
                wellKnownConfigurationManager: mockWellKnownConfigManager,
                delegatedAccessRulesManager: mockDelegatedAccessRulesManagerForAuth,
                callerPersonLoader: createCallerPersonLoader()
            });

            const done = jest.fn();
            await authService.processUserInfo({
                username: 'testuser',
                subject: 'sub1',
                isUser: true,
                jwt_payload: {
                    ...requiredJwtFields,
                    act: { reference: 'RelatedPerson/rp-1', sub: 'delegate-sub' },
                    entitlements: ['treatment']
                },
                done,
                client_id: 'client1',
                scope: 'patient/Patient.read'
            });

            const context = done.mock.calls[0][2].context;
            expect(context.userType).toBeUndefined();
            expect(context.actor).toBeUndefined();
            expect(context.purposeOfUse).toBeUndefined();
        });

        test('processForDelegatedActor rejects a non-RelatedPerson act reference', () => {
            const result = authService.processForDelegatedActor({
                jwt_payload: { act: { reference: 'Patient/123', sub: 'delegate-sub' } }
            });
            expect(result.failure).toBe(true);
            expect(result.actor).toBeNull();
        });

        test('processForDelegatedActor copies only reference and sub from a valid act claim', () => {
            const result = authService.processForDelegatedActor({
                jwt_payload: {
                    act: {
                        reference: 'RelatedPerson/rp-1',
                        sub: 'delegate-sub',
                        extraField: 'ignored'
                    }
                }
            });
            expect(result.failure).toBe(false);
            expect(result.actor).toEqual({ reference: 'RelatedPerson/rp-1', sub: 'delegate-sub', isOrganizationActor: false });
        });

        test('processForDelegatedActor accepts an Organization act reference (client-initiated access)', () => {
            const result = authService.processForDelegatedActor({
                jwt_payload: {
                    act: {
                        reference: 'Organization/50d67a31-af1f-4f30-8d41-51e90a5054fa',
                        sub: 'client-abc'
                    }
                }
            });
            expect(result.failure).toBe(false);
            expect(result.actor).toEqual({
                reference: 'Organization/50d67a31-af1f-4f30-8d41-51e90a5054fa',
                sub: 'client-abc',
                isOrganizationActor: true
            });
        });

        test('an Organization `act` claim sets userType=delegatedUser and actor on the context, same as RelatedPerson', async () => {
            const done = jest.fn();
            await authService.processUserInfo({
                username: 'testuser',
                subject: 'sub1',
                isUser: true,
                jwt_payload: {
                    ...requiredJwtFields,
                    act: {
                        reference: 'Organization/50d67a31-af1f-4f30-8d41-51e90a5054fa',
                        sub: 'client-abc'
                    }
                    // No entitlements here -- resolving a Consent-reference entitlement is
                    // covered separately above; this test is only about actor-type detection,
                    // and must stay synchronous (no entitlements means no async branch at all).
                },
                done,
                client_id: 'client1',
                scope: 'patient/Patient.read'
            });

            expect(done).toHaveBeenCalledWith(
                null,
                expect.any(Object),
                expect.objectContaining({
                    context: expect.objectContaining({
                        userType: AUTH_USER_TYPES.delegatedUser,
                        actor: expect.objectContaining({
                            reference: 'Organization/50d67a31-af1f-4f30-8d41-51e90a5054fa',
                            sub: 'client-abc'
                        })
                    })
                })
            );
        });
    });

    // ------------------------------------------------------------------
    // 2. Operation restriction - DelegatedAccessManager.verifyAccess
    // ------------------------------------------------------------------
    describe('2. Operation restriction (DelegatedAccessManager)', () => {
        /** @type {DelegatedAccessManager} */
        let delegatedAccessManager;

        beforeEach(() => {
            delegatedAccessManager = new DelegatedAccessManager({
                configManager: new ConfigManager()
            });
        });

        test.each(DELEGATED_ACCESS.ALLOWED_OPERATIONS)(
            'allows read operation "%s" for a delegated user',
            (operation) => {
                expect(() =>
                    delegatedAccessManager.verifyAccess({
                        requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                        resourceType: 'Patient',
                        operation
                    })
                ).not.toThrow();
            }
        );

        test.each(['create', 'update', 'delete', 'patch', 'merge', 'mutation'])(
            'throws a 403 Forbidden for write operation "%s"',
            (operation) => {
                // Note: ForbiddenError's own base-class constructor (ServerError) calls
                // Object.setPrototypeOf(this, ServerError.prototype), which resets the prototype
                // chain so `instanceof ForbiddenError` does NOT hold for its own instances - hence
                // asserting on statusCode/message here rather than `toThrow(ForbiddenError)`.
                expect(() =>
                    delegatedAccessManager.verifyAccess({
                        requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                        resourceType: 'Patient',
                        operation
                    })
                ).toThrow(new RegExp(`does not have access to ${operation.toUpperCase()} method`));

                try {
                    delegatedAccessManager.verifyAccess({
                        requestInfo: { userType: AUTH_USER_TYPES.delegatedUser },
                        resourceType: 'Patient',
                        operation
                    });
                    throw new Error('expected verifyAccess to throw');
                } catch (e) {
                    expect(e.statusCode).toBe(403);
                }
            }
        );

        test('a non-delegated user is unaffected (can perform any operation as far as this manager is concerned)', () => {
            expect(() =>
                delegatedAccessManager.verifyAccess({
                    requestInfo: { userType: 'user' },
                    resourceType: 'Patient',
                    operation: 'create'
                })
            ).not.toThrow();
        });
    });

    // ------------------------------------------------------------------
    // 3. Pre-query consent gate - DelegatedAccessScopeManager.decideAccessAsync
    // ------------------------------------------------------------------
    describe('3. Pre-query consent gate (DelegatedAccessScopeManager)', () => {
        /** @type {DelegatedAccessScopeManager} */
        let delegatedAccessScopeManager;
        /** @type {{ hasValidConsentAsync: jest.Mock }} */
        let mockDelegatedAccessRulesManager;
        const NO_CONSENT = { allowed: false, reason: 'no_consent' };

        beforeEach(() => {
            // The collaborator (DelegatedAccessRulesManager) is mocked here per the assignment -
            // DelegatedAccessScopeManager is the class under test, not its collaborator.
            mockDelegatedAccessRulesManager = createMockInstance(DelegatedAccessRulesManager);
            mockDelegatedAccessRulesManager.hasValidConsentAsync = jest.fn();
            mockDelegatedAccessRulesManager.getFilteringRulesAsync = jest.fn();

            const mockConfigManager = createMockInstance(ConfigManager);
            Object.defineProperty(mockConfigManager, 'enableDelegatedReadConsentResourcePermissions', {
                get: () => false,
                configurable: true
            });

            delegatedAccessScopeManager = new DelegatedAccessScopeManager({
                delegatedAccessRulesManager: mockDelegatedAccessRulesManager,
                configManager: mockConfigManager
            });
        });

        test('null actor is refused WITHOUT calling into the rules manager (fails closed, not open)', async () => {
            const result = await delegatedAccessScopeManager.decideAccessAsync({
                actor: null,
                personIdFromJwtToken: 'person-1',
                resourceType: 'Observation',
                accessRequested: 'read'
            });
            expect(result).toEqual(NO_CONSENT);
            expect(mockDelegatedAccessRulesManager.hasValidConsentAsync).not.toHaveBeenCalled();
        });

        test('undefined actor is refused without throwing', async () => {
            const result = await delegatedAccessScopeManager.decideAccessAsync({
                actor: undefined,
                personIdFromJwtToken: 'person-1',
                resourceType: 'Observation',
                accessRequested: 'read'
            });
            expect(result).toEqual(NO_CONSENT);
        });

        test('null personIdFromJwtToken is refused WITHOUT calling into the rules manager', async () => {
            const result = await delegatedAccessScopeManager.decideAccessAsync({
                actor: { reference: 'RelatedPerson/rp-1' },
                personIdFromJwtToken: null,
                resourceType: 'Observation',
                accessRequested: 'read'
            });
            expect(result).toEqual(NO_CONSENT);
            expect(mockDelegatedAccessRulesManager.hasValidConsentAsync).not.toHaveBeenCalled();
        });

        test('empty-string personIdFromJwtToken is refused (falsy check)', async () => {
            const result = await delegatedAccessScopeManager.decideAccessAsync({
                actor: { reference: 'RelatedPerson/rp-1' },
                personIdFromJwtToken: '',
                resourceType: 'Observation',
                accessRequested: 'read'
            });
            expect(result).toEqual(NO_CONSENT);
        });

        test('valid actor + personId with consent found delegates to hasValidConsentAsync and allows a read while the read flag is off', async () => {
            mockDelegatedAccessRulesManager.hasValidConsentAsync.mockResolvedValue(true);
            mockDelegatedAccessRulesManager.getFilteringRulesAsync.mockResolvedValue({
                filteringRules: { consentId: 'consent-1' }
            });
            const actor = { reference: 'RelatedPerson/rp-1' };

            const result = await delegatedAccessScopeManager.decideAccessAsync({
                actor,
                personIdFromJwtToken: 'person-1',
                resourceType: 'Observation',
                accessRequested: 'read'
            });

            expect(result).toEqual({ allowed: true, reason: null });
            expect(mockDelegatedAccessRulesManager.hasValidConsentAsync).toHaveBeenCalledWith({
                actor,
                personIdFromJwtToken: 'person-1',
                base_version: undefined
            });
        });

        test('valid actor + personId with NO consent found is refused with no_consent', async () => {
            mockDelegatedAccessRulesManager.hasValidConsentAsync.mockResolvedValue(false);

            const result = await delegatedAccessScopeManager.decideAccessAsync({
                actor: { reference: 'RelatedPerson/rp-1' },
                personIdFromJwtToken: 'person-1',
                resourceType: 'Observation',
                accessRequested: 'read'
            });

            expect(result).toEqual(NO_CONSENT);
        });
    });

    // ------------------------------------------------------------------
    // 5. Sensitive-data exclusion - DataSharingManager.updateQueryForDelegatedAccessSensitiveData
    //    composed with the REAL DelegatedAccessRulesManager.
    // ------------------------------------------------------------------
    describe('5. Sensitive-data exclusion (DataSharingManager + real DelegatedAccessRulesManager)', () => {
        /** @type {DataSharingManager} */
        let dataSharingManager;
        /** @type {DelegatedAccessRulesManager} */
        let delegatedAccessRulesManager;
        let mockDatabaseQueryFactory;
        let mockConfigManagerForRules;

        const consentUuid = '6db13a4f-fee5-485a-b245-18881c0232ac';
        // A stored Consent that passes every check for RelatedPerson/rp-1 acting for person-1.
        const grantingConsent = (provisionOverrides = {}) => ({
            _uuid: consentUuid,
            meta: { versionId: '1' },
            status: 'active',
            category: [{ coding: [{ system: 'http://www.icanbwell.com/consent-category', code: 'dataSharingAccess' }] }],
            patient: { reference: 'Patient/person.person-1', _sourceId: 'Patient/person.person-1' },
            provision: {
                type: 'permit',
                period: { start: '2024-01-01' },
                actor: [{ reference: { reference: 'RelatedPerson/rp-1', _sourceId: 'RelatedPerson/rp-1' } }],
                ...provisionOverrides
            }
        });
        // A RelatedPerson actor whose token names that Consent in its entitlements.
        const relatedPersonActor = () => ({ reference: 'RelatedPerson/rp-1', entitlements: [`Consent/${consentUuid}`] });

        beforeEach(() => {
            mockConfigManagerForRules = createMockInstance(ConfigManager);
            Object.defineProperty(mockConfigManagerForRules, 'mongoTimeout', {
                get: () => 30000,
                configurable: true
            });
            Object.defineProperty(mockConfigManagerForRules, 'dataSharingAccessCodes', {
                get: () => ['dataSharingAccess'],
                configurable: true
            });

            mockDatabaseQueryFactory = createMockInstance(DatabaseQueryFactory);
            mockDatabaseQueryFactory.createQuery = jest.fn();

            const realCustomTracer = createMockInstance(CustomTracer);
            realCustomTracer.trace = jest.fn(({ func }) => func());

            delegatedAccessRulesManager = new DelegatedAccessRulesManager({
                configManager: mockConfigManagerForRules,
                databaseQueryFactory: mockDatabaseQueryFactory,
                customTracer: realCustomTracer
            });

            // Only `delegatedAccessRulesManager` is exercised by updateQueryForDelegatedAccessSensitiveData;
            // the other DataSharingManager dependencies are unused by that method but are still
            // required to be real-typed instances by the constructor's assertTypeEquals checks.
            dataSharingManager = new DataSharingManager({
                databaseQueryFactory: mockDatabaseQueryFactory,
                configManager: mockConfigManagerForRules,
                patientFilterManager: createMockInstance(PatientFilterManager),
                searchQueryBuilder: createMockInstance(SearchQueryBuilder),
                bwellPersonFinder: createMockInstance(BwellPersonFinder),
                proaConsentManager: createMockInstance(ProaConsentManager),
                cmsConsentManager: createMockInstance(CmsConsentManager),
                requestSpecificCache: new RequestSpecificCache(),
                delegatedAccessRulesManager
            });
        });

        test('no active Consent found -> returns the impossible query { _uuid: "__invalid__" }', async () => {
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockResolvedValue(createCursor([]))
            });

            const result = await dataSharingManager.updateQueryForDelegatedAccessSensitiveData({
                base_version: '4_0_0',
                query: { resourceType: 'Observation' },
                actor: relatedPersonActor(),
                personIdFromJwtToken: 'person-1'
            });

            expect(result).toEqual({ _uuid: '__invalid__' });
        });

        test('an Organization actor skips the per-person Consent lookup entirely and only excludes unclassified', async () => {
            const result = await dataSharingManager.updateQueryForDelegatedAccessSensitiveData({
                base_version: '4_0_0',
                query: { resourceType: 'Observation' },
                actor: { reference: 'Organization/50d67a31-af1f-4f30-8d41-51e90a5054fa', isOrganizationActor: true },
                personIdFromJwtToken: 'person-1'
            });

            // No per-person Consent for this actor type by design -- the upstream minting
            // service already verified Person ownership + an org-level Consent. Must not hit the DB at all,
            // and must not fall into the "no consent -> impossible query" safety net either.
            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
            expect(result).not.toEqual({ _uuid: '__invalid__' });

            const excludedCode = result.$and[1]['meta.security'].$not.$elemMatch.code;
            expect(excludedCode).toBe('unclassified');
        });

        test('the named Consent id matching MORE THAN ONE Consent -> impossible query (ambiguous, fails closed)', async () => {
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockResolvedValue(
                    createCursor([grantingConsent(), { ...grantingConsent(), _uuid: 'consent-2' }])
                )
            });

            const result = await dataSharingManager.updateQueryForDelegatedAccessSensitiveData({
                base_version: '4_0_0',
                query: { resourceType: 'Observation' },
                actor: relatedPersonActor(),
                personIdFromJwtToken: 'person-1'
            });

            expect(result).toEqual({ _uuid: '__invalid__' });
        });

        test('a single Consent with deny provisions excludes those sensitivity-category codes PLUS unclassified', async () => {
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockResolvedValue(
                    createCursor([
                        grantingConsent({
                            provision: [
                                {
                                    type: 'deny',
                                    securityLabel: [
                                        {
                                            system: SENSITIVE_CATEGORY.SYSTEM,
                                            code: 'mental-health'
                                        },
                                        {
                                            system: SENSITIVE_CATEGORY.SYSTEM,
                                            code: 'substance-abuse'
                                        }
                                    ]
                                }
                            ]
                        })
                    ])
                )
            });

            const result = await dataSharingManager.updateQueryForDelegatedAccessSensitiveData({
                base_version: '4_0_0',
                query: { resourceType: 'Observation' },
                actor: relatedPersonActor(),
                personIdFromJwtToken: 'person-1'
            });

            const excludedCodes = result.$and[1]['meta.security'].$not.$elemMatch.code.$in;
            expect(excludedCodes).toEqual(
                expect.arrayContaining(['mental-health', 'substance-abuse', 'unclassified'])
            );
            expect(result.$and[1]['meta.security'].$not.$elemMatch.system).toBe(
                SENSITIVE_CATEGORY.SYSTEM
            );
        });

        test('`unclassified` is ALWAYS in the exclusion set, even when the Consent denies nothing', async () => {
            mockDatabaseQueryFactory.createQuery.mockReturnValue({
                findAsync: jest.fn().mockResolvedValue(
                    createCursor([
                        grantingConsent()
                        // no nested `provision.provision` deny entries at all
                    ])
                )
            });

            const result = await dataSharingManager.updateQueryForDelegatedAccessSensitiveData({
                base_version: '4_0_0',
                query: { resourceType: 'Observation' },
                actor: relatedPersonActor(),
                personIdFromJwtToken: 'person-1'
            });

            // MongoQuerySimplifier collapses a single-element `{ $in: ['unclassified'] }` down to
            // the bare value `'unclassified'` (semantically equivalent for Mongo), so with no
            // Consent-denied categories the exclusion code is the plain string, not a $in array.
            const excludedCode = result.$and[1]['meta.security'].$not.$elemMatch.code;
            expect(excludedCode).toBe('unclassified');
        });

        test('getFilteringRulesAsync is cached on the request-scoped actor object: a second call with the SAME actor does not re-fetch', async () => {
            const cursor = createCursor([
                grantingConsent()
            ]);
            const findAsync = jest.fn().mockResolvedValue(cursor);
            mockDatabaseQueryFactory.createQuery.mockReturnValue({ findAsync });

            const actor = relatedPersonActor();

            await dataSharingManager.updateQueryForDelegatedAccessSensitiveData({
                base_version: '4_0_0',
                query: { resourceType: 'Observation' },
                actor,
                personIdFromJwtToken: 'person-1'
            });
            expect(findAsync).toHaveBeenCalledTimes(1);
            expect(actor._filteringRules).toBeDefined();

            // Second call, same actor instance -> DelegatedAccessRulesManager.getFilteringRulesAsync
            // must read actor._filteringRules instead of hitting the database again.
            await dataSharingManager.updateQueryForDelegatedAccessSensitiveData({
                base_version: '4_0_0',
                query: { resourceType: 'Observation' },
                actor,
                personIdFromJwtToken: 'person-1'
            });
            expect(findAsync).toHaveBeenCalledTimes(1);
            expect(mockDatabaseQueryFactory.createQuery).toHaveBeenCalledTimes(1);
        });

        test('a fresh actor object (new request) DOES re-fetch, even with the same personIdFromJwtToken', async () => {
            const findAsync = jest
                .fn()
                .mockResolvedValueOnce(
                    createCursor([
                        grantingConsent()
                    ])
                )
                .mockResolvedValueOnce(
                    createCursor([
                        grantingConsent()
                    ])
                );
            mockDatabaseQueryFactory.createQuery.mockReturnValue({ findAsync });

            await dataSharingManager.updateQueryForDelegatedAccessSensitiveData({
                base_version: '4_0_0',
                query: { resourceType: 'Observation' },
                actor: relatedPersonActor(),
                personIdFromJwtToken: 'person-1'
            });
            await dataSharingManager.updateQueryForDelegatedAccessSensitiveData({
                base_version: '4_0_0',
                query: { resourceType: 'Observation' },
                actor: relatedPersonActor(), // new object, request-scoped cache does not persist
                personIdFromJwtToken: 'person-1'
            });

            expect(findAsync).toHaveBeenCalledTimes(2);
        });
    });

    // ------------------------------------------------------------------
    // 6. Content-level filtering (enrichment-time) - CompositionSectionFilterEnrichmentProvider,
    //    composed with the REAL filterCompositionSensitiveSections util.
    // ------------------------------------------------------------------
    describe('6. Content-level filtering (CompositionSectionFilterEnrichmentProvider + real filter util)', () => {
        /** @type {CompositionSectionFilterEnrichmentProvider} */
        let provider;
        let mockConfigManager;

        beforeEach(() => {
            mockConfigManager = createMockInstance(ConfigManager);
            Object.defineProperty(mockConfigManager, 'enableDelegatedAccessDetection', {
                get: () => true,
                configurable: true
            });
            provider = new CompositionSectionFilterEnrichmentProvider({
                configManager: mockConfigManager
            });
        });

        function buildComposition({ id, section }) {
            return { resourceType: 'Composition', _uuid: id, section };
        }

        test('strips a section tagged with a Consent-denied sensitivity-category code', async () => {
            const composition = buildComposition({
                id: 'comp-1',
                section: [
                    {
                        id: 'denied-section',
                        code: {
                            coding: [{ system: SENSITIVE_CATEGORY.SYSTEM, code: 'mental-health' }]
                        }
                    },
                    {
                        id: 'kept-section',
                        code: { coding: [{ system: SENSITIVE_CATEGORY.SYSTEM, code: 'general' }] }
                    }
                ]
            });
            const enrichmentContext = {
                userType: AUTH_USER_TYPES.delegatedUser,
                actor: { _filteringRules: { deniedSensitiveCategories: ['mental-health'] } }
            };

            const [result] = await provider.enrichAsync({
                resources: [composition],
                parsedArgs: {},
                enrichmentContext
            });

            expect(result.section).toHaveLength(1);
            expect(result.section[0].id).toBe('kept-section');
        });

        test('fix: a section tagged ONLY `unclassified`, with no matching Consent-denied category, IS stripped', async () => {
            // Mirroring step 5's query-level exclusion (which always ANDs in the hardcoded
            // `unclassified` code regardless of what the Consent denies), this enrichment-time
            // filter now also strips sections tagged with the hardcoded `unclassified` code, even
            // though the grantor's Consent only explicitly denies an unrelated category.
            const composition = buildComposition({
                id: 'comp-2',
                section: [
                    {
                        id: 'unclassified-section',
                        code: {
                            coding: [
                                {
                                    system: SENSITIVE_CATEGORY.SYSTEM,
                                    code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
                                }
                            ]
                        }
                    },
                    {
                        id: 'kept-section',
                        code: { coding: [{ system: SENSITIVE_CATEGORY.SYSTEM, code: 'general' }] }
                    }
                ]
            });
            const enrichmentContext = {
                userType: AUTH_USER_TYPES.delegatedUser,
                // Consent denies some unrelated category - NOT unclassified.
                actor: { _filteringRules: { deniedSensitiveCategories: ['mental-health'] } }
            };

            const [result] = await provider.enrichAsync({
                resources: [composition],
                parsedArgs: {},
                enrichmentContext
            });

            expect(result.section).toHaveLength(1);
            expect(result.section[0].id).toBe('kept-section');
        });

        test('fix: unclassified-only section is stripped even when the Consent denies NOTHING at all', async () => {
            const composition = buildComposition({
                id: 'comp-3',
                section: [
                    {
                        id: 'unclassified-section',
                        code: {
                            coding: [
                                {
                                    system: SENSITIVE_CATEGORY.SYSTEM,
                                    code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
                                }
                            ]
                        }
                    }
                ]
            });
            const enrichmentContext = {
                userType: AUTH_USER_TYPES.delegatedUser,
                actor: { _filteringRules: { deniedSensitiveCategories: [] } }
            };

            const [result] = await provider.enrichAsync({
                resources: [composition],
                parsedArgs: {},
                enrichmentContext
            });

            expect(result.section).toBeUndefined();
        });

        test('recurses into `contained` resources, stripping denied sections there too', async () => {
            const containedComposition = buildComposition({
                id: 'contained-comp',
                section: [
                    {
                        id: 'contained-denied',
                        code: {
                            coding: [{ system: SENSITIVE_CATEGORY.SYSTEM, code: 'mental-health' }]
                        }
                    }
                ]
            });
            const parentComposition = {
                ...buildComposition({
                    id: 'parent-comp',
                    section: [
                        {
                            id: 'parent-kept',
                            code: {
                                coding: [{ system: SENSITIVE_CATEGORY.SYSTEM, code: 'general' }]
                            }
                        }
                    ]
                }),
                contained: [containedComposition]
            };
            const enrichmentContext = {
                userType: AUTH_USER_TYPES.delegatedUser,
                actor: { _filteringRules: { deniedSensitiveCategories: ['mental-health'] } }
            };

            const [result] = await provider.enrichAsync({
                resources: [parentComposition],
                parsedArgs: {},
                enrichmentContext
            });

            expect(result.section).toHaveLength(1);
            expect(result.contained[0].section).toBeUndefined();
        });

        test('does nothing when enableDelegatedAccessDetection is false, even for a delegatedUser with denied categories', async () => {
            Object.defineProperty(mockConfigManager, 'enableDelegatedAccessDetection', {
                get: () => false,
                configurable: true
            });
            const composition = buildComposition({
                id: 'comp-4',
                section: [
                    {
                        id: 's1',
                        code: {
                            coding: [{ system: SENSITIVE_CATEGORY.SYSTEM, code: 'mental-health' }]
                        }
                    }
                ]
            });
            const enrichmentContext = {
                userType: AUTH_USER_TYPES.delegatedUser,
                actor: { _filteringRules: { deniedSensitiveCategories: ['mental-health'] } }
            };

            const [result] = await provider.enrichAsync({
                resources: [composition],
                parsedArgs: {},
                enrichmentContext
            });

            expect(result.section).toHaveLength(1);
        });

        test('does nothing for a non-delegated userType', async () => {
            const composition = buildComposition({
                id: 'comp-5',
                section: [
                    {
                        id: 's1',
                        code: {
                            coding: [{ system: SENSITIVE_CATEGORY.SYSTEM, code: 'mental-health' }]
                        }
                    }
                ]
            });
            const enrichmentContext = {
                userType: 'user',
                actor: { _filteringRules: { deniedSensitiveCategories: ['mental-health'] } }
            };

            const [result] = await provider.enrichAsync({
                resources: [composition],
                parsedArgs: {},
                enrichmentContext
            });

            expect(result.section).toHaveLength(1);
        });
    });
});
