const { describe, test, expect } = require('@jest/globals');

const {
    groupInvariantOutcome,
    assertGroupInvariant,
    isGroupInvariantError
} = require('../../../../operations/common/groupInvariant');
const { BadRequestError } = require('../../../../utils/httpErrors');
const { RethrownError } = require('../../../../utils/rethrownError');

const run = (resource) => {
    assertGroupInvariant(resource);
    return resource;
};

const thrownBy = (resource) => {
    try {
        assertGroupInvariant(resource);
    } catch (error) {
        return error;
    }
    return undefined;
};

describe('assertGroupInvariant', () => {
    describe('run', () => {
        test('returns resource unchanged for non-Group resources', () => {
            const resource = { resourceType: 'Patient', id: '123' };

            const result = run(resource);

            expect(result).toBe(resource);
        });

        test('returns resource unchanged for Group with actual=true and members', () => {
            const resource = {
                resourceType: 'Group',
                actual: true,
                member: [{ entity: { reference: 'Patient/1' } }]
            };

            const result = run(resource);

            expect(result).toBe(resource);
        });

        test('returns resource unchanged for Group with actual=true and no members', () => {
            const resource = {
                resourceType: 'Group',
                actual: true
            };

            const result = run(resource);

            expect(result).toBe(resource);
        });

        test('returns resource unchanged for Group with actual=false and no members', () => {
            const resource = {
                resourceType: 'Group',
                actual: false,
                member: []
            };

            const result = run(resource);

            expect(result).toBe(resource);
        });

        test('returns resource unchanged for Group with actual=false and undefined member', () => {
            const resource = {
                resourceType: 'Group',
                actual: false
            };

            const result = run(resource);

            expect(result).toBe(resource);
        });

        test('throws error with statusCode 400 for Group with actual=false and members (grp-1 invariant)', () => {
            const resource = {
                resourceType: 'Group',
                actual: false,
                member: [
                    { entity: { reference: 'Patient/1' } },
                    { entity: { reference: 'Patient/2' } }
                ]
            };

            expect(thrownBy(resource)).toMatchObject({
                statusCode: 400
            });
        });

        test('throws error with correct message for grp-1 violation', () => {
            const resource = {
                resourceType: 'Group',
                actual: false,
                member: [{ entity: { reference: 'Patient/1' } }]
            };

            expect(() => run(resource)).toThrow(
                /FHIR invariant grp-1 violated/
            );
        });

        test('throws error when actual is undefined and has members', () => {
            const resource = {
                resourceType: 'Group',
                member: [{ entity: { reference: 'Patient/1' } }]
            };

            expect(thrownBy(resource)).toMatchObject({
                statusCode: 400
            });
        });

        test('throws error when actual is null and has members', () => {
            const resource = {
                resourceType: 'Group',
                actual: null,
                member: [{ entity: { reference: 'Patient/1' } }]
            };

            expect(thrownBy(resource)).toMatchObject({
                statusCode: 400
            });
        });

        test('returns resource unchanged for Group with actual=false and empty member array', () => {
            const resource = {
                resourceType: 'Group',
                actual: false,
                member: []
            };

            const result = run(resource);

            expect(result).toBe(resource);
        });

        test('returns resource unchanged for Group with actual=false and member is not an array', () => {
            const resource = {
                resourceType: 'Group',
                actual: false,
                member: 'not-an-array'
            };

            const result = run(resource);

            expect(result).toBe(resource);
        });

        test('returns resource unchanged for various non-Group resource types', () => {
            const resourceTypes = ['Patient', 'Observation', 'Encounter', 'Condition', 'Procedure'];

            for (const resourceType of resourceTypes) {
                const resource = { resourceType, id: '1', actual: false, member: [{ entity: {} }] };
                const result = run(resource);
                expect(result).toBe(resource);
            }
        });

        test('throws error with statusCode 400 for grp-1 violation (BadRequestError)', () => {
            const resource = {
                resourceType: 'Group',
                actual: false,
                member: [{ entity: { reference: 'Patient/1' } }]
            };

            try {
                run(resource);
                expect(true).toBe(false);
            } catch (e) {
                expect(e.statusCode).toBe(400);
                expect(e.message).toContain('grp-1');
            }
        });

        test('error message includes invariant name grp-1', () => {
            const resource = {
                resourceType: 'Group',
                actual: false,
                member: [{ entity: { reference: 'Patient/1' } }]
            };

            try {
                run(resource);
                expect(true).toBe(false);
            } catch (e) {
                expect(e.message).toContain('grp-1');
                expect(e.message).toContain('actual = true');
            }
        });

        test('returns resource for Group with actual=true and many members', () => {
            const members = Array.from({ length: 200 }, (_, i) => ({
                entity: { reference: `Patient/${i}` }
            }));
            const resource = {
                resourceType: 'Group',
                actual: true,
                member: members
            };

            const result = run(resource);

            expect(result).toBe(resource);
        });

        test('returns resource for Group with actual=true and empty member array', () => {
            const resource = {
                resourceType: 'Group',
                actual: true,
                member: []
            };

            const result = run(resource);

            expect(result).toBe(resource);
        });

        test('throws when actual is 0 (falsy) and has members', () => {
            const resource = {
                resourceType: 'Group',
                actual: 0,
                member: [{ entity: { reference: 'Patient/1' } }]
            };

            expect(thrownBy(resource)).toMatchObject({
                statusCode: 400
            });
        });
    });
});

describe('isGroupInvariantError', () => {
    const invariantError = thrownBy({ resourceType: 'Group', actual: false, member: [{}] });

    test.each([
        ['the invariant error', invariantError, true],
        ['the invariant error wrapped once', new RethrownError({ error: invariantError }), true],
        [
            'the invariant error wrapped twice',
            new RethrownError({ message: 'outer', error: new RethrownError({ error: invariantError }) }),
            true
        ],
        ['another 400 error', new BadRequestError(new Error('synthetic')), false],
        ['a plain error', new Error('synthetic'), false]
    ])('recognises %s correctly', (_name, error, expected) => {
        expect(isGroupInvariantError(error)).toBe(expected);
    });
});

describe('groupInvariantOutcome', () => {
    const member = [{ entity: { reference: 'Patient/1' } }];

    test.each([
        ['not actual', { actual: false, member }],
        ['without actual', { member }]
    ])('returns an outcome with the rule and no member for a Group %s that has members', (_name, fields) => {
        const outcome = groupInvariantOutcome({ resourceType: 'Group', ...fields });

        expect(outcome.resourceType).toBe('OperationOutcome');
        expect(outcome.issue).toHaveLength(1);
        expect(outcome.issue[0]).toMatchObject({
            severity: 'error',
            code: 'invalid',
            diagnostics: expect.stringContaining('FHIR invariant grp-1 violated'),
            expression: ['Group.actual', 'Group.member']
        });
        expect(JSON.stringify(outcome)).not.toContain('Patient/1');
    });

    test.each([
        ['an actual Group with members', { resourceType: 'Group', actual: true, member }],
        ['a Group that is not actual with no members', { resourceType: 'Group', actual: false, member: [] }],
        ['another resource type', { resourceType: 'Patient', member }]
    ])('returns null for %s', (_name, resource) => {
        expect(groupInvariantOutcome(resource)).toBeNull();
    });
});
