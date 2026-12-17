const { describe, test, expect, beforeEach, jest: jestObj } = require('@jest/globals');

jestObj.mock('../../../utils/uid.util', () => ({
    generateUUIDv5: jestObj.fn((input) => `uuid-for-${input}`)
}));

jestObj.mock('../../../preSaveHandlers/handlers/preSaveHandler', () => ({
    PreSaveHandler: class PreSaveHandler {}
}));

const { UnclassifiedSensitivityTagHandler } = require('../../../preSaveHandlers/handlers/unclassifiedSensitivityTagHandler');
const deepcopy = require('deepcopy');
const { PreSaveOptions } = require('../../../preSaveHandlers/preSaveOptions');
const { SENSITIVE_CATEGORY } = require('../../../constants');

describe('UnclassifiedSensitivityTagHandler', () => {
    let handler;
    let configManager;

    beforeEach(() => {
        configManager = {
            resourceTypesForUnclassifiedTagging: new Set(['Patient', 'Observation', 'Condition'])
        };
        handler = new UnclassifiedSensitivityTagHandler({ configManager });
    });

    describe('constructor', () => {
        test('stores configManager reference', () => {
            expect(handler.configManager).toBe(configManager);
        });
    });

    describe('preSaveAsync - resource type filtering', () => {
        test('returns resource unchanged when resourceType is not in configured set', async () => {
            const resource = {
                resourceType: 'MedicationRequest',
                meta: { security: [] }
            };

            const result = await handler.preSaveAsync({ resource });

            expect(result).toBe(resource);
            expect(result.meta.security).toHaveLength(0);
        });

        test('processes resource when resourceType is in configured set', async () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = await handler.preSaveAsync({ resource });

            expect(result.meta.security).toHaveLength(1);
        });
    });

    describe('preSaveAsync - missing meta/security on a tagged type', () => {
        test.each([
            ['meta is null', { resourceType: 'Patient', meta: null }],
            ['meta is undefined', { resourceType: 'Patient' }],
            ['meta.security is null', { resourceType: 'Patient', meta: { security: null } }],
            ['meta.security is undefined', { resourceType: 'Observation', meta: {} }]
        ])('adds the unclassified tag when %s', async (_name, resource) => {
            const result = await handler.preSaveAsync({ resource });

            expect(result).toBe(resource);
            expect(result.meta.security).toEqual([
                {
                    id: `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`,
                    system: SENSITIVE_CATEGORY.SYSTEM,
                    code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
                }
            ]);
        });

        test('leaves a meta.security that is not an array as it is', async () => {
            const resource = { resourceType: 'Observation', meta: { security: 'not-an-array' } };

            const result = await handler.preSaveAsync({ resource });

            expect(result.meta.security).toBe('not-an-array');
        });
    });

    describe('preSaveAsync - adding unclassified tag', () => {
        test('adds unclassified tag to resource with empty security array', async () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = await handler.preSaveAsync({ resource });

            expect(result.meta.security).toHaveLength(1);
            expect(result.meta.security[0]).toEqual(
                expect.objectContaining({
                    system: SENSITIVE_CATEGORY.SYSTEM,
                    code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
                })
            );
        });

        test('adds tag with deterministic id from generateUUIDv5', async () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = await handler.preSaveAsync({ resource });

            expect(result.meta.security[0].id).toBe(
                `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`
            );
        });

        test('adds a plain tag object', async () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = await handler.preSaveAsync({ resource });

            expect(result.meta.security[0].system).toBe(SENSITIVE_CATEGORY.SYSTEM);
            expect(result.meta.security[0].code).toBe(SENSITIVE_CATEGORY.UNCLASSIFIED_CODE);
        });

        test('preserves existing non-unclassified security tags when adding', async () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: 'http://other.com', code: 'restricted', id: 'other-1' }
                    ]
                }
            };

            const result = await handler.preSaveAsync({ resource });

            expect(result.meta.security).toHaveLength(2);
            expect(result.meta.security[0].code).toBe('restricted');
        });
    });

    describe('preSaveAsync - existing unclassified tag handling', () => {
        test('sets id on existing single unclassified tag', async () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE }
                    ]
                }
            };

            const result = await handler.preSaveAsync({ resource });

            expect(result.meta.security).toHaveLength(1);
            expect(result.meta.security[0].id).toBe(
                `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`
            );
        });

        test('preserves single unclassified tag alongside other tags', async () => {
            const resource = {
                resourceType: 'Observation',
                meta: {
                    security: [
                        { system: 'http://other.com', code: 'restricted', id: 'other-1' },
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'existing' }
                    ]
                }
            };

            const result = await handler.preSaveAsync({ resource });

            expect(result.meta.security).toHaveLength(2);
            const unclassified = result.meta.security.filter(
                s => s.system === SENSITIVE_CATEGORY.SYSTEM && s.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
            );
            expect(unclassified).toHaveLength(1);
        });
    });

    describe('preSaveAsync - duplicate collapse', () => {
        test('collapses multiple unclassified tags to one', async () => {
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

            const result = await handler.preSaveAsync({ resource });

            const unclassifiedTags = result.meta.security.filter(
                s => s.system === SENSITIVE_CATEGORY.SYSTEM && s.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
            );
            expect(unclassifiedTags).toHaveLength(1);

            // The non-unclassified tag should be preserved
            const otherTags = result.meta.security.filter(s => s.code === 'other');
            expect(otherTags).toHaveLength(1);
        });

        test('collapsed tag gets correct deterministic id', async () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'old-1' },
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'old-2' }
                    ]
                }
            };

            const result = await handler.preSaveAsync({ resource });

            const unclassified = result.meta.security.find(
                s => s.system === SENSITIVE_CATEGORY.SYSTEM && s.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
            );
            expect(unclassified.id).toBe(
                `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`
            );
        });

        test('the collapsed tag takes the place of the first unclassified tag', async () => {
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

            const result = await handler.preSaveAsync({ resource });

            expect(result.meta.security.map((s) => s.code)).toEqual([
                SENSITIVE_CATEGORY.UNCLASSIFIED_CODE,
                'otherCode'
            ]);
        });
    });

    describe('preSaveAsync - suppressUnclassifiedTag option', () => {
        test('does not add unclassified tag when suppressUnclassifiedTag is true', async () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = await handler.preSaveAsync({
                resource,
                options: { suppressUnclassifiedTag: true }
            });

            expect(result.meta.security).toHaveLength(0);
        });

        test('still collapses duplicates even when suppressUnclassifiedTag is true', async () => {
            const resource = {
                resourceType: 'Patient',
                meta: {
                    security: [
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'dup-1' },
                        { system: SENSITIVE_CATEGORY.SYSTEM, code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE, id: 'dup-2' }
                    ]
                }
            };

            const result = await handler.preSaveAsync({
                resource,
                options: { suppressUnclassifiedTag: true }
            });

            const unclassifiedTags = result.meta.security.filter(
                s => s.system === SENSITIVE_CATEGORY.SYSTEM && s.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
            );
            expect(unclassifiedTags).toHaveLength(1);
        });

        test('suppressUnclassifiedTag false does not prevent tag addition', async () => {
            const resource = {
                resourceType: 'Patient',
                meta: { security: [] }
            };

            const result = await handler.preSaveAsync({
                resource,
                options: { suppressUnclassifiedTag: false }
            });

            expect(result.meta.security).toHaveLength(1);
        });

        test('no options object provided still adds tag', async () => {
            const resource = {
                resourceType: 'Condition',
                meta: { security: [] }
            };

            const result = await handler.preSaveAsync({ resource });

            expect(result.meta.security).toHaveLength(1);
            expect(result.meta.security[0].system).toBe(SENSITIVE_CATEGORY.SYSTEM);
        });

        test('options object without suppressUnclassifiedTag adds tag', async () => {
            const resource = {
                resourceType: 'Condition',
                meta: { security: [] }
            };

            const result = await handler.preSaveAsync({
                resource,
                options: {}
            });

            expect(result.meta.security).toHaveLength(1);
        });
    });

    describe('preSaveAsync - in-place mutation behavior', () => {
        test('mutates the existing first unclassified tag id in place', async () => {
            const existingTag = {
                system: SENSITIVE_CATEGORY.SYSTEM,
                code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE,
                id: 'original-id'
            };
            const resource = {
                resourceType: 'Patient',
                meta: { security: [existingTag] }
            };

            await handler.preSaveAsync({ resource });

            // The handler mutates the first unclassified tag in place
            expect(existingTag.id).toBe(
                `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`
            );
        });
    });

    describe('preSaveAsync - the labels saved on a tagged type', () => {
        const ownerTag = { system: 'https://www.icanbwell.com/owner', code: 'tenant-a' };
        const accessTag = { system: 'https://www.icanbwell.com/access', code: 'tenant-a' };
        const label = (code) => ({ system: SENSITIVE_CATEGORY.SYSTEM, code });
        const UNCLASSIFIED = SENSITIVE_CATEGORY.UNCLASSIFIED_CODE;
        const HIVST = 'HL-SENS-HIVST';
        const DETERMINISTIC_ID = `uuid-for-${SENSITIVE_CATEGORY.SYSTEM}|${UNCLASSIFIED}`;
        const honoured = new PreSaveOptions({ suppressUnclassifiedTag: true });
        const notHonoured = new PreSaveOptions({ suppressUnclassifiedTag: false });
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
            async (_resourceType, _honouredName, _labelName, isHonoured, codes, expected) => {
                const resource = {
                    resourceType: _resourceType,
                    meta: { security: [ownerTag, ...codes.map(label), accessTag] }
                };

                const result = await handler.preSaveAsync({
                    resource,
                    options: isHonoured ? honoured : notHonoured
                });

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
        ])('a tagged type with %s gets only unclassified unless the header is honoured', async (_name, shape) => {
            const notHonouredResult = await handler.preSaveAsync({
                resource: { resourceType: 'Observation', ...deepcopy(shape) },
                options: notHonoured
            });
            const honouredResult = await handler.preSaveAsync({
                resource: { resourceType: 'Observation', ...deepcopy(shape) },
                options: honoured
            });

            expect(sensitivityCodes(notHonouredResult)).toEqual([UNCLASSIFIED]);
            expect(honouredResult.meta?.security).toBeUndefined();
        });

        test('an untagged type with meta.security absent is left as it is', async () => {
            const resource = { resourceType: 'MedicationRequest', meta: {} };

            const result = await handler.preSaveAsync({ resource, options: notHonoured });

            expect(result.meta).toEqual({});
        });

        test('puts the unclassified tag where the first removed label was', async () => {
            const resource = {
                resourceType: 'Observation',
                meta: { security: [ownerTag, label(HIVST), accessTag, label('HL-SENS-STI')] }
            };

            const result = await handler.preSaveAsync({ resource, options: notHonoured });

            expect(result.meta.security).toEqual([
                ownerTag,
                { id: DETERMINISTIC_ID, system: SENSITIVE_CATEGORY.SYSTEM, code: UNCLASSIFIED },
                accessTag
            ]);
        });

        test('leaves a lone unclassified tag in its place and only sets its id', async () => {
            const tag = { ...label(UNCLASSIFIED), id: 'stale', display: 'kept' };
            const security = [ownerTag, tag, accessTag];
            const resource = { resourceType: 'Observation', meta: { security } };

            const result = await handler.preSaveAsync({ resource, options: notHonoured });

            expect(result.meta.security).toBe(security);
            expect(result.meta.security).toEqual([
                ownerTag,
                { ...label(UNCLASSIFIED), id: DETERMINISTIC_ID, display: 'kept' },
                accessTag
            ]);
        });

        test('replaces an unclassified tag with a differently cased system', async () => {
            const resource = {
                resourceType: 'Observation',
                meta: { security: [{ system: SENSITIVE_CATEGORY.SYSTEM.toUpperCase(), code: UNCLASSIFIED }] }
            };

            const result = await handler.preSaveAsync({ resource, options: notHonoured });

            expect(result.meta.security).toEqual([
                { id: DETERMINISTIC_ID, system: SENSITIVE_CATEGORY.SYSTEM, code: UNCLASSIFIED }
            ]);
        });

        test('keeps null entries and entries with a non-string system while it removes the labels', async () => {
            const numericSystem = { system: 5, code: HIVST };
            const resource = {
                resourceType: 'Observation',
                meta: { security: [null, numericSystem, label(HIVST)] }
            };

            const result = await handler.preSaveAsync({ resource, options: notHonoured });

            expect(result.meta.security).toEqual([
                null,
                numericSystem,
                { id: DETERMINISTIC_ID, system: SENSITIVE_CATEGORY.SYSTEM, code: UNCLASSIFIED }
            ]);
        });

        test.each([
            ['a label', { resourceType: 'Observation', meta: { security: [ownerTag, label(HIVST), label(UNCLASSIFIED)] } }],
            ['no label', { resourceType: 'Observation', meta: { security: [ownerTag] } }],
            ['no meta', { resourceType: 'Observation' }]
        ])('leaves a stored copy with %s untouched when the options say so', async (_name, resource) => {
            const before = JSON.stringify(resource);

            const result = await handler.preSaveAsync({
                resource,
                options: new PreSaveOptions({ leaveSensitivityTags: true })
            });

            expect(result).toBe(resource);
            expect(JSON.stringify(result)).toBe(before);
        });

        test('drops unclassified that a smart merge put next to a label under the honoured header', async () => {
            const resource = {
                resourceType: 'Observation',
                meta: { security: [ownerTag, label(UNCLASSIFIED), label(HIVST)] }
            };

            const result = await handler.preSaveAsync({ resource, options: honoured });

            expect(result.meta.security).toEqual([ownerTag, label(HIVST)]);
        });
    });
});
