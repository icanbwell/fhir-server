const { describe, test, expect } = require('@jest/globals');
const deepcopy = require('deepcopy');
const {
    isRemoveByEntityOp,
    resolveRemoveByEntityOps
} = require('../../../../../operations/patch/strategies/embeddedMemberRemoveByEntity');
const { generateUUIDv5 } = require('../../../../../utils/uid.util');

const SAA = 'test-owner';

function group(...references) {
    return {
        resourceType: 'Group',
        member: references.map((reference) => ({ entity: { reference } }))
    };
}

function removeByEntity(reference, extra = {}) {
    return { op: 'remove', path: '/member/-', value: { entity: { reference }, ...extra } };
}

function addMember(reference, extra = {}) {
    return { op: 'add', path: '/member/-', value: { entity: { reference }, ...extra } };
}

function references(g) {
    return g.member.map((m) => m.entity.reference);
}

describe('isRemoveByEntityOp', () => {
    test.each([
        [{ op: 'remove', path: '/member/-' }, true],
        [{ op: 'remove', path: '/member/' }, true],
        [{ op: 'remove', path: '/member/0' }, false],
        [{ op: 'remove', path: '/member' }, false],
        [{ op: 'add', path: '/member/-' }, false],
        [{ op: 'remove', path: '/name/-' }, false]
    ])('%j -> %s', (op, expected) => {
        expect(isRemoveByEntityOp(op)).toBe(expected);
    });
});

