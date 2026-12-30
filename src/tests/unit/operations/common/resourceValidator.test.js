'use strict';

/**
 * Unit tests for ResourceValidator
 *
 * Top 3 largest methods:
 * 1. upsertProfileInRemoteServer (lines 461-588)
 * 2. validateResourceAsync (lines 185-255)
 * 3. validateResourceFromServerAsync (lines 377-451)
 */

const { describe, beforeEach, afterEach, it, expect, jest } = require('@jest/globals');

// With injectGlobals off, jest.mock is not hoisted: this mock has to run before the requires
// below, or the modules under test keep the real logInfo.
const mockLogInfo = jest.fn();
jest.mock('../../../../operations/common/logging', () => ({
    ...jest.requireActual('../../../../operations/common/logging'),
    logInfo: (...args) => mockLogInfo(...args)
}));

const { ResourceValidator } = require('../../../../operations/common/resourceValidator');
const { PatientWriteRestrictions } = require('../../../../operations/security/patientWriteRestrictions');
const { ConfigManager } = require('../../../../utils/configManager');
const { RemoteFhirValidator } = require('../../../../utils/remoteFhirValidator');
const { DatabaseQueryFactory } = require('../../../../dataLayer/databaseQueryFactory');
const { DatabaseUpdateFactory } = require('../../../../dataLayer/databaseUpdateFactory');
const { ScopesManager } = require('../../../../operations/security/scopesManager');
const { PatientFilterManager } = require('../../../../fhir/patientFilterManager');
const { FhirRequestInfo } = require('../../../../utils/fhirRequestInfo');
const BaseSerializer = require('../../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');

jest.mock('../../../../operations/common/logging', () => ({
    logError: jest.fn(),
    logInfo: jest.fn(),
    logDebug: jest.fn()
}));

// Note: validator.util mock does not work reliably with injectGlobals:false,
// so validateResourceAsync tests supply valid FHIR resources instead.

jest.mock('../../../../utils/metrics', () => ({
    recordValidationFailure: jest.fn(),
    VALIDATION_STAGE: { SCHEMA: 'schema', REFERENCE: 'reference', META: 'meta' },
    PATH: { SAVE: 'save', VALIDATE: 'validate' }
}));

jest.mock('../../../../operations/common/systemEventLogging', () => ({
    logTraceSystemEventAsync: jest.fn(),
    logSystemEventAsync: jest.fn()
}));

/**
 * PatientWriteRestrictions that allow every write
 */
function createPatientWriteRestrictions () {
    const restrictions = Object.create(PatientWriteRestrictions.prototype);
    restrictions.validateAsync = async () => null;
    return restrictions;
}

