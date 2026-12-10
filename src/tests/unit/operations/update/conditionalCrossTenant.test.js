/**
 * Tests for cross-tenant access via conditional FHIR delete (it resolves its target by search
 * parameters -- e.g. identifier -- rather than by id), and for the patient-scope branch of
 * `ScopesManager.isAccessToResourceAllowedBySecurityTags`.
 *
 * The patient-scope branch of query construction does not filter by owner/access tag (see
 * docs/resource-authorization.md §5, by design: that branch restricts by the caller's own resolved
 * patient-id set instead). A conditional delete such as `DELETE /Patient?identifier=...` still
 * cannot match a different tenant's resource, for two independent reasons:
 *
 * 1. `PatientQueryCreator.getQueryWithPatientFilter` ANDs the patient-id restriction onto the
 *    existing query, so a resource whose `_uuid` isn't in the caller's own resolved patient-id set
 *    can never satisfy the combined `$and`. See
 *    `src/tests/unit/resourceAuthorization/12_knownGap_conditionalWriteCrossTenant.test.js` for a
 *    test against the real (non-mocked) `PatientQueryCreator`.
 * 2. `remove.js` calls `scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes` on
 *    whatever resource the query does resolve, before deleting it.
 *
 * The delete tests here check what a mocked unit can verify: that `removeAsync` passes the
 * parameters patient-scope filtering needs to `constructQueryAsync`.
 */

const { describe, test, expect, beforeEach, jest: jestGlobal } = require('@jest/globals');

// ============ Mocks ============

jestGlobal.mock('express-http-context', () => {
    const { jest: j } = require('@jest/globals');
    return { get: j.fn(), set: j.fn() };
});

jestGlobal.mock('../../../../operations/common/logging', () => {
    const { jest: j } = require('@jest/globals');
    return { logInfo: j.fn(), logError: j.fn(), logDebug: j.fn(), logWarn: j.fn() };
});

jestGlobal.mock('../../../../fhir/fhirResourceSerializer', () => {
    const { jest: j } = require('@jest/globals');
    return { FhirResourceSerializer: { serialize: j.fn((json) => json) } };
});

jestGlobal.mock('../../../../utils/validator.util', () => {
    const { jest: j } = require('@jest/globals');
    return {
        ...j.requireActual('../../../../utils/validator.util'),
        validateResource: j.fn(() => null)
    };
});

jestGlobal.mock('../../../../utils/contextDataBuilder', () => {
    const { jest: j } = require('@jest/globals');
    return { buildContextDataForHybridStorage: j.fn(() => null) };
});

// ============ Imports ============

const { RemoveOperation } = require('../../../../operations/remove/remove');
const { DatabaseQueryFactory } = require('../../../../dataLayer/databaseQueryFactory');
const { AuditLogger } = require('../../../../utils/auditLogger');
const { PostRequestProcessor } = require('../../../../utils/postRequestProcessor');
const { FhirLoggingManager } = require('../../../../operations/common/fhirLoggingManager');
const { ScopesValidator } = require('../../../../operations/security/scopesValidator');
const { ConfigManager } = require('../../../../utils/configManager');
const { SearchManager } = require('../../../../operations/search/searchManager');
const { ParsedArgs } = require('../../../../operations/query/parsedArgs');
const { SecurityTagSystem } = require('../../../../utils/securityTagSystem');
const { QueryRewriterManager } = require('../../../../queryRewriters/queryRewriterManager');
const { RemoveHelper } = require('../../../../operations/remove/removeHelper');
const { MongoGroupMemberRepository } = require('../../../../dataLayer/repositories/mongoGroupMemberRepository');
const BaseSerializer = require('../../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');

BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: [] });

// ============ Helpers ============

function createMockInstance(ClassType) {
    return Object.create(ClassType.prototype);
}

/**
 * Creates a mock Patient resource belonging to a specific tenant.
 */
