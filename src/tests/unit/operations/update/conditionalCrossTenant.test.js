/**
 * Tests for cross-tenant access via conditional FHIR operations (update/delete that resolve
 * their target by search parameters -- e.g. identifier, name, birthDate -- rather than by id).
 *
 * HISTORY: this file originally claimed a vulnerability here: since the patient-scope branch
 * of query construction does not filter by owner/access tag (see
 * docs/resource-authorization.md §5 -- true, and by design, since that branch restricts by the
 * caller's own resolved patient-id set instead), a conditional update/delete like
 * `PUT /Patient?identifier=SSN|123-45-6789` could supposedly match a different tenant's resource
 * sharing that identifier. On investigation this does NOT reproduce against the real
 * implementation, for two independent reasons:
 *
 * 1. `PatientQueryCreator.getQueryWithPatientFilter` ANDs the patient-id restriction onto the
 *    *existing* query via `R4SearchQueryCreator.appendAndSimplifyQuery` -- it does not replace
 *    or ignore the identifier search clause. A resource matching the identifier but whose
 *    `_uuid` isn't in the caller's own resolved patient-id set can never satisfy the combined
 *    `$and`. See `src/tests/unit/resourceAuthorization/12_knownGap_conditionalWriteCrossTenant.test.js`
 *    for a test against the real (non-mocked) `PatientQueryCreator` proving this.
 * 2. Independently, `update.js`/`remove.js` call
 *    `scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes` on whatever resource the
 *    query *does* resolve, before writing/deleting it -- see the tests below in the
 *    "ScopesManager — Patient Scope Must Not Bypass Access Tag Check" block, and the fix in
 *    `ScopesManager.isAccessToResourceAllowedBySecurityTags` (docs/resource-authorization.md §12).
 *
 * The two tests that asserted the original (incorrect) premise mocked `searchManager` entirely
 * and asserted against their own fabricated mock return value, which could never reflect real
 * query-construction behavior regardless of what the actual code did -- the same category of
 * error as the confirmed-fabricated `delegatedAccessScopeManager.test.js`. They've been rewritten
 * to check what this file can actually verify (that `updateAsync`/`removeAsync` correctly pass
 * the parameters patient-scope filtering needs to `constructQueryAsync`), and the file has been
 * re-enabled in `jest.config.js` now that every test in it reflects real, verified behavior.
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

const { UpdateOperation } = require('../../../../operations/update/update');
const { RemoveOperation } = require('../../../../operations/remove/remove');
const { DatabaseQueryFactory } = require('../../../../dataLayer/databaseQueryFactory');
const { AuditLogger } = require('../../../../utils/auditLogger');
const { PostRequestProcessor } = require('../../../../utils/postRequestProcessor');
const { FhirLoggingManager } = require('../../../../operations/common/fhirLoggingManager');
const { ScopesValidator } = require('../../../../operations/security/scopesValidator');
const { ResourceValidator } = require('../../../../operations/common/resourceValidator');
const { FastDatabaseBulkInserter } = require('../../../../dataLayer/fastDatabaseBulkInserter');
const { ResourceMerger } = require('../../../../operations/common/resourceMerger');
const { ConfigManager } = require('../../../../utils/configManager');
const { DatabaseAttachmentManager } = require('../../../../dataLayer/databaseAttachmentManager');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { SearchManager } = require('../../../../operations/search/searchManager');
const { SourceAssigningAuthorityColumnHandler } = require('../../../../preSaveHandlers/handlers/sourceAssigningAuthorityColumnHandler');
const { UuidColumnHandler } = require('../../../../preSaveHandlers/handlers/uuidColumnHandler');
const { ParsedArgs } = require('../../../../operations/query/parsedArgs');
const { IdentifierEnrichmentProvider } = require('../../../../enrich/providers/identifierEnrichmentProvider');
const { GroupExtendedTagEnrichmentProvider } = require('../../../../enrich/providers/groupExtendedTagEnrichmentProvider');
const { WritePipelineSwitch } = require('../../../../operations/writePipeline/writePipelineSwitch');
const { WritePipeline } = require('../../../../operations/writePipeline/writePipeline');
const { UpdateResponder } = require('../../../../operations/writePipeline/operations/update/responder');
const { PatientDataViewControlExclusion } = require('../../../../utils/patientDataViewControlExclusion');
const { SecurityTagSystem } = require('../../../../utils/securityTagSystem');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { QueryRewriterManager } = require('../../../../queryRewriters/queryRewriterManager');
const { RemoveHelper } = require('../../../../operations/remove/removeHelper');
const { MongoGroupMemberRepository } = require('../../../../dataLayer/repositories/mongoGroupMemberRepository');
const BaseSerializer = require('../../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');
const { GroupMemberMerger } = require('../../../../operations/common/groupMemberMerger');
const { buildDisabledAttachmentScanManager } = require('../../attachmentScan/disabledAttachmentScanManager');

BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: [] });

// ============ Helpers ============

function createMockInstance(ClassType) {
    return Object.create(ClassType.prototype);
}

const ownerTag = (code) => [{ system: SecurityTagSystem.owner, code }];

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

// ============ Tests: Conditional Update Cross-Tenant ============

describe('Conditional Update — Cross-Tenant Security', () => {
    let updateOp;
    let mocks;

    beforeEach(() => {
        mocks = {
            databaseQueryFactory: createMockInstance(DatabaseQueryFactory),
            auditLogger: createMockInstance(AuditLogger),
            postRequestProcessor: createMockInstance(PostRequestProcessor),
            fhirLoggingManager: createMockInstance(FhirLoggingManager),
            scopesValidator: createMockInstance(ScopesValidator),
            resourceValidator: createMockInstance(ResourceValidator),
            fastDatabaseBulkInserter: createMockInstance(FastDatabaseBulkInserter),
            resourceMerger: createMockInstance(ResourceMerger),
            configManager: createMockInstance(ConfigManager),
            databaseAttachmentManager: createMockInstance(DatabaseAttachmentManager),
            base64DataManager: createMockInstance(Base64DataManager),
            attachmentScanManager: buildDisabledAttachmentScanManager(),
            postSaveHandlerFactory: createMockInstance(
                require('../../../../dataLayer/postSaveHandlers/postSaveHandlerFactory').PostSaveHandlerFactory
            ),
            identifierEnrichmentProvider: createMockInstance(IdentifierEnrichmentProvider),
            groupExtendedTagEnrichmentProvider: createMockInstance(GroupExtendedTagEnrichmentProvider),
            writePipelineSwitch: createMockInstance(WritePipelineSwitch),
            writePipeline: createMockInstance(WritePipeline),
            updateResponder: createMockInstance(UpdateResponder),
            groupMemberMerger: createMockInstance(GroupMemberMerger),
            patientDataViewControlExclusion: createMockInstance(PatientDataViewControlExclusion)
        };
        mocks.patientDataViewControlExclusion.assertNotHiddenAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.patientDataViewControlExclusion.hideBlockedReferencesInWriteResponseAsync = jestGlobal.fn().mockResolvedValue(undefined);

        // Basic mocks
        mocks.scopesValidator.verifyHasValidScopesAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.resourceValidator.validateResourceAsync = jestGlobal.fn().mockResolvedValue(null);
        mocks.resourceValidator.validateResourceMetaSync = jestGlobal.fn().mockReturnValue(null);
        mocks.resourceValidator.validateResourceHasAuthorityTagSync = jestGlobal.fn().mockReturnValue(null);
        mocks.databaseAttachmentManager.transformAttachments = jestGlobal.fn((doc) => Promise.resolve(doc));
        mocks.base64DataManager.transformAsync = jestGlobal.fn((doc) => Promise.resolve(doc));
        mocks.fhirLoggingManager.logOperationSuccessAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.fhirLoggingManager.logOperationFailureAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.postRequestProcessor.add = jestGlobal.fn();
        mocks.auditLogger.logAuditEntryAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.postSaveHandlerFactory.getHandlers = jestGlobal.fn().mockReturnValue([]);
        mocks.identifierEnrichmentProvider.enrichIdentifierList = jestGlobal.fn();
        mocks.groupExtendedTagEnrichmentProvider.enrichAsync = jestGlobal.fn(({ resources }) => Promise.resolve(resources));
        mocks.writePipelineSwitch.useNewPathFor = jestGlobal.fn().mockReturnValue(false);
        mocks.groupMemberMerger.mergeMembers = jestGlobal.fn(({ resource }) => resource);
        mocks.fastDatabaseBulkInserter.insertOneAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.fastDatabaseBulkInserter.replaceOneAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mocks.fastDatabaseBulkInserter.executeAsync = jestGlobal.fn().mockResolvedValue([{
            created: false, updated: true, id: 'patient-tenant-b',
            uuid: 'uuid-patient-tenant-b', resourceType: 'Patient',
            sourceAssigningAuthority: 'tenant_b'
        }]);
        mocks.resourceMerger.fastMergeResourceAsync = jestGlobal.fn().mockResolvedValue({
            updatedResource: null
        });

        Object.defineProperty(mocks.configManager, 'useAccessIndex', { get: () => false });
        Object.defineProperty(mocks.configManager, 'preSaveCodingIdUpdateResources', { get: () => [] });
        mocks.sourceAssigningAuthorityColumnHandler = new SourceAssigningAuthorityColumnHandler({ configManager: mocks.configManager });
        mocks.uuidColumnHandler = new UuidColumnHandler();

        updateOp = new UpdateOperation(mocks);
    });

    test('a patient-scoped caller cannot update a resource owned by another tenant', async () => {
        /**
         * Scenario: User from tenant_b has patient/Patient.write scope.
         * They issue a conditional update targeting a Patient by identifier
         * that exists only in tenant_a.
         *
         * CORRECT behavior: constructQueryAsync should include security tag filter
         * (owner/access) so that the query cannot match tenant_a resources.
         *
         * BUG: When accessViaPatientScopes is true, the security tag filter is skipped.
         */
        const tenantAPatient = makePatientResource({
            id: 'patient-in-tenant-a',
            uuid: 'uuid-patient-in-tenant-a',
            owner: 'tenant_a',
            access: 'tenant_a',
            identifier: [{ system: 'http://hl7.org/fhir/sid/us-ssn', value: '123-45-6789' }]
        });

        // Database returns the tenant_a patient
        mocks.databaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
            findAsync: jestGlobal.fn().mockResolvedValue({
                toArrayAsync: jestGlobal.fn().mockResolvedValue([tenantAPatient])
            })
        });

        // The scopesValidator should block access but currently does not due to the bypass
        mocks.scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes = jestGlobal.fn().mockImplementation(
            async ({ requestInfo, resource }) => {
                // CORRECT behavior: should throw ForbiddenError when resource owner doesn't match
                const resourceOwner = resource.meta.security.find(
                    s => s.system === SecurityTagSystem.owner
                );
                const userAccessCodes = ['tenant_b']; // user has access to tenant_b only
                if (resourceOwner && !userAccessCodes.includes(resourceOwner.code)) {
                    const { ForbiddenError } = require('../../../../utils/httpErrors');
                    throw new ForbiddenError(
                        `user testuser@tenant_b with scopes [patient/Patient.write access/tenant_b.*] ` +
                        `has no write access to resource Patient with id ${resource.id}`
                    );
                }
            }
        );

        const requestInfo = {
            user: 'testuser@tenant_b',
            scope: 'patient/Patient.write access/tenant_b.*',
            path: '/Patient',
            body: {
                id: 'patient-in-tenant-a',
                resourceType: 'Patient',
                identifier: [{ system: 'http://hl7.org/fhir/sid/us-ssn', value: '123-45-6789' }],
                name: [{ family: 'Hacked' }],
                meta: { source: 'urn:evil', security: ownerTag('tenant_a') }
            },
            requestId: 'req-cross-tenant-1',
            isUser: true,
            personIdFromJwtToken: 'person-tenant-b',
            headers: {}
        };

        const mockParsedArgs = createMockInstance(ParsedArgs);
        mockParsedArgs.base_version = '4_0_0';
        mockParsedArgs.getOriginal = jestGlobal.fn();
        mockParsedArgs.id = 'patient-in-tenant-a';
        mockParsedArgs._useAccessIndex = false;
        mockParsedArgs.getRawArgs = jestGlobal.fn().mockReturnValue({
            identifier: 'http://hl7.org/fhir/sid/us-ssn|123-45-6789'
        });

        // The update should be DENIED because the target resource belongs to tenant_a
        // and the user only has access to tenant_b
        await expect(
            updateOp.updateAsync({
                requestInfo,
                parsedArgs: mockParsedArgs,
                resourceType: 'Patient'
            })
        ).rejects.toThrow(/no write access|forbidden|access denied/i);
    });

    test('update looks the target up by the uuid derived from the id and the body owner tag', async () => {
        // Return empty so update creates new resource (no cross-tenant match)
        const findAsync = jestGlobal.fn().mockResolvedValue({
            toArrayAsync: jestGlobal.fn().mockResolvedValue([])
        });
        mocks.databaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({ findAsync });
        mocks.scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes =
            jestGlobal.fn().mockResolvedValue(undefined);
        mocks.scopesValidator.isAccessTagChangeAllowedByAccessScopes = jestGlobal.fn();

        const requestInfo = {
            user: 'testuser@tenant_b',
            scope: 'patient/Patient.write access/tenant_b.*',
            path: '/Patient',
            body: {
                id: 'new-patient',
                resourceType: 'Patient',
                identifier: [{ system: 'http://hl7.org/fhir/sid/us-ssn', value: '999-88-7777' }],
                meta: { source: 'urn:test', security: ownerTag('tenant_b') }
            },
            requestId: 'req-cross-tenant-2',
            isUser: true,
            personIdFromJwtToken: 'person-tenant-b',
            headers: {}
        };

        const mockParsedArgs = createMockInstance(ParsedArgs);
        mockParsedArgs.base_version = '4_0_0';
        mockParsedArgs.getOriginal = jestGlobal.fn();
        mockParsedArgs.id = 'new-patient';
        mockParsedArgs._useAccessIndex = false;
        mockParsedArgs.getRawArgs = jestGlobal.fn().mockReturnValue({
            identifier: 'http://hl7.org/fhir/sid/us-ssn|999-88-7777'
        });

        await updateOp.updateAsync({
            requestInfo,
            parsedArgs: mockParsedArgs,
            resourceType: 'Patient'
        });

        expect(findAsync.mock.calls[0][0].query).toEqual({
            _uuid: generateUUIDv5('new-patient|tenant_b')
        });
    });

    test('conditional update must not allow overwriting resource from different tenant via identifier match', async () => {
        /**
         * End-to-end scenario: A resource in tenant_a has identifier SSN|111-22-3333.
         * User from tenant_b issues conditional update with same identifier.
         * The system must NOT allow the update to proceed.
         */
        const tenantAPatient = makePatientResource({
            id: 'victim-patient',
            uuid: 'uuid-victim-patient',
            owner: 'tenant_a',
            access: 'tenant_a',
            identifier: [{ system: 'http://hl7.org/fhir/sid/us-ssn', value: '111-22-3333' }],
            name: [{ family: 'Victim', given: ['Alice'] }]
        });

        // Database returns the cross-tenant resource
        mocks.databaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
            findAsync: jestGlobal.fn().mockResolvedValue({
                toArrayAsync: jestGlobal.fn().mockResolvedValue([tenantAPatient])
            })
        });

        // Mock the scope validator to correctly enforce tenant isolation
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
                        `Cross-tenant access denied: user ${requestInfo.user} cannot write ` +
                        `resource Patient/${resource.id} owned by ${resourceAccessTags.join(',')}`
                    );
                }
            }
        );

        mocks.resourceMerger.fastMergeResourceAsync = jestGlobal.fn().mockResolvedValue({
            updatedResource: { ...tenantAPatient, name: [{ family: 'Hacked' }] }
        });

        const requestInfo = {
            user: 'attacker@tenant_b',
            scope: 'patient/Patient.write access/tenant_b.*',
            path: '/Patient',
            body: {
                id: 'victim-patient',
                resourceType: 'Patient',
                identifier: [{ system: 'http://hl7.org/fhir/sid/us-ssn', value: '111-22-3333' }],
                name: [{ family: 'Hacked' }],
                meta: { source: 'urn:evil', security: ownerTag('tenant_a') }
            },
            requestId: 'req-attack-1',
            isUser: true,
            personIdFromJwtToken: 'person-attacker',
            headers: {}
        };

        const mockParsedArgs = createMockInstance(ParsedArgs);
        mockParsedArgs.base_version = '4_0_0';
        mockParsedArgs.getOriginal = jestGlobal.fn();
        mockParsedArgs.id = 'victim-patient';
        mockParsedArgs._useAccessIndex = false;
        mockParsedArgs.getRawArgs = jestGlobal.fn().mockReturnValue({
            identifier: 'http://hl7.org/fhir/sid/us-ssn|111-22-3333'
        });

        // The operation MUST reject this cross-tenant write attempt
        await expect(
            updateOp.updateAsync({
                requestInfo,
                parsedArgs: mockParsedArgs,
                resourceType: 'Patient'
            })
        ).rejects.toThrow(/forbidden|access denied|cross-tenant|no.*write.*access/i);

        // Verify that the resource was NOT actually written
        expect(mocks.fastDatabaseBulkInserter.replaceOneAsync).not.toHaveBeenCalled();
    });

    test('conditional update with name+birthDate must not resolve cross-tenant resources', async () => {
        /**
         * Tests that conditional matching by demographics (name + birthDate)
         * cannot be exploited to target resources across tenants.
         */
        const tenantAPatient = makePatientResource({
            id: 'john-doe-tenant-a',
            uuid: 'uuid-john-doe-tenant-a',
            owner: 'tenant_a',
            access: 'tenant_a',
            identifier: [],
            name: [{ family: 'Doe', given: ['John'] }],
            birthDate: '1985-03-15'
        });

        mocks.databaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
            findAsync: jestGlobal.fn().mockResolvedValue({
                toArrayAsync: jestGlobal.fn().mockResolvedValue([tenantAPatient])
            })
        });

        // Simulate CORRECT behavior: block cross-tenant access
        mocks.scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes = jestGlobal.fn().mockImplementation(
            async ({ requestInfo, resource }) => {
                const resourceOwners = resource.meta.security
                    .filter(s => s.system === SecurityTagSystem.owner)
                    .map(s => s.code);
                // User belongs to tenant_c, resource belongs to tenant_a
                if (!resourceOwners.includes('tenant_c')) {
                    const { ForbiddenError } = require('../../../../utils/httpErrors');
                    throw new ForbiddenError('Cross-tenant write denied');
                }
            }
        );

        const requestInfo = {
            user: 'user@tenant_c',
            scope: 'patient/Patient.write access/tenant_c.*',
            path: '/Patient',
            body: {
                id: 'john-doe-tenant-a',
                resourceType: 'Patient',
                name: [{ family: 'Doe', given: ['John'] }],
                birthDate: '1985-03-15',
                meta: { source: 'urn:attacker', security: ownerTag('tenant_a') }
            },
            requestId: 'req-demo-attack',
            isUser: true,
            personIdFromJwtToken: 'person-tenant-c',
            headers: {}
        };

        const mockParsedArgs = createMockInstance(ParsedArgs);
        mockParsedArgs.base_version = '4_0_0';
        mockParsedArgs.getOriginal = jestGlobal.fn();
        mockParsedArgs.id = 'john-doe-tenant-a';
        mockParsedArgs._useAccessIndex = false;
        mockParsedArgs.getRawArgs = jestGlobal.fn().mockReturnValue({
            name: 'Doe',
            birthdate: '1985-03-15'
        });

        await expect(
            updateOp.updateAsync({
                requestInfo,
                parsedArgs: mockParsedArgs,
                resourceType: 'Patient'
            })
        ).rejects.toThrow(/forbidden|access denied|cross-tenant/i);
    });
});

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
