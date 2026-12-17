/**
 * Unit tests for MergeManager
 */
const { describe, test, expect, beforeAll, beforeEach, afterAll } = require('@jest/globals');
const { MergeManager } = require('../../../../operations/merge/mergeManager');
const { ConfigManager } = require('../../../../utils/configManager');
const BaseSerializer = require('../../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');

describe('MergeManager', () => {
    let mergeManager;

    beforeAll(() => {
        BaseSerializer.setConfigManager(new ConfigManager());
    });

    afterAll(() => {
        BaseSerializer.setConfigManager(null);
    });

    beforeEach(() => {
        mergeManager = new MergeManager();
    });

    describe('mergeDuplicateResourceEntries', () => {
        test('returns non-array input as-is', () => {
            const result = mergeManager.mergeDuplicateResourceEntries('not-an-array');
            expect(result).toBe('not-an-array');
        });

        test('returns single item array unchanged', () => {
            const resources = [{ id: '1', resourceType: 'Patient', meta: { security: [] } }];
            const result = mergeManager.mergeDuplicateResourceEntries(resources);
            expect(result).toHaveLength(1);
            expect(result[0].id).toBe('1');
        });

        test('handles empty array', () => {
            const result = mergeManager.mergeDuplicateResourceEntries([]);
            expect(result).toHaveLength(0);
        });

        test('handles array with >1 non-duplicate items', () => {
            const resources = [
                { id: '1', resourceType: 'Patient', meta: { security: [] } },
                { id: '2', resourceType: 'Patient', meta: { security: [] } }
            ];
            const result = mergeManager.mergeDuplicateResourceEntries(resources);
            expect(result).toHaveLength(2);
        });

        test('combines entries that name the same resource into one with the fields of both', () => {
            const resources = [
                { id: '1', resourceType: 'Patient', gender: 'male' },
                { id: '1', resourceType: 'Patient', birthDate: '2000-01-01' },
                { id: '2', resourceType: 'Patient' }
            ];

            const result = mergeManager.mergeDuplicateResourceEntries(resources);

            expect(result).toHaveLength(2);
            const combined = result.find((resource) => resource.id === '1');
            expect(combined.gender).toBe('male');
            expect(combined.birthDate).toBe('2000-01-01');
        });

        test('keeps entries with the same id and different owners apart', () => {
            const withOwner = (code) => ({
                id: '1',
                resourceType: 'Patient',
                meta: { security: [{ system: 'https://www.icanbwell.com/owner', code }] }
            });

            const result = mergeManager.mergeDuplicateResourceEntries([withOwner('tenanta'), withOwner('tenantb')]);

            expect(result).toHaveLength(2);
        });
    });

    describe('createMergeError', () => {
        test('creates error with correct fields', () => {
            const resource = { id: 'p1', _uuid: 'uuid-p1', _sourceAssigningAuthority: 'test' };
            const result = mergeManager.createMergeError(
                resource, 'Patient', 'test error', 'Patient/p1'
            );
            expect(result).toBeDefined();
            expect(result.id).toBe('p1');
            expect(result.created).toBe(false);
            expect(result.updated).toBe(false);
        });

        test('keeps the resource in the OperationOutcome diagnostics text since this is returned in the API response', () => {
            const base64Payload = 'A'.repeat(5000);
            const resource = {
                id: 'b1', _uuid: 'uuid-b1', resourceType: 'Binary', data: base64Payload
            };
            const result = mergeManager.createMergeError(
                resource, 'Binary', 'resource is missing id', 'Binary/b1'
            );

            expect(result.operationOutcome.issue[0].details.text).toContain(base64Payload);
        });
    });
});