function makePatientResource({ id, uuid, owner, access, identifier, name, birthDate }) {
    const security = [];
    if (owner) {
        security.push({ system: SecurityTagSystem.owner, code: owner });
    }
    if (access) {
        security.push({ system: SecurityTagSystem.access, code: access });
    }
    security.push({ system: SecurityTagSystem.sourceAssigningAuthority, code: owner || access });
    return {
        resourceType: 'Patient',
        id,
        _uuid: uuid || `uuid-${id}`,
        _sourceId: id,
        _sourceAssigningAuthority: owner || access,
        meta: {
            versionId: '1',
            lastUpdated: new Date('2024-01-01T00:00:00.000Z'),
            security,
            source: 'urn:test'
        },
        identifier: identifier || [],
        name: name || [],
        birthDate: birthDate || '1990-01-01'
    };
}

// ============ Tests: Conditional Delete Cross-Tenant ============

describe('Conditional Delete — Cross-Tenant Security', () => {
    let removeOp;
    let mocks;

    beforeEach(() => {
        mocks = {
            databaseQueryFactory: createMockInstance(DatabaseQueryFactory),
            auditLogger: createMockInstance(AuditLogger),
            fhirLoggingManager: createMockInstance(FhirLoggingManager),
            scopesValidator: createMockInstance(ScopesValidator),
            configManager: createMockInstance(ConfigManager),
            queryRewriterManager: createMockInstance(QueryRewriterManager),
            postRequestProcessor: createMockInstance(PostRequestProcessor),
            searchManager: createMockInstance(SearchManager),
            removeHelper: createMockInstance(RemoveHelper),
            mongoGroupMemberRepository: createMockInstance(MongoGroupMemberRepository)
        };

        mocks.scopesValidator.verifyHasValidScopesAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.fhirLoggingManager.logOperationSuccessAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.fhirLoggingManager.logOperationFailureAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.postRequestProcessor.add = jestGlobal.fn();
        mocks.auditLogger.logAuditEntryAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.removeHelper.deleteManyAsync = jestGlobal.fn().mockResolvedValue(0);

        Object.defineProperty(mocks.configManager, 'useAccessIndex', { get: () => false });

        removeOp = new RemoveOperation(mocks);
    });

    test('conditional delete must not target resources from other tenants via identifier search', async () => {
        /**
         * Scenario: Attacker from tenant_b issues:
         *   DELETE /Patient?identifier=SSN|555-66-7777
         * which targets a Patient in tenant_a.
         *
         * CORRECT behavior: The search query must include security tag filter,
         * or the per-resource check must block deletion.
         */
        const tenantAPatient = makePatientResource({
            id: 'delete-victim',
            uuid: 'uuid-delete-victim',
            owner: 'tenant_a',
            access: 'tenant_a',
            identifier: [{ system: 'http://hl7.org/fhir/sid/us-ssn', value: '555-66-7777' }]
        });

        // constructQueryAsync returns a query without tenant filtering (the bug)
        mocks.searchManager.constructQueryAsync = jestGlobal.fn().mockResolvedValue({
            query: { 'identifier.value': '555-66-7777' },
            columns: new Set()
        });

        // Database returns the cross-tenant resource
        let cursorIndex = 0;
        const cursorResources = [tenantAPatient];
        mocks.databaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
            findAsync: jestGlobal.fn().mockResolvedValue({
                hasNext: jestGlobal.fn().mockImplementation(async () => cursorIndex < cursorResources.length),
                next: jestGlobal.fn().mockImplementation(async () => cursorResources[cursorIndex++])
            })
        });

        // isAccessToResourceAllowedByAccessAndPatientScopes should DENY cross-tenant delete
        mocks.scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes = jestGlobal.fn().mockImplementation(
            async ({ requestInfo, resource }) => {
                const resourceAccessTags = resource.meta.security
                    .filter(s => s.system === SecurityTagSystem.access)
                    .map(s => s.code);
                const userAccessScopes = requestInfo.scope.match(/access\/([^.]+)/g) || [];
                const userAccessCodes = userAccessScopes.map(s => s.replace('access/', ''));

                const hasAccess = resourceAccessTags.some(tag => userAccessCodes.includes(tag));
                if (!hasAccess) {
                    const { ForbiddenError } = require('../../../../utils/httpErrors');
                    throw new ForbiddenError(
                        `Cross-tenant delete denied: user ${requestInfo.user} cannot delete ` +
                        `resource Patient/${resource.id} owned by ${resourceAccessTags.join(',')}`
                    );
                }
            }
        );

        const requestInfo = {
            user: 'attacker@tenant_b',
            scope: 'patient/Patient.write access/tenant_b.*',
            requestId: 'req-delete-attack',
            isUser: true,
            personIdFromJwtToken: 'person-attacker',
            useAccessIndex: false
        };

        const mockParsedArgs = createMockInstance(ParsedArgs);
        mockParsedArgs.base_version = '4_0_0';
        mockParsedArgs.getRawArgs = jestGlobal.fn().mockReturnValue({
            identifier: 'http://hl7.org/fhir/sid/us-ssn|555-66-7777'
        });
        mockParsedArgs.get = jestGlobal.fn().mockReturnValue(null);
        mockParsedArgs.remove = jestGlobal.fn();
        mockParsedArgs.parsedArgItems = [{queryParameter: 'identifier'}];

        const result = await removeOp.removeAsync({
            requestInfo,
            parsedArgs: mockParsedArgs,
            resourceType: 'Patient'
        });

        // The cross-tenant resource should NOT have been deleted
        expect(result.deleted).toBe(0);
        expect(mocks.removeHelper.deleteManyAsync).toHaveBeenCalledWith(
            expect.objectContaining({
                resources: expect.arrayContaining([])
            })
        );
        // Specifically verify the tenant_a patient was NOT included in the delete list
        const deleteCall = mocks.removeHelper.deleteManyAsync.mock.calls[0][0];
        const deletedUuids = deleteCall.resources.map(r => r._uuid);
        expect(deletedUuids).not.toContain('uuid-delete-victim');
    });

    test('conditional delete delegates query construction to searchManager.constructQueryAsync ' +
        'with the parameters needed for patient-scope filtering to apply', async () => {
        /**
         * See the equivalent update test above for why this no longer asserts that the query
         * *object* contains a security-tag string: that's not how the patient-scope branch of
         * query construction works (it restricts by patient id, not by tag -- see
         * docs/resource-authorization.md §5), and `searchManager` is (correctly) mocked here, so
         * the old assertion only ever checked this test's own fabricated mock return value.
         */
        let capturedConstructArgs = null;
        mocks.searchManager.constructQueryAsync = jestGlobal.fn().mockImplementation(async (args) => {
            capturedConstructArgs = args;
            return {
                query: { 'identifier.value': '888-99-0000' },
                columns: new Set()
            };
        });

        mocks.databaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
            findAsync: jestGlobal.fn().mockResolvedValue({
                hasNext: jestGlobal.fn().mockResolvedValue(false),
                next: jestGlobal.fn().mockResolvedValue(null)
            })
        });
        mocks.scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes =
            jestGlobal.fn().mockResolvedValue(undefined);

        const requestInfo = {
            user: 'user@tenant_b',
            scope: 'patient/Patient.write access/tenant_b.*',
            requestId: 'req-delete-query-check',
            isUser: true,
            personIdFromJwtToken: 'person-tenant-b',
            useAccessIndex: false
        };

        const mockParsedArgs = createMockInstance(ParsedArgs);
        mockParsedArgs.base_version = '4_0_0';
        mockParsedArgs.getRawArgs = jestGlobal.fn().mockReturnValue({
            identifier: 'http://hl7.org/fhir/sid/us-ssn|888-99-0000'
        });
        mockParsedArgs.get = jestGlobal.fn().mockReturnValue(null);
        mockParsedArgs.remove = jestGlobal.fn();
        mockParsedArgs.parsedArgItems = [{queryParameter: 'identifier'}];

        await removeOp.removeAsync({
            requestInfo,
            parsedArgs: mockParsedArgs,
            resourceType: 'Patient'
        });

        expect(capturedConstructArgs).not.toBeNull();
        expect(capturedConstructArgs.accessRequested).toBe('ds');
        expect(capturedConstructArgs.scope).toBe('patient/Patient.write access/tenant_b.*');
        expect(capturedConstructArgs.personIdFromJwtToken).toBe('person-tenant-b');
        expect(capturedConstructArgs.isUser).toBe(true);
    });
});

