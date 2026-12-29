const { describe, test, expect, jest: jestObj } = require('@jest/globals');

jestObj.mock('../../../../utils/uid.util', () => ({
    generateUUIDv5: jestObj.fn((input) => `uuid-for-${input}`)
}));

const {
    applySensitivityLabels,
    applyReplacedLabels,
    carryStoredLabels,
    removeSensitivityLabels,
    SensitivityLabelOptions
} = require('../../../../fhir/rootStep/sensitivityLabels');
const deepcopy = require('deepcopy');
const { SENSITIVE_CATEGORY } = require('../../../../constants');

const TAGGED_TYPES = new Set(['Patient', 'Observation', 'Condition']);

const run = (resource, options) => {
    applySensitivityLabels({ resource, options, resourceTypesForUnclassifiedTagging: TAGGED_TYPES });
    return resource;
};

describe('applySensitivityLabels', () => {
    describe('run - resource type filtering', () => {
        test('returns resource unchanged when resourceType is not in configured set', () => {
            const resource = {
                resourceType: 'MedicationRequest',
                meta: { security: [] }
            };

            const result = run(resource);

            expect(result).toBe(resource);
            expect(result.meta.security).toHaveLength(0);
        });

        test('processes resource when resourceType is in configured set', () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = run(resource);

            expect(result.meta.security).toHaveLength(1);
        });
    });

    describe('run - missing meta/security on a tagged type', () => {
        test.each([
            ['meta is null', { resourceType: 'Patient', meta: null }],
            ['meta is undefined', { resourceType: 'Patient' }],
            ['meta.security is null', { resourceType: 'Patient', meta: { security: null } }],
            ['meta.security is undefined', { resourceType: 'Observation', meta: {} }]
        ])('adds the unclassified tag when %s', (_name, resource) => {
            const result = run(resource);

            expect(result).toBe(resource);
            expect(result.meta.security).toEqual([
                {
                    id: `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`,
                    system: SENSITIVE_CATEGORY.SYSTEM,
                    code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
                }
            ]);
        });

        test('leaves a meta.security that is not an array as it is', () => {
            const resource = { resourceType: 'Observation', meta: { security: 'not-an-array' } };

            const result = run(resource);

            expect(result.meta.security).toBe('not-an-array');
        });
    });

    describe('run - adding unclassified tag', () => {
        test('adds unclassified tag to resource with empty security array', () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = run(resource);

            expect(result.meta.security).toHaveLength(1);
            expect(result.meta.security[0]).toEqual(
                expect.objectContaining({
                    system: SENSITIVE_CATEGORY.SYSTEM,
                    code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
                })
            );
        });

        test('adds tag with deterministic id from generateUUIDv5', () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = run(resource);

            expect(result.meta.security[0].id).toBe(
                `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`
            );
        });

        test('adds a plain tag object', () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = run(resource);

            expect(result.meta.security[0].system).toBe(SENSITIVE_CATEGORY.SYSTEM);
            expect(result.meta.security[0].code).toBe(SENSITIVE_CATEGORY.UNCLASSIFIED_CODE);
        });

        test('preserves existing non-unclassified security tags when adding', () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: 'http://other.com', code: 'restricted', id: 'other-1' }
                    ]
                }
            };

            const result = run(resource);

            expect(result.meta.security).toHaveLength(2);
            expect(result.meta.security[0].code).toBe('restricted');
        });
    });

    describe('run - existing unclassified tag handling', () => {
        test('sets id on existing single unclassified tag', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE }
                    ]
                }
            };

            const result = run(resource);

            expect(result.meta.security).toHaveLength(1);
            expect(result.meta.security[0].id).toBe(
                `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`
            );
        });

        test('preserves single unclassified tag alongside other tags', () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: 'http://other.com', code: 'restricted', id: 'other-1' },
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'existing' }
                    ]
                }
            };

            const result = run(resource);

            expect(result.meta.security).toHaveLength(2);
            const unclassified = result.meta.security.filter(
                s => s.system === SENSITIVE_CATEGORY.SYSTEM && s.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
            );
            expect(unclassified).toHaveLength(1);
        });
    });

    describe('run - duplicate collapse', () => {
        test('collapses multiple unclassified tags to one', () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'dup-1' },
                        { system: 'http://other-system.com', code: 'other', id: 'keep-me' },
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'dup-2' },
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'dup-3' }
                    ]
                }
            };

            const result = run(resource);

            const unclassifiedTags = result.meta.security.filter(
                s => s.system === SENSITIVE_CATEGORY.SYSTEM && s.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
            );
            expect(unclassifiedTags).toHaveLength(1);

            const otherTags = result.meta.security.filter(s => s.code === 'other');
            expect(otherTags).toHaveLength(1);
        });

        test('collapsed tag gets correct deterministic id', () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'old-1' },
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'old-2' }
                    ]
                }
            };

            const result = run(resource);

            const unclassified = result.meta.security.find(
                s => s.system === SENSITIVE_CATEGORY.SYSTEM && s.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
            );
            expect(unclassified.id).toBe(
                `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`
            );
        });

        test('the collapsed tag takes the place of the first unclassified tag', () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'dup-1' },
                        { system: 'http://other.com', code: 'otherCode', id: 'keep' },
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'dup-2' }
                    ]
                }
            };

            const result = run(resource);

            expect(result.meta.security.map((s) => s.code)).toEqual([
                SENSITIVE_CATEGORY.UNCLASSIFIED_CODE,
                'otherCode'
            ]);
        });
    });

    describe('run - suppressUnclassifiedTag option', () => {
        test('does not add unclassified tag when suppressUnclassifiedTag is true', () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = run(resource, { suppressUnclassifiedTag: true });

            expect(result.meta.security).toHaveLength(0);
        });

        test('still collapses duplicates even when suppressUnclassifiedTag is true', () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'dup-1' },
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'dup-2' }
                    ]
                }
            };

            const result = run(resource, { suppressUnclassifiedTag: true });

            const unclassifiedTags = result.meta.security.filter(
                s => s.system === SENSITIVE_CATEGORY.SYSTEM && s.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
            );
            expect(unclassifiedTags).toHaveLength(1);
        });

        test('suppressUnclassifiedTag false does not prevent tag addition', () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = run(resource, { suppressUnclassifiedTag: false });

            expect(result.meta.security).toHaveLength(1);
        });

        test('no options object provided still adds tag', () => {
            const resource = {
                resourceType: 'Condition',
                meta: { security: [] }
            };

            const result = run(resource);

            expect(result.meta.security).toHaveLength(1);
            expect(result.meta.security[0].system).toBe(SENSITIVE_CATEGORY.SYSTEM);
        });

        test('options object without suppressUnclassifiedTag adds tag', () => {
            const resource = {
                resourceType: 'Condition',
                meta: { security: [] }
            };

            const result = run(resource, {});

            expect(result.meta.security).toHaveLength(1);
        });
    });

    describe('run - in-place mutation behavior', () => {
        test('mutates the existing first unclassified tag id in place', () => {
            const existingTag = {
                system: SENSITIVE_CATEGORY.SYSTEM,
                code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE,
                id: 'original-id'
            };
            const resource = {
                resourceType: 'Patient',
                meta: { security: [existingTag] }
            };

            run(resource);

            expect(existingTag.id).toBe(
                `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`
            );
        });
    });

    describe('run - the labels saved on a tagged type', () => {
        const ownerTag = { system: 'https://www.icanbwell.com/owner', code: 'tenant-a' };
        const accessTag = { system: 'https://www.icanbwell.com/access', code: 'tenant-a' };
        const label = (code) => ({ system: SENSITIVE_CATEGORY.SYSTEM, code });
        const UNCLASSIFIED = SENSITIVE_CATEGORY.UNCLASSIFIED_CODE;
        const HIVST = 'HL-SENS-HIVST';
        const DETERMINISTIC_ID = `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${UNCLASSIFIED}`;
        const honoured = new SensitivityLabelOptions({ suppressUnclassifiedTag: true });
        const notHonoured = new SensitivityLabelOptions({ suppressUnclassifiedTag: false });
        const sensitivityCodes = (resource) =>
            (resource.meta?.security ?? [])
                .filter((s) => s.system === SENSITIVE_CATEGORY.SYSTEM)
                .map((s) => s.code);
        const otherEntries = (resource) =>
            (resource.meta?.security ?? []).filter((s) => s.system !== SENSITIVE_CATEGORY.SYSTEM);

        const labelSets = [
            ['no label', []],
            ['unclassified', [UNCLASSIFIED]],
            ['a label', [HIVST]],
            ['a label and unclassified', [HIVST, UNCLASSIFIED]],
            ['duplicate unclassified', [UNCLASSIFIED, UNCLASSIFIED]]
        ];
        const expectedWhenHonoured = {
            'no label': [],
            unclassified: [UNCLASSIFIED],
            'a label': [HIVST],
            'a label and unclassified': [HIVST],
            'duplicate unclassified': [UNCLASSIFIED]
        };
        const cases = ['Observation', 'MedicationRequest'].flatMap((resourceType) =>
            [true, false].flatMap((isHonoured) =>
                labelSets.map(([name, codes]) => {
                    const tagged = resourceType === 'Observation';
                    let expected = codes;
                    if (tagged) {
                        expected = isHonoured ? expectedWhenHonoured[name] : [UNCLASSIFIED];
                    }
                    return [resourceType, isHonoured ? 'honoured' : 'not honoured', name, isHonoured, codes, expected];
                })
            )
        );

        test.each(cases)(
            '%s with the header %s and %s saves the expected labels',
            (_resourceType, _honouredName, _labelName, isHonoured, codes, expected) => {
                const resource = {
                    resourceType: _resourceType,
                    meta: { security: [ownerTag, ...codes.map(label), accessTag] }
                };

                const result = run(resource, isHonoured ? honoured : notHonoured);

                expect(sensitivityCodes(result)).toEqual(expected);
                expect(otherEntries(result)).toEqual([ownerTag, accessTag]);
                const unclassified = result.meta.security.find((s) => s.code === UNCLASSIFIED);
                if (_resourceType === 'Observation' && unclassified) {
                    expect(unclassified.id).toBe(DETERMINISTIC_ID);
                }
            }
        );

        test.each([
            ['meta absent', {}],
            ['meta.security absent', { meta: {} }]
        ])('a tagged type with %s gets only unclassified unless the header is honoured', (_name, shape) => {
            const notHonouredResult = run({ resourceType: 'Observation', ...deepcopy(shape) }, notHonoured);
            const honouredResult = run({ resourceType: 'Observation', ...deepcopy(shape) }, honoured);

            expect(sensitivityCodes(notHonouredResult)).toEqual([UNCLASSIFIED]);
            expect(honouredResult.meta?.security).toBeUndefined();
        });

        test('an untagged type with meta.security absent is left as it is', () => {
            const resource = { resourceType: 'MedicationRequest', meta: {} };

            const result = run(resource, notHonoured);

            expect(result.meta).toEqual({});
        });

        test('puts the unclassified tag where the first removed label was', () => {
            const resource = {
                resourceType: 'Observation',
                meta: { security: [ownerTag, label(HIVST), accessTag, label('HL-SENS-STI')] }
            };

            const result = run(resource, notHonoured);

            expect(result.meta.security).toEqual([
                ownerTag,
                { id: DETERMINISTIC_ID, system: SENSITIVE_CATEGORY.SYSTEM, code: UNCLASSIFIED },
                accessTag
            ]);
        });

        test('leaves a lone unclassified tag in its place and only sets its id', () => {
            const tag = { ...label(UNCLASSIFIED), id: 'stale', display: 'kept' };
            const security = [ownerTag, tag, accessTag];
            const resource = { resourceType: 'Observation', meta: { security } };

            const result = run(resource, notHonoured);

            expect(result.meta.security).toBe(security);
            expect(result.meta.security).toEqual([
                ownerTag,
                { ...label(UNCLASSIFIED), id: DETERMINISTIC_ID, display: 'kept' },
                accessTag
            ]);
        });

        test('replaces an unclassified tag with a differently cased system', () => {
            const resource = {
                resourceType: 'Observation',
                meta: { security: [{ system: SENSITIVE_CATEGORY.SYSTEM.toUpperCase(), code: UNCLASSIFIED }] }
            };

            const result = run(resource, notHonoured);

            expect(result.meta.security).toEqual([
                { id: DETERMINISTIC_ID, system: SENSITIVE_CATEGORY.SYSTEM, code: UNCLASSIFIED }
            ]);
        });

        test('keeps null entries and entries with a non-string system while it removes the labels', () => {
            const numericSystem = { system: 5, code: HIVST };
            const resource = {
                resourceType: 'Observation',
                meta: { security: [null, numericSystem, label(HIVST)] }
            };

            const result = run(resource, notHonoured);

            expect(result.meta.security).toEqual([
                null,
                numericSystem,
                { id: DETERMINISTIC_ID, system: SENSITIVE_CATEGORY.SYSTEM, code: UNCLASSIFIED }
            ]);
        });

        test('drops unclassified that a smart merge put next to a label under the honoured header', () => {
            const resource = {
                resourceType: 'Observation',
                meta: { security: [ownerTag, label(UNCLASSIFIED), label(HIVST)] }
            };

            const result = run(resource, honoured);

            expect(result.meta.security).toEqual([ownerTag, label(HIVST)]);
        });
    });
});

