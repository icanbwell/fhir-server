'use strict';

const { describe, test, expect, jest: jestObj, beforeEach } = require('@jest/globals');

jestObj.mock('../../../../utils/uid.util', () => ({
    isUuid: jestObj.fn((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)),
    generateUUIDv5: jestObj.fn((input) => `uuidv5-${input}`),
    generateUUID: jestObj.fn(() => 'generated-uuid-4')
}));

jestObj.mock('../../../../utils/assertType', () => ({
    assertIsValid: jestObj.fn((val, msg) => { if (!val) throw new Error(msg); })
}));

const { setUuidColumn, setInternalColumns } = require('../../../../fhir/rootStep/internalColumns');
const { IdentifierSystem } = require('../../../../utils/identifierSystem');
const { isUuid, generateUUIDv5, generateUUID } = require('../../../../utils/uid.util');

const run = (resource) => {
    setUuidColumn(resource);
    return resource;
};

const runAll = (resource) => {
    setInternalColumns({ resource });
    return resource;
};

describe('setUuidColumn', () => {
    beforeEach(() => {
        jestObj.clearAllMocks();
    });

    describe('run - UUID id', () => {
        test('sets _uuid to id when id is a valid UUID', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient'
            };
            const result = run(resource);
            expect(result._uuid).toBe('a1b2c3d4-e5f6-7890-abcd-ef1234567890');
        });

        test('uses isUuid to check the id', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient'
            };
            run(resource);
            expect(isUuid).toHaveBeenCalledWith('a1b2c3d4-e5f6-7890-abcd-ef1234567890');
        });

        test('does not call generateUUID or generateUUIDv5 when id is UUID', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient'
            };
            run(resource);
            expect(generateUUID).not.toHaveBeenCalled();
            expect(generateUUIDv5).not.toHaveBeenCalled();
        });

        test('handles uppercase UUID', () => {
            const resource = {
                id: 'A1B2C3D4-E5F6-7890-ABCD-EF1234567890',
                resourceType: 'Patient'
            };
            const result = run(resource);
            expect(result._uuid).toBe('A1B2C3D4-E5F6-7890-ABCD-EF1234567890');
        });
    });

    describe('run - empty/null/undefined id', () => {
        test('generates UUID v4 when id is empty string', () => {
            const resource = { id: '', resourceType: 'Patient' };
            const result = run(resource);
            expect(result._uuid).toBe('generated-uuid-4');
            expect(generateUUID).toHaveBeenCalledTimes(1);
        });

        test('generates UUID v4 when id is null', () => {
            const resource = { id: null, resourceType: 'Patient' };
            const result = run(resource);
            expect(result._uuid).toBe('generated-uuid-4');
            expect(generateUUID).toHaveBeenCalledTimes(1);
        });

        test('generates UUID v4 when id is undefined', () => {
            const resource = { id: undefined, resourceType: 'Patient' };
            const result = run(resource);
            expect(result._uuid).toBe('generated-uuid-4');
            expect(generateUUID).toHaveBeenCalledTimes(1);
        });

        test('generates UUID v4 when id property does not exist', () => {
            const resource = { resourceType: 'Patient' };
            const result = run(resource);
            expect(result._uuid).toBe('generated-uuid-4');
        });
    });

    describe('run - non-UUID id with sourceAssigningAuthority', () => {
        test('generates UUID v5 from id|sourceAssigningAuthority', () => {
            const resource = {
                id: 'my-patient-id',
                resourceType: 'Patient',
                _sourceAssigningAuthority: 'bwell'
            };
            const result = run(resource);
            expect(result._uuid).toBe('uuidv5-my-patient-id|bwell');
            expect(generateUUIDv5).toHaveBeenCalledWith('my-patient-id|bwell');
        });

        test('passes correct concatenated string to generateUUIDv5', () => {
            const resource = {
                id: 'patient-123',
                resourceType: 'Patient',
                _sourceAssigningAuthority: 'hospital-system'
            };
            run(resource);
            expect(generateUUIDv5).toHaveBeenCalledWith('patient-123|hospital-system');
        });

        test('throws when sourceAssigningAuthority is null', () => {
            const resource = {
                id: 'my-patient-id',
                resourceType: 'Patient',
                _sourceAssigningAuthority: null
            };
            expect(() => run(resource)).toThrow(/sourceAssigningAuthority is null for Patient\/my-patient-id/);
        });

        test('throws when sourceAssigningAuthority is undefined', () => {
            const resource = {
                id: 'my-patient-id',
                resourceType: 'Patient',
                _sourceAssigningAuthority: undefined
            };
            expect(() => run(resource)).toThrow(/sourceAssigningAuthority is null/);
        });

        test('throws when sourceAssigningAuthority is empty string (falsy)', () => {
            const resource = {
                id: 'my-patient-id',
                resourceType: 'Patient',
                _sourceAssigningAuthority: ''
            };
            expect(() => run(resource)).toThrow(/sourceAssigningAuthority is null/);
        });

        test('error message includes resourceType and id', () => {
            const resource = {
                id: 'observation-456',
                resourceType: 'Observation',
                _sourceAssigningAuthority: null
            };
            expect(() => run(resource)).toThrow('sourceAssigningAuthority is null for Observation/observation-456');
        });
    });

    describe('setInternalColumns - uuid identifier filtering', () => {
        test('removes uuid system identifiers from identifier array', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient',
                identifier: [
                    { system: IdentifierSystem.uuid, value: 'old-uuid' },
                    { system: 'http://hospital.org/mrn', value: '12345' }
                ]
            };
            const result = runAll(resource);
            expect(result.identifier).toHaveLength(1);
            expect(result.identifier[0].system).toBe('http://hospital.org/mrn');
        });

        test('removes multiple uuid system identifiers', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient',
                identifier: [
                    { system: IdentifierSystem.uuid, value: 'uuid-1' },
                    { system: IdentifierSystem.uuid, value: 'uuid-2' },
                    { system: 'http://hospital.org/mrn', value: '12345' }
                ]
            };
            const result = runAll(resource);
            expect(result.identifier).toHaveLength(1);
            expect(result.identifier[0].value).toBe('12345');
        });

        test('deletes identifier property when all identifiers are uuid system and resource is plain object', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient',
                identifier: [
                    { system: IdentifierSystem.uuid, value: 'old-uuid' }
                ]
            };
            const result = runAll(resource);
            expect(result.identifier).toBeUndefined();
        });

        test('does not modify identifier when no uuid identifiers exist', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient',
                identifier: [
                    { system: 'http://hospital.org/mrn', value: '12345' },
                    { system: 'http://hospital.org/ssn', value: '999-99-9999' }
                ]
            };
            const result = runAll(resource);
            expect(result.identifier).toHaveLength(2);
        });

        test('handles resource without identifier property', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient'
            };
            const result = runAll(resource);
            expect(result.identifier).toBeUndefined();
        });

        test('handles identifier that is null (not array)', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient',
                identifier: null
            };
            const result = runAll(resource);
            expect(result.identifier).toBeNull();
        });

        test('handles identifier that is not an array (string)', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient',
                identifier: 'not-an-array'
            };
            const result = runAll(resource);
            expect(result.identifier).toBe('not-an-array');
        });

        test('empty identifier array is deleted', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient',
                identifier: []
            };
            const result = runAll(resource);
            expect(result.identifier).toBeUndefined();
        });
    });

    describe('run - return value', () => {
        test('returns the same resource reference', () => {
            const resource = {
                id: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
                resourceType: 'Patient'
            };
            const result = run(resource);
            expect(result).toBe(resource);
        });

        test('mutates and returns the resource (not a copy)', () => {
            const resource = {
                id: 'my-id',
                resourceType: 'Patient',
                _sourceAssigningAuthority: 'bwell'
            };
            const result = run(resource);
            expect(result._uuid).toBe('uuidv5-my-id|bwell');
            expect(resource._uuid).toBe('uuidv5-my-id|bwell');
        });
    });
});
