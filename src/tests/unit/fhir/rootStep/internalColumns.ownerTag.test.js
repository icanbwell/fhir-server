'use strict';

const { describe, test, expect, jest: jestObj, beforeEach } = require('@jest/globals');

jestObj.mock('../../../../utils/uid.util', () => ({
    generateUUIDv5: jestObj.fn((name) => `uuid5-for-${name}`)
}));

const { addOwnerTag } = require('../../../../fhir/rootStep/internalColumns');
const { SecurityTagSystem } = require('../../../../utils/securityTagSystem');
const { generateUUIDv5 } = require('../../../../utils/uid.util');

const CONFIGURED = ['Observation', 'Patient'];

const run = (resource) => {
    addOwnerTag({ resource, configManager: { preSaveCodingIdUpdateResources: CONFIGURED } });
    return resource;
};

const buildOwnerTag = (resourceType, code, codingIdResourceTypes = CONFIGURED) => {
    const resource = {
        resourceType,
        meta: { security: [{ system: SecurityTagSystem.access, code }] }
    };
    addOwnerTag({ resource, configManager: { preSaveCodingIdUpdateResources: codingIdResourceTypes } });
    return resource.meta.security[1];
};

describe('addOwnerTag', () => {
    beforeEach(() => {
        jestObj.clearAllMocks();
    });

    describe('run - adds owner tag from access code', () => {
        test('adds owner tag from first access code when owner is missing', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SecurityTagSystem.access, code: 'tenant_a' }
                    ]
                }
            };

            const result = run(resource);

            const ownerTags = result.meta.security.filter(
                s => s.system === SecurityTagSystem.owner
            );
            expect(ownerTags).toHaveLength(1);
            expect(ownerTags[0].code).toBe('tenant_a');
        });

        test('adds an owner tag with a generated id for a configured resource type', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SecurityTagSystem.access, code: 'tenant_x' }
                    ]
                }
            };

            const result = run(resource);

            const ownerTag = result.meta.security.find(
                s => s.system === SecurityTagSystem.owner
            );
            expect(ownerTag.id).toBe(`uuid5-for-${SecurityTagSystem.owner}|tenant_x`);
            expect(ownerTag.code).toBe('tenant_x');
        });

        test('plain object owner tag has no id for unconfigured resource type', () => {
            const resource = {
                resourceType: 'Encounter',
                meta: {
                    security: [
                        { system: SecurityTagSystem.access, code: 'org_y' }
                    ]
                }
            };

            const result = run(resource);

            const ownerTag = result.meta.security.find(
                s => s.system === SecurityTagSystem.owner
            );
            expect(ownerTag.id).toBeUndefined();
            expect(ownerTag.code).toBe('org_y');
        });

        test('uses first access code when multiple access codes exist', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SecurityTagSystem.access, code: 'tenant_a' },
                        { system: SecurityTagSystem.access, code: 'tenant_b' }
                    ]
                }
            };

            const result = run(resource);

            const ownerTags = result.meta.security.filter(
                s => s.system === SecurityTagSystem.owner
            );
            expect(ownerTags).toHaveLength(1);
            expect(ownerTags[0].code).toBe('tenant_a');
        });

        test('different tag order produces different owner (first access code wins)', () => {
            const resourceBA = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SecurityTagSystem.access, code: 'tenant_b' },
                        { system: SecurityTagSystem.access, code: 'tenant_a' }
                    ]
                }
            };

            const resultBA = run(resourceBA);

            const ownerBA = resultBA.meta.security.find(
                s => s.system === SecurityTagSystem.owner
            );
            expect(ownerBA.code).toBe('tenant_b');
        });
    });

    describe('run - existing owner is NOT overwritten', () => {
        test('preserves existing owner even if access codes differ', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'original_owner' },
                        { system: SecurityTagSystem.access, code: 'different_tenant' }
                    ]
                }
            };

            const result = run(resource);

            const ownerTags = result.meta.security.filter(
                s => s.system === SecurityTagSystem.owner
            );
            expect(ownerTags).toHaveLength(1);
            expect(ownerTags[0].code).toBe('original_owner');
        });

        test('does not add a second owner when one already exists', () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'existing_owner' },
                        { system: SecurityTagSystem.access, code: 'access_a' },
                        { system: SecurityTagSystem.access, code: 'access_b' }
                    ]
                }
            };

            const result = run(resource);

            const ownerTags = result.meta.security.filter(
                s => s.system === SecurityTagSystem.owner
            );
            expect(ownerTags).toHaveLength(1);
            expect(ownerTags[0].code).toBe('existing_owner');
        });

        test('preserves multiple existing owner tags without adding new ones', () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'owner_1' },
                        { system: SecurityTagSystem.owner, code: 'owner_2' },
                        { system: SecurityTagSystem.access, code: 'access_a' }
                    ]
                }
            };

            const result = run(resource);

            const ownerTags = result.meta.security.filter(
                s => s.system === SecurityTagSystem.owner
            );
            expect(ownerTags).toHaveLength(2);
        });
    });

    describe('run - no access codes', () => {
        test('does not add owner when there are no access codes', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SecurityTagSystem.vendor, code: 'some_vendor' }
                    ]
                }
            };

            const result = run(resource);

            const ownerTags = result.meta.security.filter(
                s => s.system === SecurityTagSystem.owner
            );
            expect(ownerTags).toHaveLength(0);
        });

        test('does not add owner when security array is empty', () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = run(resource);

            expect(result.meta.security).toHaveLength(0);
        });
    });

    describe('run - null/undefined meta.security', () => {
        test('returns resource unchanged when meta is undefined', () => {
            const resource = { resourceType: 'Patient' };

            const result = run(resource);

            expect(result).toBe(resource);
            expect(result.meta).toBeUndefined();
        });

        test('returns resource unchanged when meta.security is null', () => {
            const resource = { resourceType: 'Patient', meta: { security: null } };

            const result = run(resource);

            expect(result).toBe(resource);
            expect(result.meta.security).toBeNull();
        });

        test('returns resource unchanged when meta.security is undefined', () => {
            const resource = { resourceType: 'Patient', meta: {} };

            const result = run(resource);

            expect(result).toBe(resource);
            expect(result.meta.security).toBeUndefined();
        });

        test('returns resource unchanged when meta is null', () => {
            const resource = { resourceType: 'Patient', meta: null };

            const result = run(resource);

            expect(result).toBe(resource);
        });
    });

    describe('run - return value', () => {
        test('returns the same resource reference (same object)', () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.access, code: 'tenant_a' }
                    ]
                }
            };

            const result = run(resource);

            expect(result).toBe(resource);
        });
    });

    describe('the added tag', () => {
        test('generates ID for configured resource types', () => {
            const tag = buildOwnerTag('Observation', 'my_org');

            expect(tag.system).toBe(SecurityTagSystem.owner);
            expect(tag.code).toBe('my_org');
            expect(tag.id).toBe(`uuid5-for-${SecurityTagSystem.owner}|my_org`);
            expect(generateUUIDv5).toHaveBeenCalledWith(
                `${SecurityTagSystem.owner}|my_org`
            );
        });

        test('generates ID when Resource is in configured list', () => {
            const tag = buildOwnerTag('AnyType', 'some_code', ['Resource']);

            expect(tag.id).toBe(`uuid5-for-${SecurityTagSystem.owner}|some_code`);
        });

        test('does NOT generate ID for unconfigured resource types', () => {
            const tag = buildOwnerTag('Encounter', 'org_x');

            expect(tag.system).toBe(SecurityTagSystem.owner);
            expect(tag.code).toBe('org_x');
            expect(tag.id).toBeUndefined();
            expect(generateUUIDv5).not.toHaveBeenCalled();
        });

        test('produces same ID for same input (deterministic)', () => {
            const tag1 = buildOwnerTag('Patient', 'tenant_a');
            const tag2 = buildOwnerTag('Patient', 'tenant_a');

            expect(tag1.id).toBe(tag2.id);
        });

        test('produces different IDs for different codes', () => {
            const tag1 = buildOwnerTag('Patient', 'tenant_a');
            const tag2 = buildOwnerTag('Patient', 'tenant_b');

            expect(tag1.id).not.toBe(tag2.id);
        });

        test('tag has correct structure with id', () => {
            const tag = buildOwnerTag('Patient', 'my_tenant');

            expect(Object.keys(tag).sort()).toEqual(['code', 'id', 'system']);
        });

        test('tag has correct structure without id', () => {
            const tag = buildOwnerTag('Encounter', 'my_tenant');

            expect(Object.keys(tag).sort()).toEqual(['code', 'system']);
        });
    });

    test.each([
        ['a null entry after the owner tag', [{ system: SecurityTagSystem.owner, code: 'tenant_a' }, null]],
        ['security that is not an array', {}]
    ])('throws a TypeError for %s', (_name, security) => {
        expect(() => run({ resourceType: 'Patient', meta: { security } })).toThrow(TypeError);
    });
});