describe('ResourceValidator', () => {
    let resourceValidator;
    let mockConfigManager;
    let mockRemoteFhirValidator;
    let mockDatabaseQueryFactory;
    let mockDatabaseUpdateFactory;
    let mockScopesManager;
    let mockPatientFilterManager;

    beforeEach(() => {
        mockConfigManager = Object.create(ConfigManager.prototype);
        Object.defineProperty(mockConfigManager, 'requireMetaSourceTags', { value: true, writable: true, configurable: true });
        Object.defineProperty(mockConfigManager, 'fhirValidationUrl', { value: null, writable: true, configurable: true });
        Object.defineProperty(mockConfigManager, 'batchSizeForRemoteFhir', { value: 5, writable: true, configurable: true });
        Object.defineProperty(mockConfigManager, 'auditEventMaxSizeBytes', { value: 1048576, writable: true, configurable: true });
        mockRemoteFhirValidator = Object.create(RemoteFhirValidator.prototype);
        mockDatabaseQueryFactory = Object.create(DatabaseQueryFactory.prototype);
        mockDatabaseUpdateFactory = Object.create(DatabaseUpdateFactory.prototype);
        mockScopesManager = Object.create(ScopesManager.prototype);
        mockPatientFilterManager = Object.create(PatientFilterManager.prototype);

        resourceValidator = new ResourceValidator({
            configManager: mockConfigManager,
            remoteFhirValidator: mockRemoteFhirValidator,
            databaseQueryFactory: mockDatabaseQueryFactory,
            databaseUpdateFactory: mockDatabaseUpdateFactory,
            scopesManager: mockScopesManager,
            patientFilterManager: mockPatientFilterManager,
            patientWriteRestrictions: createPatientWriteRestrictions()
        });
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    describe('validateResourceMetaSync', () => {
        it('returns error when meta is missing and requireMetaSourceTags is true', () => {
            const resource = { resourceType: 'Observation', id: 'obs-1' };

            const result = resourceValidator.validateResourceMetaSync(resource);

            expect(result).not.toBeNull();
            expect(result.issue[0].details.text).toContain('Missing either metadata or metadata source');
        });

        it('returns error when meta.source is missing', () => {
            const resource = { resourceType: 'Observation', id: 'obs-1', meta: {} };

            const result = resourceValidator.validateResourceMetaSync(resource);

            expect(result).not.toBeNull();
            expect(result.issue[0].details.text).toContain('Missing either metadata or metadata source');
        });

        it('returns null when requireMetaSourceTags is false', () => {
            mockConfigManager.requireMetaSourceTags = false;
            mockScopesManager.doesResourceHaveOwnerTags = jest.fn().mockReturnValue(true);
            mockScopesManager.doesResourceHaveMultipleOwnerTags = jest.fn().mockReturnValue(false);
            mockScopesManager.doesResourceHaveInvalidMetaSecurity = jest.fn().mockReturnValue(false);

            const resource = { resourceType: 'Observation', id: 'obs-1' };
            const result = resourceValidator.validateResourceMetaSync(resource);
            expect(result).toBeNull();
        });

        it('returns error when owner tags are missing', () => {
            const resource = {
                resourceType: 'Observation', id: 'obs-1',
                meta: { source: 'http://source.com', security: [] }
            };
            mockScopesManager.doesResourceHaveOwnerTags = jest.fn().mockReturnValue(false);

            const result = resourceValidator.validateResourceMetaSync(resource);

            expect(result).not.toBeNull();
            expect(result.issue[0].details.text).toContain('missing a security access tag');
        });

        it('returns error when multiple owner tags exist', () => {
            const resource = {
                resourceType: 'Observation', id: 'obs-1',
                meta: { source: 'http://source.com', security: [] }
            };
            mockScopesManager.doesResourceHaveOwnerTags = jest.fn().mockReturnValue(true);
            mockScopesManager.doesResourceHaveMultipleOwnerTags = jest.fn().mockReturnValue(true);

            const result = resourceValidator.validateResourceMetaSync(resource);

            expect(result).not.toBeNull();
            expect(result.issue[0].details.text).toContain('multiple security access tag');
        });

        it('returns error when invalid meta.security (null system or code)', () => {
            const resource = {
                resourceType: 'Observation', id: 'obs-1',
                meta: { source: 'http://source.com', security: [{ system: null, code: 'test' }] }
            };
            mockScopesManager.doesResourceHaveOwnerTags = jest.fn().mockReturnValue(true);
            mockScopesManager.doesResourceHaveMultipleOwnerTags = jest.fn().mockReturnValue(false);
            mockScopesManager.doesResourceHaveInvalidMetaSecurity = jest.fn().mockReturnValue(true);

            const result = resourceValidator.validateResourceMetaSync(resource);

            expect(result).not.toBeNull();
            expect(result.issue[0].details.text).toContain("null/empty value for 'system' or 'code'");
        });

        it('returns null when all validations pass', () => {
            const resource = {
                resourceType: 'Observation', id: 'obs-1',
                meta: { source: 'http://source.com', security: [{ system: 'https://www.icanbwell.com/owner', code: 'bwell' }] }
            };
            mockScopesManager.doesResourceHaveOwnerTags = jest.fn().mockReturnValue(true);
            mockScopesManager.doesResourceHaveMultipleOwnerTags = jest.fn().mockReturnValue(false);
            mockScopesManager.doesResourceHaveInvalidMetaSecurity = jest.fn().mockReturnValue(false);

            const result = resourceValidator.validateResourceMetaSync(resource);
            expect(result).toBeNull();
        });
    });

    describe('validatePatientReference', () => {
        it('returns null for Patient resource type', async () => {
            const currentResource = { resourceType: 'Patient', id: 'p1' };
            const result = await resourceValidator.validatePatientReference({
                currentResource, resourceToValidateJson: { resourceType: 'Patient', id: 'p2' }, isUser: true
            });
            expect(result).toBeNull();
        });

        it('returns null when no patient field exists for resource type', async () => {
            mockPatientFilterManager.getPatientPropertyForResource = jest.fn().mockReturnValue(null);
            mockPatientFilterManager.getPatientPropertyForPersonScopedResource = jest.fn().mockReturnValue(null);

            const currentResource = { resourceType: 'Organization', id: 'org-1' };
            const result = await resourceValidator.validatePatientReference({
                currentResource, resourceToValidateJson: { resourceType: 'Organization', id: 'org-1' }, isUser: true
            });
            expect(result).toBeNull();
        });

        it('returns OperationOutcome when patient reference changes', async () => {
            mockPatientFilterManager.getPatientPropertyForResource = jest.fn().mockReturnValue('subject.reference');
            const currentResource = { resourceType: 'Observation', id: 'obs-1', subject: { reference: 'Patient/p1' } };
            const resourceToValidateJson = { resourceType: 'Observation', id: 'obs-1', subject: { reference: 'Patient/p2' } };

            const result = await resourceValidator.validatePatientReference({
                currentResource, resourceToValidateJson, isUser: true
            });

            expect(result).not.toBeNull();
            const issue = Array.isArray(result.issue) ? result.issue[0] : result.issue;
            expect(issue.details.text).toContain('did not match');
        });

        it('returns null when patient reference matches', async () => {
            mockPatientFilterManager.getPatientPropertyForResource = jest.fn().mockReturnValue('subject.reference');
            const currentResource = { resourceType: 'Observation', id: 'obs-1', subject: { reference: 'Patient/p1' } };
            const resourceToValidateJson = { resourceType: 'Observation', id: 'obs-1', subject: { reference: 'Patient/p1' } };

            const result = await resourceValidator.validatePatientReference({
                currentResource, resourceToValidateJson, isUser: true
            });

            expect(result).toBeNull();
        });

        // This asserts today's permissive behavior for the `!isUser` early return
        // (resourceValidator.js ~line 123), which is also what allows the still-open,
        // quarantined Person.link cross-tenant forgery gap documented in
        // src/tests/unit/operations/merge/merge.crossTenant.test.js ("MUST validate that
        // link target Person belongs to same tenant before creating link") --
        // see review.md section B (Person/Patient link traversal & expansion). If that gap
        // is fixed by adding a target-tenant check for Person.link specifically (tracked in
        // PR #2436), this test (which only exercises a generic `Appointment` reference
        // array, not `Person.link`) should still pass unchanged -- but do not "fix" the
        // vulnerability by loosening this assertion instead of tightening the validator for
        // Person resources.
        it('allows array reference update for non-user scope on a non-Person resource', async () => {
            mockPatientFilterManager.getPatientPropertyForResource = jest.fn().mockReturnValue('participant.actor.reference');
            const currentResource = { resourceType: 'Appointment', id: 'app-1', participant: [{ actor: { reference: 'Patient/p1' } }] };
            const resourceToValidateJson = { resourceType: 'Appointment', id: 'app-1', participant: [{ actor: { reference: 'Patient/p1' } }, { actor: { reference: 'Patient/p2' } }] };

            const result = await resourceValidator.validatePatientReference({
                currentResource, resourceToValidateJson, isUser: false
            });

            // The cross-tenant check is scoped to Person.link -- this is a tripwire: if the
            // gap for other array reference fields (see review.md section B) is ever fixed by
            // tightening this validator generically instead of Person-specifically, this test
            // should keep passing unchanged, since it doesn't touch Person at all.
            expect(result).toBeNull();
        });
    });

    describe('validatePatientReference — Person.link cross-tenant check', () => {
        /**
         * @type {ScopesManager}
         */
        let realScopesManager;
        /**
         * @type {ResourceValidator}
         */
        let personResourceValidator;
        let mockFindAsync;

        /**
         * @param {Object[]} resources
         */
        function resolveTargetsAs (resources) {
            mockFindAsync.mockResolvedValue({
                toArrayAsync: jest.fn().mockResolvedValue(resources)
            });
        }

        beforeEach(() => {
            realScopesManager = new ScopesManager({
                configManager: mockConfigManager,
                patientFilterManager: new PatientFilterManager()
            });
            mockFindAsync = jest.fn();
            resolveTargetsAs([]);
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({
                findAsync: mockFindAsync
            });
            mockPatientFilterManager.getPatientPropertyForResource = jest.fn().mockReturnValue(null);
            mockPatientFilterManager.getPatientPropertyForPersonScopedResource = jest.fn().mockReturnValue('link.target.reference');

            personResourceValidator = new ResourceValidator({
                configManager: mockConfigManager,
                remoteFhirValidator: mockRemoteFhirValidator,
                databaseQueryFactory: mockDatabaseQueryFactory,
                databaseUpdateFactory: mockDatabaseUpdateFactory,
                scopesManager: realScopesManager,
                patientFilterManager: mockPatientFilterManager,
                patientWriteRestrictions: createPatientWriteRestrictions()
            });
        });

        function personWithLinks (uuids) {
            return {
                resourceType: 'Person',
                id: 'person-1',
                link: uuids.map(uuid => ({ target: { reference: `Person/${uuid}` } }))
            };
        }

        it('rejects a non-user caller linking to a Person owned by another tenant', async () => {
            resolveTargetsAs([{
                resourceType: 'Person',
                id: 'other-tenant-person',
                meta: {
                    security: [
                        { system: 'https://www.icanbwell.com/owner', code: 'tenant_b' },
                        { system: 'https://www.icanbwell.com/access', code: 'tenant_b' }
                    ]
                }
            }]);

            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson: personWithLinks(['uuid-a', 'uuid-tenant-b-person']),
                isUser: false,
                user: 'service@tenant_a',
                scope: 'access/tenant_a.*',
                base_version: '4_0_0'
            });

            expect(result).not.toBeNull();
            const issue = Array.isArray(result.issue) ? result.issue[0] : result.issue;
            expect(issue.details.text).toContain('does not have access');
        });

        it('allows a non-user caller linking to a Person owned by their own tenant', async () => {
            resolveTargetsAs([{
                resourceType: 'Person',
                id: 'same-tenant-person',
                meta: {
                    security: [
                        { system: 'https://www.icanbwell.com/owner', code: 'tenant_a' },
                        { system: 'https://www.icanbwell.com/access', code: 'tenant_a' }
                    ]
                }
            }]);

            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson: personWithLinks(['uuid-a', 'uuid-same-tenant-person']),
                isUser: false,
                user: 'service@tenant_a',
                scope: 'access/tenant_a.*',
                base_version: '4_0_0'
            });

            expect(result).toBeNull();
        });

        it('allows a full-access (*) caller to link across tenants', async () => {
            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson: personWithLinks(['uuid-a', 'uuid-any-tenant-person']),
                isUser: false,
                user: 'admin',
                scope: 'access/*.*',
                base_version: '4_0_0'
            });

            expect(result).toBeNull();
            expect(mockFindAsync).not.toHaveBeenCalled();
        });

        it('does not re-check links that were already present (only additions are validated)', async () => {
            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a', 'uuid-b']),
                resourceToValidateJson: personWithLinks(['uuid-a', 'uuid-b']),
                isUser: false,
                user: 'service@tenant_a',
                scope: 'access/tenant_a.*',
                base_version: '4_0_0'
            });

            expect(result).toBeNull();
            expect(mockFindAsync).not.toHaveBeenCalled();
        });

        it('rejects linking to a target that cannot be found (redesign: not-found is no longer silently allowed)', async () => {
            resolveTargetsAs([]);

            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson: personWithLinks(['uuid-a', 'uuid-not-found']),
                isUser: false,
                user: 'service@tenant_a',
                scope: 'access/tenant_a.*',
                base_version: '4_0_0'
            });

            expect(result).not.toBeNull();
            const issue = Array.isArray(result.issue) ? result.issue[0] : result.issue;
            expect(issue.code).toBe('not-found');
            expect(issue.details.text).toContain('was not found');
        });

        it('allows a bare-id reference to resolve when exactly one of multiple candidates is accessible', async () => {
            // a bare id (no |sourceAssigningAuthority suffix) can collide across tenants; per the
            // redesigned flow, a single accessible match among several candidates is unambiguous
            // and should be allowed even though other, inaccessible candidates also share the id.
            resolveTargetsAs([
                {
                    resourceType: 'Person',
                    id: 'ambiguous-id',
                    meta: {
                        security: [
                            { system: 'https://www.icanbwell.com/owner', code: 'tenant_a' },
                            { system: 'https://www.icanbwell.com/access', code: 'tenant_a' }
                        ]
                    }
                },
                {
                    resourceType: 'Person',
                    id: 'ambiguous-id',
                    meta: {
                        security: [
                            { system: 'https://www.icanbwell.com/owner', code: 'tenant_b' },
                            { system: 'https://www.icanbwell.com/access', code: 'tenant_b' }
                        ]
                    }
                }
            ]);

            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson: personWithLinks(['uuid-a', 'ambiguous-id']),
                isUser: false,
                user: 'service@tenant_a',
                scope: 'access/tenant_a.*',
                base_version: '4_0_0'
            });

            expect(result).toBeNull();
        });

        it('rejects a bare-id reference when none of the resolved candidates are accessible', async () => {
            resolveTargetsAs([
                {
                    resourceType: 'Person',
                    id: 'ambiguous-id',
                    meta: {
                        security: [
                            { system: 'https://www.icanbwell.com/owner', code: 'tenant_b' },
                            { system: 'https://www.icanbwell.com/access', code: 'tenant_b' }
                        ]
                    }
                },
                {
                    resourceType: 'Person',
                    id: 'ambiguous-id',
                    meta: {
                        security: [
                            { system: 'https://www.icanbwell.com/owner', code: 'tenant_c' },
                            { system: 'https://www.icanbwell.com/access', code: 'tenant_c' }
                        ]
                    }
                }
            ]);

            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson: personWithLinks(['uuid-a', 'ambiguous-id']),
                isUser: false,
                user: 'service@tenant_a',
                scope: 'access/tenant_a.*',
                base_version: '4_0_0'
            });

            expect(result).not.toBeNull();
            const issue = Array.isArray(result.issue) ? result.issue[0] : result.issue;
            expect(issue.code).toBe('forbidden');
            expect(issue.details.text).toContain('does not have access');
        });

        it('rejects an ambiguous bare-id reference when multiple candidates are all accessible', async () => {
            resolveTargetsAs([
                {
                    resourceType: 'Person',
                    id: 'shared-id',
                    meta: {
                        security: [
                            { system: 'https://www.icanbwell.com/owner', code: 'tenant_a' },
                            { system: 'https://www.icanbwell.com/access', code: 'tenant_a' }
                        ]
                    }
                },
                {
                    resourceType: 'Person',
                    id: 'shared-id',
                    meta: {
                        security: [
                            { system: 'https://www.icanbwell.com/owner', code: 'tenant_a' },
                            { system: 'https://www.icanbwell.com/access', code: 'tenant_a' }
                        ]
                    }
                }
            ]);

            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson: personWithLinks(['uuid-a', 'shared-id']),
                isUser: false,
                user: 'service@tenant_a',
                scope: 'access/tenant_a.*',
                base_version: '4_0_0'
            });

            expect(result).not.toBeNull();
            const issue = Array.isArray(result.issue) ? result.issue[0] : result.issue;
            expect(issue.code).toBe('multiple-matches');
            expect(issue.details.text).toContain('ambiguous');
        });

        it('resolves a reference with an explicit sourceAssigningAuthority deterministically by _uuid', async () => {
            resolveTargetsAs([
                {
                    resourceType: 'Person',
                    id: 'explicit-authority-person',
                    meta: {
                        security: [
                            { system: 'https://www.icanbwell.com/owner', code: 'tenant_a' },
                            { system: 'https://www.icanbwell.com/access', code: 'tenant_a' }
                        ]
                    }
                }
            ]);

            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson: personWithLinks(['uuid-a', 'explicit-authority-person|tenant_a']),
                isUser: false,
                user: 'service@tenant_a',
                scope: 'access/tenant_a.*',
                base_version: '4_0_0'
            });

            expect(result).toBeNull();
            expect(mockFindAsync).toHaveBeenCalledWith({ query: { _uuid: expect.any(String) } });
        });

        it('rejects a link target that cannot be parsed into resourceType + id (e.g. an absolute URL) instead of silently skipping it', async () => {
            // an unparseable/URL target can't be resolved to a tenant, so it
            // must not be waved through. It should be rejected before any DB lookup is attempted.
            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson: {
                    resourceType: 'Person',
                    id: 'person-1',
                    link: [
                        { target: { reference: 'Person/uuid-a' } },
                        { target: { reference: 'https://external.example.com/fhir/Person/x' } }
                    ]
                },
                isUser: false,
                user: 'service@tenant_a',
                scope: 'access/tenant_a.*',
                base_version: '4_0_0'
            });

            expect(result).not.toBeNull();
            const issue = Array.isArray(result.issue) ? result.issue[0] : result.issue;
            expect(issue.code).toBe('invalid');
            expect(issue.details.text).toContain('could not be resolved');
            expect(mockFindAsync).not.toHaveBeenCalled();
        });

        it('rewrites a bare-id link reference to carry the resolved sourceAssigningAuthority on the persisted resource (reviewer step 5)', async () => {
            // A caller with access to tenant_b links a tenant_b-owned target by bare id. The
            // target's real authority (tenant_b) must be written back into the reference so the
            // correct _uuid is generated at persist time, rather than defaulting to the referencing
            // Person's own authority.
            resolveTargetsAs([{
                resourceType: 'Person',
                id: 'bridged-person',
                _sourceAssigningAuthority: 'tenant_b',
                meta: {
                    security: [
                        { system: 'https://www.icanbwell.com/owner', code: 'tenant_b' },
                        { system: 'https://www.icanbwell.com/access', code: 'tenant_b' }
                    ]
                }
            }]);

            // resourceObj is the instance the caller persists (create.js passes it through)
            const resourceObj = {
                resourceType: 'Person',
                id: 'person-1',
                link: [
                    { target: { reference: 'Person/uuid-a' } },
                    { target: { reference: 'Person/bridged-person' } }
                ]
            };

            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson: {
                    resourceType: 'Person',
                    id: 'person-1',
                    link: [
                        { target: { reference: 'Person/uuid-a' } },
                        { target: { reference: 'Person/bridged-person' } }
                    ]
                },
                isUser: false,
                user: 'service@tenant_b',
                scope: 'access/tenant_b.*',
                base_version: '4_0_0',
                resourceObj
            });

            expect(result).toBeNull();
            // the newly-added bare-id link now carries the resolved authority
            expect(resourceObj.link[1].target.reference).toBe('Person/bridged-person|tenant_b');
            // the pre-existing link is left untouched
            expect(resourceObj.link[0].target.reference).toBe('Person/uuid-a');
        });

        it('does not rewrite a bare-id link when resourceObj is absent (non-create paths keep prior behavior, fail-safe)', async () => {
            resolveTargetsAs([{
                resourceType: 'Person',
                id: 'bridged-person',
                _sourceAssigningAuthority: 'tenant_b',
                meta: {
                    security: [
                        { system: 'https://www.icanbwell.com/owner', code: 'tenant_b' },
                        { system: 'https://www.icanbwell.com/access', code: 'tenant_b' }
                    ]
                }
            }]);

            const resourceToValidateJson = {
                resourceType: 'Person',
                id: 'person-1',
                link: [
                    { target: { reference: 'Person/uuid-a' } },
                    { target: { reference: 'Person/bridged-person' } }
                ]
            };

            const result = await personResourceValidator.validatePatientReference({
                currentResource: personWithLinks(['uuid-a']),
                resourceToValidateJson,
                isUser: false,
                user: 'service@tenant_b',
                scope: 'access/tenant_b.*',
                base_version: '4_0_0'
                // no resourceObj: validation still passes, but no rewrite happens
            });

            expect(result).toBeNull();
            expect(resourceToValidateJson.link[1].target.reference).toBe('Person/bridged-person');
        });

        describe('validateResourceAsync - checkPatientReference', () => {
            const crossTenantTarget = {
                resourceType: 'Person',
                id: 'other-tenant-person',
                meta: {
                    security: [
                        { system: 'https://www.icanbwell.com/owner', code: 'tenant_b' },
                        { system: 'https://www.icanbwell.com/access', code: 'tenant_b' }
                    ]
                }
            };
            const validatePersonAsync = (overrides) => personResourceValidator.validateResourceAsync({
                base_version: '4_0_0',
                requestInfo: { isUser: false, user: 'service@tenant_a', scope: 'access/tenant_a.*' },
                resourceType: 'Person',
                resourceToValidate: personWithLinks(['uuid-a', 'uuid-tenant-b-person']),
                path: '/4_0_0/Person',
                currentResource: personWithLinks(['uuid-a']),
                ...overrides
            });

            it.each([
                { name: 'an update by default', overrides: {}, rejected: true },
                { name: 'an update with the check on', overrides: { checkPatientReference: true }, rejected: true },
                { name: 'an update with the check off', overrides: { checkPatientReference: false }, rejected: false },
                { name: 'an insert by default', overrides: { currentResource: undefined }, rejected: true },
                {
                    name: 'an insert with the check off',
                    overrides: { currentResource: undefined, checkPatientReference: false },
                    rejected: false
                }
            ])('a Person whose link changes tenant is rejected only when the check is on: $name', async ({ overrides, rejected }) => {
                resolveTargetsAs([crossTenantTarget]);

                const result = await validatePersonAsync(overrides);

                if (rejected) {
                    const issue = Array.isArray(result.issue) ? result.issue[0] : result.issue;
                    expect(issue.details.text).toContain('does not have access');
                } else {
                    expect(result).toBeNull();
                    expect(mockFindAsync).not.toHaveBeenCalled();
                }
            });

            it('still runs schema validation when the check is off', async () => {
                const result = await validatePersonAsync({
                    resourceToValidate: { resourceType: 'Person', id: 'person-1', link: [{ assurance: 'level1' }] },
                    checkPatientReference: false
                });

                expect(result).not.toBeNull();
                expect(result.resourceType).toBe('OperationOutcome');
            });
        });
    });

    describe('validateResourceSizeSync', () => {
        it('returns null for non-AuditEvent resources regardless of size', () => {
            const resource = { resourceType: 'Observation', data: 'x'.repeat(10000000) };
            const result = resourceValidator.validateResourceSizeSync({ resource, resourceType: 'Observation' });
            expect(result).toBeNull();
        });

        it('returns null for AuditEvent within size limit', () => {
            const resource = { resourceType: 'AuditEvent', id: 'ae-1' };
            const result = resourceValidator.validateResourceSizeSync({ resource, resourceType: 'AuditEvent' });
            expect(result).toBeNull();
        });

        it('returns OperationOutcome for oversized AuditEvent', () => {
            mockConfigManager.auditEventMaxSizeBytes = 100;
            const resource = { resourceType: 'AuditEvent', id: 'ae-1', description: 'x'.repeat(200) };
            const result = resourceValidator.validateResourceSizeSync({ resource, resourceType: 'AuditEvent' });
            expect(result).not.toBeNull();
            expect(result.issue[0].code).toBe('too-long');
        });
    });

    describe('validateResourceAsync', () => {
        it('returns null when resource passes local validation', async () => {
            mockConfigManager.fhirValidationUrl = null;

            // Supply a valid Observation that will pass schema validation
            const validObservation = {
                resourceType: 'Observation',
                id: 'obs-1',
                status: 'final',
                code: { coding: [{ system: 'http://loinc.org', code: '12345' }] },
                meta: { lastUpdated: '2024-01-01' }
            };

            const result = await resourceValidator.validateResourceAsync({
                base_version: '4_0_0',
                requestInfo: { isUser: false },
                id: 'obs-1',
                resourceType: 'Observation',
                resourceToValidate: validObservation,
                path: '/4_0_0/Observation'
            });

            expect(result).toBeNull();
        });

        it('returns validation error when resource fails schema validation', async () => {
            mockConfigManager.fhirValidationUrl = null;

            // Supply an invalid Observation missing required fields
            const invalidObservation = {
                resourceType: 'Observation',
                id: 'obs-1'
                // missing status and code
            };

            const result = await resourceValidator.validateResourceAsync({
                base_version: '4_0_0',
                requestInfo: { isUser: false },
                id: 'obs-1',
                resourceType: 'Observation',
                resourceToValidate: invalidObservation,
                path: '/4_0_0/Observation'
            });

            expect(result).not.toBeNull();
            expect(result.resourceType).toBe('OperationOutcome');
        });

        it('validates patient reference when schema validation passes and currentResource provided', async () => {
            mockConfigManager.fhirValidationUrl = null;
            mockPatientFilterManager.getPatientPropertyForResource = jest.fn().mockReturnValue('subject.reference');

            const validObservation = {
                resourceType: 'Observation',
                id: 'obs-1',
                status: 'final',
                code: { coding: [{ system: 'http://loinc.org', code: '12345' }] },
                subject: { reference: 'Patient/p2' }
            };

            const currentResource = { resourceType: 'Observation', id: 'obs-1', subject: { reference: 'Patient/p1' } };
            const result = await resourceValidator.validateResourceAsync({
                base_version: '4_0_0',
                requestInfo: { isUser: true },
                id: 'obs-1',
                resourceType: 'Observation',
                resourceToValidate: validObservation,
                path: '/4_0_0/Observation',
                currentResource
            });

            expect(result).not.toBeNull();
            const issueItem = Array.isArray(result.issue) ? result.issue[0] : result.issue;
            expect(issueItem.details.text).toContain('did not match');
        });
    });

    describe('validateResourceAsync - Group member limit', () => {
        const groupWithMembers = (count) => ({
            resourceType: 'Group',
            id: 'g1',
            member: Array.from({ length: count }, (_, i) => ({ entity: { reference: `Patient/${i}` } }))
        });
        const validate = (overrides) => resourceValidator.validateResourceAsync({
            base_version: '4_0_0',
            requestInfo: { isUser: false, headers: {} },
            id: 'g1',
            resourceType: 'Group',
            resourceToValidate: { resourceType: 'Group', id: 'g1', type: 'person', actual: true },
            path: '/4_0_0/Group',
            ...overrides
        });

        beforeEach(() => {
            mockLogInfo.mockClear();
            for (const [name, value] of Object.entries({
                enableExtendedGroup: true,
                groupMemberPromotionLimit: 3,
                enableClickHouse: false,
                mongoWithClickHouseResources: []
            })) {
                Object.defineProperty(mockConfigManager, name, { value, writable: true, configurable: true });
            }
        });

        it('rejects a Group over the limit with too-costly', async () => {
            const result = await validate({ resourceObj: groupWithMembers(4) });

            expect(result.resourceType).toBe('OperationOutcome');
            expect(result.issue[0].code).toBe('too-costly');
        });

        it('allows a Group at the limit', async () => {
            expect(await validate({ resourceObj: groupWithMembers(3) })).toBeNull();
        });

        it('rejects a Group over the limit when the patient reference check is off', async () => {
            const result = await validate({ resourceObj: groupWithMembers(4), checkPatientReference: false });

            expect(result.issue[0].code).toBe('too-costly');
        });

        it('allows an over-limit Group on PATCH, which promotes it', async () => {
            const requestInfo = { isUser: false, headers: {}, method: 'PATCH' };

            expect(await validate({ resourceObj: groupWithMembers(4), requestInfo })).toBeNull();
        });

        it('allows an over-limit Group when ENABLE_EXTENDED_GROUP is off', async () => {
            Object.defineProperty(mockConfigManager, 'enableExtendedGroup', { value: false, writable: true, configurable: true });

            expect(await validate({ resourceObj: groupWithMembers(4) })).toBeNull();
        });

        it('does not reject an over-limit body for a stored extended Group', async () => {
            const currentResource = { resourceType: 'Group', id: 'g1', _extended: true };
            // currentResource also routes through the patient-reference check; Group has no patient field
            mockPatientFilterManager.getPatientPropertyForResource = jest.fn().mockReturnValue(null);
            mockPatientFilterManager.getPatientPropertyForPersonScopedResource = jest.fn().mockReturnValue(null);

            expect(await validate({ resourceObj: groupWithMembers(4), currentResource })).toBeNull();
        });

        it('ignores callers that pass no resourceObj', async () => {
            expect(await validate({})).toBeNull();
        });

        describe('an over-limit Group with a member without entity.reference', () => {
            const skipMessage = 'Group kept embedded past the promotion limit';
            const buildGroupWithoutReference = () => {
                const group = groupWithMembers(4);
                group.member[1] = { entity: { identifier: { value: 'member-identifier' } } };
                return group;
            };
            const skipLogCalls = () =>
                mockLogInfo.mock.calls.filter(([message]) => message === skipMessage);

            it('is allowed and logs the skip for a write, which passes its operation', async () => {
                const resourceObj = buildGroupWithoutReference();

                expect(await validate({ resourceObj, operation: 'create' })).toBeNull();

                expect(skipLogCalls()).toEqual([[
                    skipMessage,
                    {
                        groupId: 'g1',
                        operation: 'create',
                        memberCount: 4,
                        membersWithoutReference: 1
                    }
                ]]);
            });

            it('is allowed without a log when no operation is passed ($validate)', async () => {
                expect(await validate({ resourceObj: buildGroupWithoutReference() })).toBeNull();

                expect(skipLogCalls()).toEqual([]);
            });
        });
    });

    describe('createProfileResourceFromJson', () => {
        it('creates StructureDefinition with owner security tag using publisher', () => {
            const profileJson = {
                resourceType: 'StructureDefinition',
                id: 'profile-1',
                url: 'http://example.com/profile',
                publisher: 'MyOrg',
                status: 'active',
                kind: 'resource',
                abstract: false,
                type: 'Patient'
            };

            const result = resourceValidator.createProfileResourceFromJson({ profileJson });

            expect(result.id).toBe('profile-1');
            const ownerTag = result.meta.security.find(s => s.system === 'https://www.icanbwell.com/owner');
            expect(ownerTag.code).toBe('MyOrg');
        });

        it('uses "profile" as owner code when publisher is missing', () => {
            const profileJson = {
                resourceType: 'StructureDefinition',
                id: 'profile-2',
                url: 'http://example.com/profile2',
                status: 'active',
                kind: 'resource',
                abstract: false,
                type: 'Patient'
            };

            const result = resourceValidator.createProfileResourceFromJson({ profileJson });

            const ownerTag = result.meta.security.find(s => s.system === 'https://www.icanbwell.com/owner');
            expect(ownerTag.code).toBe('profile');
        });

        it('sets meta.source from url when source is missing', () => {
            const profileJson = {
                resourceType: 'StructureDefinition',
                id: 'profile-3',
                url: 'http://example.com/profile3',
                status: 'active',
                kind: 'resource',
                abstract: false,
                type: 'Observation'
            };

            const result = resourceValidator.createProfileResourceFromJson({ profileJson });
            expect(result.meta.source).toBe('http://example.com/profile3');
        });

        it('returns a plain StructureDefinition and does not modify the fetched profile', () => {
            const profileJson = {
                resourceType: 'StructureDefinition',
                id: 'profile-5',
                url: 'http://example.com/profile5',
                publisher: 'Org',
                meta: { security: [{ system: 'https://www.icanbwell.com/access', code: 'read' }] }
            };

            const result = resourceValidator.createProfileResourceFromJson({ profileJson });

            expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
            expect(result.resourceType).toBe('StructureDefinition');
            expect(profileJson.meta.security).toHaveLength(1);
            expect(result.meta.security.map(tag => tag.system)).toEqual([
                'https://www.icanbwell.com/access',
                'https://www.icanbwell.com/owner'
            ]);
        });

        it('appends owner tag to existing security array', () => {
            const profileJson = {
                resourceType: 'StructureDefinition',
                id: 'profile-4',
                url: 'http://example.com/profile4',
                publisher: 'Org',
                status: 'active',
                kind: 'resource',
                abstract: false,
                type: 'Patient',
                meta: {
                    security: [{ system: 'https://www.icanbwell.com/access', code: 'read' }]
                }
            };

            const result = resourceValidator.createProfileResourceFromJson({ profileJson });
            expect(result.meta.security.length).toBe(2);
        });

        const accessTag = { system: 'https://www.icanbwell.com/access', code: 'read' };
        const ownerTag = { system: 'https://www.icanbwell.com/owner', code: 'Org' };

        it.each([
            ['meta is missing', {}, []],
            ['meta is null', { meta: null }, []],
            ['meta.security is missing', { meta: {} }, []],
            ['meta.security is null', { meta: { security: null } }, []],
            ['meta.security is empty', { meta: { security: [] } }, []],
            ['meta.security is a single Coding object', { meta: { security: accessTag } }, [accessTag]],
            ['meta.security is an array', { meta: { security: [accessTag] } }, [accessTag]]
        ])('keeps the existing tags and adds the owner tag when %s', (description, metaPart, existingTags) => {
            const profileJson = {
                resourceType: 'StructureDefinition',
                id: 'profile-6',
                url: 'http://example.com/profile6',
                publisher: 'Org',
                ...metaPart
            };

            const result = resourceValidator.createProfileResourceFromJson({ profileJson });

            expect(result.meta.security).toEqual([...existingTags, ownerTag]);
            expect(result.meta.source).toBe('http://example.com/profile6');
        });
    });

    describe('upsertProfileInRemoteServer', () => {
        beforeEach(() => {
            BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: ['Resource'] });
        });

        it('fetches profile from remote when not in database', async () => {
            const mockCursor = { hasNext: jest.fn().mockResolvedValue(false), next: jest.fn() };
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: jest.fn().mockResolvedValue(mockCursor) });

            const mockUpdateManager = {
                replaceOneAsync: jest.fn().mockImplementation(async ({ doc }) => ({
                    savedResource: { ...doc, meta: { ...doc.meta, versionId: '1' } }
                }))
            };
            mockDatabaseUpdateFactory.createFastDatabaseUpdateManager = jest.fn().mockReturnValue(mockUpdateManager);

            mockRemoteFhirValidator.fetchProfileAsync = jest.fn().mockResolvedValue({
                resourceType: 'StructureDefinition', id: 'sd-1', url: 'http://example.com/profile',
                status: 'active', kind: 'resource', abstract: false, type: 'Patient'
            });
            mockRemoteFhirValidator.updateProfileAsync = jest.fn().mockResolvedValue(null);

            const requestInfo = Object.create(FhirRequestInfo.prototype);
            requestInfo.user = 'test';
            requestInfo.scope = 'system/*.*';

            await resourceValidator.upsertProfileInRemoteServer({
                requestInfo,
                profile: 'http://example.com/profile',
                resourceType: 'Patient'
            });

            expect(mockRemoteFhirValidator.fetchProfileAsync).toHaveBeenCalledWith({ url: 'http://example.com/profile' });
            expect(mockUpdateManager.replaceOneAsync).toHaveBeenCalledTimes(1);
            const savedDoc = mockUpdateManager.replaceOneAsync.mock.calls[0][0].doc;
            expect(Object.getPrototypeOf(savedDoc)).toBe(Object.prototype);
            expect(savedDoc.resourceType).toBe('StructureDefinition');
            expect(savedDoc.meta.security).toEqual([
                { id: expect.any(String), system: 'https://www.icanbwell.com/owner', code: 'profile' },
                {
                    id: expect.any(String),
                    system: 'https://www.icanbwell.com/sourceAssigningAuthority',
                    code: 'profile'
                }
            ]);
            expect(savedDoc._sourceAssigningAuthority).toBe('profile');
            expect(savedDoc._uuid).toEqual(expect.any(String));
            expect(savedDoc.meta.source).toBe('http://example.com/profile');
            expect(mockRemoteFhirValidator.updateProfileAsync).toHaveBeenCalledTimes(1);
            const uploaded = mockRemoteFhirValidator.updateProfileAsync.mock.calls[0][0].profileJson;
            expect(uploaded).toMatchObject({
                resourceType: 'StructureDefinition',
                id: 'sd-1',
                meta: { versionId: '1' }
            });
            expect(uploaded).not.toHaveProperty('_id');
        });

        it('throws BadRequestError when profile URL returns 404', async () => {
            const mockCursor = { hasNext: jest.fn().mockResolvedValue(false), next: jest.fn() };
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: jest.fn().mockResolvedValue(mockCursor) });
            mockDatabaseUpdateFactory.createFastDatabaseUpdateManager = jest.fn().mockReturnValue({});

            const error404 = new Error('Not Found');
            error404.response = { status: 404 };
            mockRemoteFhirValidator.fetchProfileAsync = jest.fn().mockRejectedValue(error404);

            const requestInfo = Object.create(FhirRequestInfo.prototype);
            requestInfo.user = 'test';
            requestInfo.scope = 'system/*.*';

            await expect(resourceValidator.upsertProfileInRemoteServer({
                requestInfo,
                profile: 'http://example.com/missing-profile',
                resourceType: 'Patient'
            })).rejects.toThrow('Unable to fetch profile details');
        });

        it('skips remote fetch when profile already in database', async () => {
            const existingProfile = {
                _id: 'mongo-id',
                _uuid: 'uuid-1',
                _sourceId: 'sd-1',
                _sourceAssigningAuthority: 'profile',
                resourceType: 'StructureDefinition',
                id: 'sd-1',
                url: 'http://example.com/profile'
            };
            const mockCursor = {
                hasNext: jest.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
                next: jest.fn().mockResolvedValue(existingProfile)
            };
            mockDatabaseQueryFactory.createQuery = jest.fn().mockReturnValue({ findAsync: jest.fn().mockResolvedValue(mockCursor) });
            mockDatabaseUpdateFactory.createFastDatabaseUpdateManager = jest.fn().mockReturnValue({});
            mockRemoteFhirValidator.fetchProfileAsync = jest.fn();
            mockRemoteFhirValidator.updateProfileAsync = jest.fn().mockResolvedValue(null);

            const requestInfo = Object.create(FhirRequestInfo.prototype);
            requestInfo.user = 'test';
            requestInfo.scope = 'system/*.*';

            await resourceValidator.upsertProfileInRemoteServer({
                requestInfo,
                profile: 'http://example.com/profile',
                resourceType: 'Patient'
            });

            expect(mockRemoteFhirValidator.fetchProfileAsync).not.toHaveBeenCalled();
            expect(mockRemoteFhirValidator.updateProfileAsync).toHaveBeenCalledWith({
                profileJson: { resourceType: 'StructureDefinition', id: 'sd-1', url: 'http://example.com/profile' }
            });
        });
    });
});