// ============ Tests: scopesManager.isAccessToResourceAllowedBySecurityTags patient-scope bypass ============

describe('ScopesManager — isAccessToResourceAllowedBySecurityTags patient-scope bypass is intentional', () => {
    /**
     * An earlier version of this describe block asserted that a combined
     * `patient/... access/<tenant>.*` scope should have its access/ code checked against the
     * resource's owner/access tags even when patient scope applies. That premise was tried
     * once already, for real: commit `8542592a5` added exactly this tag-match
     * requirement to `isAccessToResourceAllowedBySecurityTags`, and it was reverted in
     * `a5ded4a4a` because it broke legitimate patient-scoped writes. It does not hold up: the
     * method's job for a patient-scoped caller is not tenant isolation by tag — it's deferring
     * to `PatientScopeManager.canWriteResourceAsync` (Person/Patient-id ownership matching),
     * which every real write path ANDs in via
     * `ScopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes`. Testing this method
     * in isolation, without exercising that second, ANDed check, produces a false positive —
     * the same failure shape confirmed separately for `merge.crossTenant.test.js` and
     * `mergeCrossTenantWrite.test.js` (both testing this exact method the same way, both
     * judged fabricated/misleading for the same reason).
     *
     * These tests now assert the correct (bypass) behavior instead, so the described scenarios
     * stay documented without re-asserting a premise this codebase has already tried and
     * rejected once.
     */
    let scopesManager;

    beforeEach(() => {
        const { ScopesManager } = require('../../../../operations/security/scopesManager');
        const { PatientFilterManager } = require('../../../../fhir/patientFilterManager');

        const configManager = createMockInstance(ConfigManager);
        const patientFilterManager = new PatientFilterManager();

        scopesManager = new ScopesManager({ configManager, patientFilterManager });
    });

    test('patient scope bypasses the tag check even for a resource owned by a different tenant ' +
        '(ownership is enforced separately, not here)', () => {
        const crossTenantResource = {
            resourceType: 'Patient',
            id: 'cross-tenant-patient',
            meta: {
                security: [
                    { system: SecurityTagSystem.owner, code: 'tenant_a' },
                    { system: SecurityTagSystem.access, code: 'tenant_a' }
                ]
            }
        };

        const result = scopesManager.isAccessToResourceAllowedBySecurityTags({
            resource: crossTenantResource,
            user: 'user@tenant_b',
            scope: 'patient/Patient.write access/tenant_b.*',
            accessRequested: 'write'
        });

        expect(result).toBe(true);
    });

    test('patient scope bypasses the tag check regardless of the resource\'s owner tag', () => {
        const tenantCResource = {
            resourceType: 'Patient',
            id: 'patient-c',
            meta: {
                security: [
                    { system: SecurityTagSystem.owner, code: 'hospital_c' },
                    { system: SecurityTagSystem.access, code: 'hospital_c' }
                ]
            }
        };

        const result = scopesManager.isAccessToResourceAllowedBySecurityTags({
            resource: tenantCResource,
            user: 'nurse@clinic_d',
            scope: 'patient/Patient.read patient/Patient.write access/clinic_d.*',
            accessRequested: 'write'
        });

        expect(result).toBe(true);
    });

    test('patient scope bypasses the tag check regardless of whether the combined access/ scope ' +
        'matches the resource', () => {
        const sameTenatResource = {
            resourceType: 'Patient',
            id: 'patient-same-tenant',
            meta: {
                security: [
                    { system: SecurityTagSystem.owner, code: 'my_clinic' },
                    { system: SecurityTagSystem.access, code: 'my_clinic' }
                ]
            }
        };

        const matchingScopeResult = scopesManager.isAccessToResourceAllowedBySecurityTags({
            resource: sameTenatResource,
            user: 'doctor@my_clinic',
            scope: 'patient/Patient.write access/my_clinic.*',
            accessRequested: 'write'
        });
        expect(matchingScopeResult).toBe(true);

        const nonMatchingScopeResult = scopesManager.isAccessToResourceAllowedBySecurityTags({
            resource: sameTenatResource,
            user: 'someone@other_clinic',
            scope: 'patient/Patient.write access/other_clinic.*',
            accessRequested: 'write'
        });
        expect(nonMatchingScopeResult).toBe(true);
    });
});
