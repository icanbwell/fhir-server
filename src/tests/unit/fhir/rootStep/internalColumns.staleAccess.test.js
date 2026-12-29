'use strict';

/**
 * `_access` is a query surface: the access-index path filters on `_access.<code>`, so it must hold
 * exactly the access tags of `meta.security`. A stale code keeps a resource readable by a tenant
 * whose access tag was revoked.
 */

const { describe, test, expect, beforeEach } = require('@jest/globals');
const { setAccessColumn } = require('../../../../fhir/rootStep/internalColumns');
const { SecurityTagSystem } = require('../../../../utils/securityTagSystem');

const run = (resource) => {
    setAccessColumn(resource);
    return resource;
};

describe('setAccessColumn - _access stays synchronized with meta.security', () => {
    describe('revoking access tags revokes _access', () => {
        test('removing the only access tag empties _access', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'clientA' }
                    ]
                },
                _access: { clientA: 1 }
            };

            const result = run(resource);
            expect(result._access).toEqual({});
            expect(result._access).not.toHaveProperty('clientA');
        });

        test('removing every access tag empties _access even when several were present', () => {
            const resource = {
                resourceType: 'Observation',
                meta: { security: [] },
                _access: { clientA: 1, clientB: 1, clientC: 1 }
            };

            const result = run(resource);
            expect(result._access).toEqual({});
        });

        test('revoking one of two access tags drops only the revoked code', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SecurityTagSystem.access, code: 'clientA' }
                    ]
                },
                _access: { clientA: 1, clientB: 1 }
            };

            const result = run(resource);
            expect(result._access).toEqual({ clientA: 1 });
        });

        test('replacing access tags with non-access tags of the same system family empties _access', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'clientA' },
                        { system: SecurityTagSystem.sourceAssigningAuthority, code: 'clientA' },
                        { system: SecurityTagSystem.vendor, code: 'vendorX' }
                    ]
                },
                _access: { clientA: 1 }
            };

            const result = run(resource);
            expect(result._access).toEqual({});
        });
    });

    describe('cross-tenant revocation scenario', () => {
        test('un-sharing a resource from clientB removes clientB from the access-index surface', () => {
            const resource = {
                resourceType: 'Condition',
                meta: {
                    security: [
                        { system: SecurityTagSystem.owner, code: 'clientA' },
                        { system: SecurityTagSystem.access, code: 'clientA' }
                    ]
                },
                _access: { clientA: 1, clientB: 1 }
            };

            const result = run(resource);
            expect(result._access).toEqual({ clientA: 1 });
            expect(result._access).not.toHaveProperty('clientB');
        });
    });

    describe('absent meta.security is not a statement about access', () => {
        test.each([
            ['no meta at all', { resourceType: 'Patient', _access: { clientA: 1 } }],
            ['meta without security', { resourceType: 'Patient', meta: { versionId: '1' }, _access: { clientA: 1 } }],
            ['meta.security null', { resourceType: 'Patient', meta: { security: null }, _access: { clientA: 1 } }]
        ])('leaves _access untouched when %s', (_label, resource) => {
            const result = run(resource);

            expect(result._access).toEqual({ clientA: 1 });
        });
    });

    describe('idempotency', () => {
        test('running twice after a revocation is stable', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SecurityTagSystem.access, code: 'clientA' }
                    ]
                },
                _access: { clientA: 1, clientB: 1 }
            };

            run(resource);
            const afterFirst = { ...resource._access };
            run(resource);
            expect(resource._access).toEqual(afterFirst);
            expect(resource._access).toEqual({ clientA: 1 });
        });
    });
});