describe('sensitivity labels of a stored document and of a delegate', () => {
    const entry = (code, system = SENSITIVE_CATEGORY.SYSTEM) => ({ system, code });
    const other = entry('normal', 'https://example.com/other');
    const unclassified = entry(SENSITIVE_CATEGORY.UNCLASSIFIED_CODE);
    const mammo = entry('mammo');
    const defaultOptions = new SensitivityLabelOptions();
    const delegatedOptions = new SensitivityLabelOptions({ replaceSensitivityTags: true });
    const suppressOptions = new SensitivityLabelOptions({ suppressUnclassifiedTag: true });
    const carry = ({ storedMeta, sent, options, resourceType = 'DiagnosticReport' }) => {
        const resource = { resourceType, meta: { security: sent } };
        carryStoredLabels({
            stored: { resourceType, meta: storedMeta },
            resource,
            options,
            resourceTypesForUnclassifiedTagging: TAGGED_TYPES
        });
        return resource.meta.security;
    };

    test.each([
        ['removes unclassified of a default update when none is stored', {}, [other, unclassified], defaultOptions, [other]],
        ['removes every label of a delegated update when none is stored', {}, [other, unclassified, mammo], delegatedOptions, [other]],
        ['puts the stored labels where the first removed one was', { security: [mammo] }, [unclassified, other], delegatedOptions, [mammo, other]],
        ['leaves security absent when neither side has it', undefined, undefined, delegatedOptions, undefined],
        ['leaves a security that is not an array', { security: [mammo] }, 'not-an-array', delegatedOptions, 'not-an-array'],
        ['keeps the labels as sent when the header is honoured', { security: [unclassified] }, [mammo], suppressOptions, [mammo]]
    ])('carryStoredLabels %s', (_name, storedMeta, sent, options, expected) => {
        expect(carry({ storedMeta, sent, options })).toEqual(expected);
    });

    test('carryStoredLabels leaves a type whose labels are replaced on save as sent', () => {
        const sent = [mammo, other];

        expect(
            carry({ storedMeta: { security: [unclassified] }, sent, options: delegatedOptions, resourceType: 'Patient' })
        ).toEqual([mammo, other]);
    });

    test.each([
        ['a tagged type', 'Patient', defaultOptions, true],
        ['a tagged type with the header honoured', 'Patient', suppressOptions, false],
        ['an untagged type', 'DiagnosticReport', defaultOptions, false]
    ])('applyReplacedLabels replaces the labels only when a save does: %s', (_name, resourceType, options, replaced) => {
        const resource = applyReplacedLabels({
            resource: { resourceType, meta: { security: [other, mammo] } },
            options,
            resourceTypesForUnclassifiedTagging: TAGGED_TYPES
        });

        expect(resource.meta.security.map(({ code }) => code)).toEqual([
            'normal',
            replaced ? SENSITIVE_CATEGORY.UNCLASSIFIED_CODE : 'mammo'
        ]);
    });

    test.each([
        [
            'labels in any case',
            { meta: { security: [null, other, mammo, entry('sti', SENSITIVE_CATEGORY.SYSTEM.toUpperCase()), unclassified] } },
            { meta: { security: [null, other] } }
        ],
        ['nothing without meta', {}, {}],
        ['nothing when security is not an array', { meta: { security: 'x' } }, { meta: { security: 'x' } }]
    ])('removeSensitivityLabels removes %s', (_name, resource, expected) => {
        removeSensitivityLabels(resource);

        expect(resource).toEqual(expected);
    });
});
