'use strict';

const { describe, test, expect, jest: jestObj, beforeEach } = require('@jest/globals');

jestObj.mock('../../../../utils/uid.util', () => ({
    generateUUIDv5: jestObj.fn((input) => `uuidv5-${input}`)
}));

const { setSourceAssigningAuthority } = require('../../../../fhir/rootStep/internalColumns');
const { SecurityTagSystem } = require('../../../../utils/securityTagSystem');
const { generateUUIDv5 } = require('../../../../utils/uid.util');

const DEFAULT_CONFIGURED = ['Patient', 'Observation'];

const makeRun = (codingIdResourceTypes = DEFAULT_CONFIGURED) => (resource) => {
    setSourceAssigningAuthority({ resource, configManager: { preSaveCodingIdUpdateResources: codingIdResourceTypes } });
    return resource;
};

const buildTag = (resourceType, code, configured) => {
    const resource = { resourceType, meta: { security: [{ system: SecurityTagSystem.owner, code }] } };
    makeRun(configured)(resource);
    return resource.meta.security[1];
};

describe('setSourceAssigningAuthority', () => {
    beforeEach(() => {
        jestObj.clearAllMocks();
    });

    describe('run - extracts sourceAssigningAuthority tag', () => {
        test('extracts sourceAssigningAuthority from existing security tag', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'bwell' }
                    ]
                }
            };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBe('bwell');
        });

        test('uses first sourceAssigningAuthority when multiple exist', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'first' },
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'second' }
                    ]
                }
            };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBe('first');
        });

        test('deduplicates sourceAssigningAuthority codes', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'bwell' },
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'bwell' }
                    ]
                }
            };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBe('bwell');
        });

        test('does not add new security tag when sourceAssigningAuthority already exists', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'bwell' },
                        { system: SecurityTagSystem.owner, code: 'some_owner' }
                    ]
                }
            };
            run(resource);
            const saaTags = resource.meta.security.filter(
                s => s.system === SecurityTagSystem.sourceAssigningAuthority
            );
            expect(saaTags).toHaveLength(1);
        });
    });

    describe('run - falls back to owner tag', () => {
        test('falls back to owner tag when sourceAssigningAuthority tag is missing', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'org-abc' }
                    ]
                }
            };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBe('org-abc');
        });

        test('adds sourceAssigningAuthority security tag when falling back to owner (plain object)', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'org-abc' }
                    ]
                }
            };
            run(resource);
            const saaTags = resource.meta.security.filter(
                s => s.system === SecurityTagSystem.sourceAssigningAuthority
            );
            expect(saaTags).toHaveLength(1);
            expect(saaTags[0].code).toBe('org-abc');
        });

        test('adds a source assigning authority tag with an id for configured resource types', () => {
            const run = makeRun(['Patient']);
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'org-abc' }
                    ]
                }
            };
            run(resource);
            const saaTag = resource.meta.security.find(
                s => s.system === SecurityTagSystem.sourceAssigningAuthority
            );
            expect(saaTag.id).toBe(`uuidv5-${SecurityTagSystem.sourceAssigningAuthority}|org-abc`);
        });

        test('uses first owner code when multiple owners exist', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'first_owner' },
                        { system: SecurityTagSystem.owner, code: 'second_owner' }
                    ]
                }
            };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBe('first_owner');
        });

        test('deduplicates owner codes when falling back', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'org-abc' },
                        { system: SecurityTagSystem.owner, code: 'org-abc' }
                    ]
                }
            };
            run(resource);
            expect(resource._sourceAssigningAuthority).toBe('org-abc');
        });
    });

    describe('run - sets _sourceAssigningAuthority field', () => {
        test('sets _sourceAssigningAuthority when not previously set', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'bwell' }
                    ]
                }
            };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBe('bwell');
        });

        test('updates _sourceAssigningAuthority when it differs from tag value', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                _sourceAssigningAuthority: 'old_value',
                meta: {
                    security: [
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'new_value' }
                    ]
                }
            };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBe('new_value');
        });

        test('does not overwrite _sourceAssigningAuthority if already correct', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                _sourceAssigningAuthority: 'bwell',
                meta: {
                    security: [
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'bwell' }
                    ]
                }
            };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBe('bwell');
        });
    });

    describe('run - no applicable tags', () => {
        test('does nothing when meta is missing', () => {
            const run = makeRun();
            const resource = { resourceType: 'Patient' };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBeUndefined();
        });

        test('does nothing when meta is null', () => {
            const run = makeRun();
            const resource = { resourceType: 'Patient', meta: null };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBeUndefined();
        });

        test('does nothing when security array is empty', () => {
            const run = makeRun();
            const resource = { resourceType: 'Patient', meta: { security: [] } };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBeUndefined();
        });

        test('does nothing when security is null', () => {
            const run = makeRun();
            const resource = { resourceType: 'Patient', meta: { security: null } };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBeUndefined();
        });

        test('does nothing when no sourceAssigningAuthority or owner tags exist', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.access, code: 'tenant_a' },
                        { system: SecurityTagSystem.vendor, code: 'vendor_x' }
                    ]
                }
            };
            const result = run(resource);
            expect(result._sourceAssigningAuthority).toBeUndefined();
        });
    });

    describe('run - return value', () => {
        test('returns the same resource reference', () => {
            const run = makeRun();
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'bwell' }
                    ]
                }
            };
            const result = run(resource);
            expect(result).toBe(resource);
        });
    });

    describe('the added tag', () => {
        test('includes id for configured resource types', () => {
            const configured = ['Patient'];
            const tag = buildTag('Patient', 'bwell', configured);
            expect(tag.id).toBe(`uuidv5-${SecurityTagSystem.sourceAssigningAuthority}|bwell`);
            expect(tag.system).toBe(SecurityTagSystem.sourceAssigningAuthority);
            expect(tag.code).toBe('bwell');
        });

        test('includes id when Resource is in the config list', () => {
            const configured = ['Resource'];
            const tag = buildTag('AnyType', 'code-1', configured);
            expect(tag.id).toBeDefined();
            expect(tag.id).toBe(`uuidv5-${SecurityTagSystem.sourceAssigningAuthority}|code-1`);
        });

        test('does not include id for non-configured resource types', () => {
            const configured = ['Patient'];
            const tag = buildTag('Observation', 'bwell', configured);
            expect(tag.id).toBeUndefined();
        });

        test('produces correct system and code', () => {
            const configured = [];
            const tag = buildTag('Patient', 'my-authority', configured);
            expect(tag.system).toBe(SecurityTagSystem.sourceAssigningAuthority);
            expect(tag.code).toBe('my-authority');
        });

        test('calls generateUUIDv5 with correct input for configured types', () => {
            const configured = ['Patient'];
            buildTag('Patient', 'org-x', configured);
            expect(generateUUIDv5).toHaveBeenCalledWith(
                `${SecurityTagSystem.sourceAssigningAuthority}|org-x`
            );
        });

        test('does not call generateUUIDv5 for unconfigured types', () => {
            const configured = ['Patient'];
            buildTag('Encounter', 'org-x', configured);
            expect(generateUUIDv5).not.toHaveBeenCalled();
        });

        test('tag has correct structure with id', () => {
            const configured = ['Patient'];
            const tag = buildTag('Patient', 'bwell', configured);
            expect(Object.keys(tag).sort()).toEqual(['code', 'id', 'system']);
        });

        test('tag has correct structure without id', () => {
            const configured = [];
            const tag = buildTag('Patient', 'bwell', configured);
            expect(Object.keys(tag).sort()).toEqual(['code', 'system']);
        });

        test('produces deterministic id (same input gives same output)', () => {
            const configured = ['Patient'];
            const tag1 = buildTag('Patient', 'bwell', configured);
            const tag2 = buildTag('Patient', 'bwell', configured);
            expect(tag1.id).toBe(tag2.id);
        });

        test('produces different ids for different codes', () => {
            const configured = ['Patient'];
            const tag1 = buildTag('Patient', 'code-a', configured);
            const tag2 = buildTag('Patient', 'code-b', configured);
            expect(tag1.id).not.toBe(tag2.id);
        });
    });
});