describe('resolveRemoveByEntityOps', () => {
    test('returns the same patchContent when no op is a remove-by-entity', () => {
        const patchContent = [{ op: 'remove', path: '/member/0' }];

        const result = resolveRemoveByEntityOps({
            patchContent,
            group: group('Patient/a'),
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toBe(patchContent);
        expect(result).toMatchObject({
            removeByEntityOpsCount: 0,
            removedEntriesCount: 0,
            notFoundOpsCount: 0
        });
    });

    test.each([
        ['Patient/x'],
        ['Patient/x|test-owner'],
        [`Patient/${generateUUIDv5('x|test-owner')}`]
    ])('%s matches the stored Patient/x, ignoring period and inactive', (reference) => {
        const result = resolveRemoveByEntityOps({
            patchContent: [
                removeByEntity(reference, { period: { start: '1999-01-01' }, inactive: true })
            ],
            group: group('Patient/a', 'Patient/x'),
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual([{ op: 'remove', path: '/member/1' }]);
        expect(result).toMatchObject({
            removeByEntityOpsCount: 1,
            removedEntriesCount: 1,
            notFoundOpsCount: 0
        });
    });

    test('the /member/ path is a remove-by-entity too', () => {
        const result = resolveRemoveByEntityOps({
            patchContent: [
                { op: 'remove', path: '/member/', value: { entity: { reference: 'Patient/x' } } }
            ],
            group: group('Patient/x'),
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual([{ op: 'remove', path: '/member/0' }]);
    });

    test('removes every entry of the member, highest index first', () => {
        // the add re-adds a stored member, so member[] holds it twice until the merge after the patch
        const result = resolveRemoveByEntityOps({
            patchContent: [addMember('Patient/x'), removeByEntity('Patient/x')],
            group: group('Patient/x', 'Patient/a'),
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent.slice(1)).toEqual([
            { op: 'remove', path: '/member/2' },
            { op: 'remove', path: '/member/0' }
        ]);
        expect(result).toMatchObject({
            removeByEntityOpsCount: 1,
            removedEntriesCount: 2,
            notFoundOpsCount: 0
        });
    });

    test('remove-by-entity then add keeps the add', () => {
        const add = addMember('Patient/x');
        const g = group('Patient/x', 'Patient/a');

        const result = resolveRemoveByEntityOps({
            patchContent: [removeByEntity('Patient/x'), add],
            group: g,
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual([{ op: 'remove', path: '/member/0' }, add]);
        expect(references(g)).toEqual(['Patient/a', 'Patient/x']);
    });

    test('an index after a remove-by-entity refers to member[] after it', () => {
        const g = group('Patient/a', 'Patient/b', 'Patient/c');

        const result = resolveRemoveByEntityOps({
            patchContent: [removeByEntity('Patient/a'), { op: 'remove', path: '/member/0' }],
            group: g,
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual([
            { op: 'remove', path: '/member/0' },
            { op: 'remove', path: '/member/0' }
        ]);
        expect(references(g)).toEqual(['Patient/c']);
    });

    test.each([
        ['absent member', group('Patient/a')],
        ['no member array', { resourceType: 'Group' }]
    ])('a remove-by-entity matching nothing is dropped (%s)', (_name, g) => {
        const result = resolveRemoveByEntityOps({
            patchContent: [removeByEntity('Patient/absent')],
            group: g,
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual([]);
        expect(result).toMatchObject({
            removeByEntityOpsCount: 1,
            removedEntriesCount: 0,
            notFoundOpsCount: 1
        });
    });

    test('does not match the same id under another owner', () => {
        const result = resolveRemoveByEntityOps({
            patchContent: [removeByEntity('Patient/x')],
            group: group('Patient/x|other-owner'),
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual([]);
    });

    describe('a stored entry stamped with another owner', () => {
        // the working copy is normalized, so its entities carry no _ fields; the stamped owner
        // comes from storedMembers, as the write serializer keeps it for a reference with no |owner
        const storedMembers = [
            {
                entity: {
                    reference: 'Patient/y',
                    _uuid: `Patient/${generateUUIDv5('y|other-owner')}`,
                    _sourceId: 'Patient/y',
                    _sourceAssigningAuthority: 'other-owner'
                }
            }
        ];

        test.each([
            ['Patient/y', []],
            ['Patient/y|other-owner', [{ op: 'remove', path: '/member/0' }]],
            [`Patient/${generateUUIDv5('y|other-owner')}`, [{ op: 'remove', path: '/member/0' }]]
        ])('%s resolves the entry with its stamped owner', (reference, expected) => {
            const result = resolveRemoveByEntityOps({
                patchContent: [removeByEntity(reference)],
                group: group('Patient/y'),
                storedMembers,
                sourceAssigningAuthority: SAA
            });

            expect(result.patchContent).toEqual(expected);
        });

        test('an entity the patch replaced as a whole resolves with the Group owner', () => {
            const replaceEntity = { op: 'replace', path: '/member/0/entity', value: { reference: 'Patient/y' } };

            const result = resolveRemoveByEntityOps({
                patchContent: [replaceEntity, removeByEntity('Patient/y')],
                group: group('Patient/y'),
                storedMembers,
                sourceAssigningAuthority: SAA
            });

            expect(result.patchContent).toEqual([replaceEntity, { op: 'remove', path: '/member/0' }]);
        });
    });

    test('an untouched stored entry is matched by the _uuid stored on it', () => {
        const storedUuid = `Patient/${generateUUIDv5('stored|test-owner')}`;
        const storedMembers = [
            {
                entity: {
                    reference: 'Patient/x',
                    _uuid: storedUuid,
                    _sourceId: 'Patient/x',
                    _sourceAssigningAuthority: SAA
                }
            }
        ];

        const result = resolveRemoveByEntityOps({
            patchContent: [removeByEntity(storedUuid)],
            group: group('Patient/x'),
            storedMembers,
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual([{ op: 'remove', path: '/member/0' }]);
    });

    test('an entry whose reference an earlier op replaced is matched by its new reference', () => {
        // the _uuid stored for Patient/x no longer names the entry once its reference is Patient/y
        const storedMembers = [
            {
                entity: {
                    reference: 'Patient/x',
                    _uuid: `Patient/${generateUUIDv5('x|test-owner')}`,
                    _sourceId: 'Patient/x',
                    _sourceAssigningAuthority: SAA
                }
            },
            { entity: { reference: 'Patient/a' } }
        ];
        const replaceReference = { op: 'replace', path: '/member/0/entity/reference', value: 'Patient/y' };
        const g = group('Patient/x', 'Patient/a');

        const result = resolveRemoveByEntityOps({
            patchContent: [removeByEntity('Patient/zzz'), replaceReference, removeByEntity('Patient/x')],
            group: g,
            storedMembers,
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual([replaceReference]);
        expect(references(g)).toEqual(['Patient/y', 'Patient/a']);
    });

    test('an entry whose reference an earlier op replaced is matched by its new reference with its stamped owner', () => {
        const storedMembers = [
            {
                entity: {
                    reference: 'Patient/x',
                    _uuid: `Patient/${generateUUIDv5('x|other-owner')}`,
                    _sourceId: 'Patient/x',
                    _sourceAssigningAuthority: 'other-owner'
                }
            }
        ];
        const replaceReference = { op: 'replace', path: '/member/0/entity/reference', value: 'Patient/y' };

        const result = resolveRemoveByEntityOps({
            patchContent: [replaceReference, removeByEntity('Patient/y|other-owner')],
            group: group('Patient/x'),
            storedMembers,
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual([replaceReference, { op: 'remove', path: '/member/0' }]);
    });

    test('a remove-by-entity after a replace of the whole Group matches member[] of the new Group', () => {
        const replaceRoot = { op: 'replace', path: '', value: group('Patient/a', 'Patient/x') };

        const result = resolveRemoveByEntityOps({
            patchContent: [replaceRoot, removeByEntity('Patient/x')],
            group: group('Patient/x', 'Patient/a'),
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual([replaceRoot, { op: 'remove', path: '/member/1' }]);
    });

    test.each([['Patient/a/_history/2'], ['https://example.com/fhir/Patient/a'], ['#c1']])(
        '%s matches only the entry with exactly that reference',
        (reference) => {
            const result = resolveRemoveByEntityOps({
                patchContent: [removeByEntity(reference)],
                group: group(reference, 'Patient/a', 'Patient/2'),
                sourceAssigningAuthority: SAA
            });

            expect(result.patchContent).toEqual([{ op: 'remove', path: '/member/0' }]);
        }
    );

    test('keeps the failing op and every op after it unchanged', () => {
        const patchContent = [{ op: 'remove', path: '/member/9' }, removeByEntity('Patient/a')];

        const result = resolveRemoveByEntityOps({
            patchContent,
            group: group('Patient/a'),
            sourceAssigningAuthority: SAA
        });

        expect(result.patchContent).toEqual(patchContent);
    });

    test('does not modify the request ops', () => {
        const patchContent = [
            addMember('Patient/n', { period: { start: '2026-01-01' } }),
            { op: 'remove', path: '/member/1/period' },
            removeByEntity('Patient/a')
        ];
        const before = deepcopy(patchContent);

        const result = resolveRemoveByEntityOps({
            patchContent,
            group: group('Patient/a'),
            sourceAssigningAuthority: SAA
        });

        expect(patchContent).toEqual(before);
        expect(result.patchContent).toEqual([
            before[0],
            before[1],
            { op: 'remove', path: '/member/0' }
        ]);
    });

    test.each([
        [undefined],
        [{}],
        [{ entity: {} }],
        [{ entity: { reference: 123 } }],
        [{ entity: { reference: '' } }]
    ])('value %j is rejected with code required', (value) => {
        const op = { op: 'remove', path: '/member/-', value };

        let error;
        try {
            resolveRemoveByEntityOps({
                patchContent: [op],
                group: group('Patient/a'),
                sourceAssigningAuthority: SAA
            });
        } catch (e) {
            error = e;
        }

        // ServerError resets the prototype of every http error, so the error is checked by status
        expect(error.statusCode).toBe(400);
        expect(error.message).toContain('Missing required value.entity.reference');
        expect(error.issue).toEqual([
            {
                severity: 'error',
                code: 'required',
                diagnostics: 'Each member PATCH operation must include value.entity.reference'
            }
        ]);
    });
});
