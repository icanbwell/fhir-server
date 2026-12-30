'use strict';

const { describe, test, expect } = require('@jest/globals');

const { setInternalColumns } = require('../../../../fhir/rootStep/internalColumns');
const { IdentifierSystem } = require('../../../../utils/identifierSystem');

const run = (resource) => {
    setInternalColumns({ resource: Object.assign(resource, { _sourceAssigningAuthority: 'tenant-a' }) });
    return resource;
};

describe('setInternalColumns - _sourceId', () => {
    describe('run - _sourceId assignment', () => {
        test('sets _sourceId from resource.id when _sourceId is missing', () => {
            const resource = {
                resourceType: 'Patient',
                id: 'patient-123'
            };

            const result = run(resource);

            expect(result._sourceId).toBe('patient-123');
        });

        test('preserves existing _sourceId when already set', () => {
            const resource = {
                resourceType: 'Patient',
                id: 'patient-123',
                _sourceId: 'original-source-id'
            };

            const result = run(resource);

            expect(result._sourceId).toBe('original-source-id');
        });

        test('SECURITY: _sourceId set from resource.id without tenant validation - cross-tenant collision', () => {
            const tenantAResource = {
                resourceType: 'Patient',
                id: 'shared-id',
                _sourceId: undefined
            };
            const tenantBResource = {
                resourceType: 'Patient',
                id: 'shared-id',
                _sourceId: undefined
            };

            const resultA = run(tenantAResource);
            const resultB = run(tenantBResource);

            expect(resultA._sourceId).toBe(resultB._sourceId);
        });
    });

    describe('run - sourceId identifier stripping', () => {
        test('removes sourceId identifiers from resource', () => {
            const resource = {
                resourceType: 'Patient',
                id: 'p1',
                _sourceId: 'existing',
                identifier: [
                    { system: IdentifierSystem.sourceId, value: 'old-source-id' },
                    { system: 'http://other-system', value: 'keep-this' }
                ]
            };

            const result = run(resource);

            expect(result.identifier).toHaveLength(1);
            expect(result.identifier[0].system).toBe('http://other-system');
        });

        test('removes the sourceId and uuid identifiers and keeps the others in order', () => {
            const resource = {
                resourceType: 'Patient',
                id: 'p1',
                identifier: [
                    { system: 'http://other-system', value: 'first' },
                    { system: IdentifierSystem.sourceId, value: 'p1' },
                    { system: IdentifierSystem.uuid, value: 'old-uuid' },
                    { system: 'http://other-system', value: 'second' }
                ]
            };

            const result = run(resource);

            expect(result.identifier.map(({ value }) => value)).toEqual(['first', 'second']);
        });

        test('deletes identifier array on plain objects when filtering leaves it empty', () => {
            const resource = {
                resourceType: 'Patient',
                id: 'p1',
                _sourceId: 'existing',
                identifier: [
                    { system: IdentifierSystem.sourceId, value: 'only-source-id' }
                ]
            };

            const result = run(resource);

            expect(result.identifier).toBeUndefined();
        });

        test('SECURITY: attacker can set _sourceId to collide with another tenants resource id', () => {
            const resource = {
                resourceType: 'Observation',
                id: 'obs-1',
                _sourceId: 'victim-tenant-resource-id'
            };

            const result = run(resource);

            expect(result._sourceId).toBe('victim-tenant-resource-id');
        });
    });

    describe('run - falsy _sourceId values', () => {
        test('empty string _sourceId is treated as falsy, gets overwritten with id', () => {
            const resource = {
                resourceType: 'Patient',
                id: 'patient-456',
                _sourceId: ''
            };

            const result = run(resource);

            expect(result._sourceId).toBe('patient-456');
        });

        test('null _sourceId gets overwritten with id', () => {
            const resource = {
                resourceType: 'Patient',
                id: 'patient-789',
                _sourceId: null
            };

            const result = run(resource);

            expect(result._sourceId).toBe('patient-789');
        });
    });
});
