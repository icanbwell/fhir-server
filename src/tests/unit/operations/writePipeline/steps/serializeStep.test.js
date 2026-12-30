const { describe, test, expect, jest, afterEach, beforeAll } = require('@jest/globals');
const { FhirResourceWriteSerializer } = require('../../../../../fhir/fhirResourceWriteSerializer');
const BaseSerializer = require('../../../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');
const { SerializeStep } = require('../../../../../operations/writePipeline/steps/serializeStep');
const { WriteItem, WRITE_ITEM_STATUS } = require('../../../../../operations/writePipeline/writeItem');
const { WriteContext } = require('../../../../../operations/writePipeline/writeContext');
const { WRITE_FAILURE_STAGE } = require('../../../../../operations/writePipeline/writeFailure');
const { generateUUIDv5 } = require('../../../../../utils/uid.util');
const { ALL_WRITE_ENRICHMENTS } = require('../../../../../fhir/writeEnrichments');
const { BadRequestError } = require('../../../../../utils/httpErrors');
const { SENSITIVE_CATEGORY } = require('../../../../../constants');

const buildStep = () => new SerializeStep();

const SAA_SYSTEM = 'https://www.icanbwell.com/sourceAssigningAuthority';
const OWNER_SYSTEM = 'https://www.icanbwell.com/owner';
const ACCESS_SYSTEM = 'https://www.icanbwell.com/access';

/**
 * Builds a context for a synthetic request.
 */
const buildContext = () =>
    new WriteContext({
        requestInfo: { requestId: 'request-1', headers: {} },
        base_version: '4_0_0',
        parsedArgs: {},
        smartMerge: true
    });

/**
 * Builds three Observation items with synthetic ids, owned by `authorityA`.
 */
const buildItems = () =>
    [0, 1, 2].map(
        (index) =>
            new WriteItem({
                index,
                incoming: {
                    resourceType: 'Observation',
                    id: `observation-${index}`,
                    _sourceAssigningAuthority: 'authorityA',
                    category: [],
                    subject: { reference: `Patient/patient-${index}` }
                }
            })
    );

describe('SerializeStep authority of the body', () => {
    beforeAll(() => {
        BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: [] });
    });

    const taggedBody = (authority, extra = {}) => ({
        resourceType: 'Observation',
        id: 'observation-1',
        meta: { security: [{ system: ACCESS_SYSTEM, code: authority }, { system: OWNER_SYSTEM, code: authority }] },
        subject: { reference: 'Patient/patient-1' },
        ...extra
    });

    test.each([
        {
            name: 'a value the client sent never overrides the authority in the tags',
            incoming: taggedBody('authorityA', { _sourceAssigningAuthority: 'authorityX' }),
            stored: null,
            expected: 'authorityA'
        },
        {
            name: 'a body with no tags takes the authority of the stored document',
            incoming: { resourceType: 'Observation', id: 'observation-1', subject: { reference: 'Patient/patient-1' } },
            stored: { _sourceAssigningAuthority: 'authorityB' },
            expected: 'authorityB'
        },
        {
            name: 'a stored authority is ignored when the body has tags',
            incoming: taggedBody('authorityA'),
            stored: { _sourceAssigningAuthority: 'authorityB' },
            expected: 'authorityA'
        }
    ])('$name', async ({ incoming, stored, expected }) => {
        const item = new WriteItem({ index: 0, incoming });
        item.stored = stored;

        await buildStep().runAsync({ items: [item], context: buildContext(), profile: {} });

        expect(item.incoming._sourceAssigningAuthority).toBe(expected);
        expect(item.incoming.subject._sourceAssigningAuthority).toBe(expected);
        expect(item.incoming.subject._uuid).toBe(`Patient/${generateUUIDv5(`patient-1|${expected}`)}`);
    });
});

describe('SerializeStep sensitivity labels of the body', () => {
    const label = { system: SENSITIVE_CATEGORY.SYSTEM, code: 'HL-SENS-HIVST' };

    beforeAll(() => {
        BaseSerializer.setConfigManager({
            preSaveCodingIdUpdateResources: [],
            resourceTypesForUnclassifiedTagging: new Set(['Observation'])
        });
    });

    test.each([
        { name: 'replaces them with unclassified', headers: {}, expected: ['unclassified'] },
        {
            name: 'keeps them when the suppress header is honoured',
            headers: { [SENSITIVE_CATEGORY.SUPPRESS_HEADER]: 'true' },
            expected: ['HL-SENS-HIVST']
        }
    ])('$name', async ({ headers, expected }) => {
        const [item] = buildItems();
        item.incoming.meta = { security: [{ system: OWNER_SYSTEM, code: 'authorityA' }, label] };
        const context = new WriteContext({
            requestInfo: { requestId: 'request-1', headers, scope: 'user/*.* access/*.*' },
            base_version: '4_0_0',
            parsedArgs: {},
            smartMerge: true
        });

        await buildStep().runAsync({ items: [item], context, profile: {} });

        expect(
            item.incoming.meta.security
                .filter(({ system }) => system === SENSITIVE_CATEGORY.SYSTEM)
                .map(({ code }) => code)
        ).toEqual(expected);
    });
});

describe('SerializeStep', () => {
    beforeAll(() => {
        BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: [] });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('replaces each body with its serialized form, with references enriched, in place', async () => {
        const items = buildItems();
        const originalBodies = items.map((item) => item.incoming);

        await buildStep().runAsync({ items, context: buildContext(), profile: {} });

        items.forEach((item, index) => {
            expect(item.incoming).toBe(originalBodies[index]);
            expect(item.incoming.category).toBeUndefined();
            expect(item.incoming.subject._sourceId).toBe(`Patient/patient-${index}`);
            expect(item.incoming.subject._uuid).toBe(`Patient/${generateUUIDv5(`patient-${index}|authorityA`)}`);
            expect(item.incoming.subject._sourceAssigningAuthority).toBe('authorityA');
            expect(item.status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        });
    });

    test('serializes with every write enrichment on and the options of the request', async () => {
        const spy = jest.spyOn(FhirResourceWriteSerializer, 'serialize');

        await buildStep().runAsync({
            items: buildItems().slice(0, 1),
            context: buildContext(),
            profile: {}
        });

        expect(spy).toHaveBeenCalledWith(expect.objectContaining({
                context: {
                    enrich: ALL_WRITE_ENRICHMENTS,
                    sensitivityLabelOptions: { suppressUnclassifiedTag: false, replaceSensitivityTags: false }
                }
            }));
    });

    test.each([
        { itemErrorsFailItem: true, expected: 'fails only that item at the BUILD stage' },
        { itemErrorsFailItem: undefined, expected: 'rejects the step' }
    ])(
        'with itemErrorsFailItem $itemErrorsFailItem, a body whose write serialization throws $expected',
        async ({ itemErrorsFailItem }) => {
            const error = new Error('synthetic serialization failure');
            jest.spyOn(FhirResourceWriteSerializer, 'serialize').mockImplementation(({ obj }) => {
                if (obj.id === 'observation-1') {
                    throw error;
                }
                return { ...obj, serialized: true };
            });
            const items = buildItems();

            const run = buildStep().runAsync({
                items,
                context: buildContext(),
                profile: { name: 'fake', accessRequested: 'u', action: 'merge', itemErrorsFailItem }
            });

            if (!itemErrorsFailItem) {
                await expect(run).rejects.toBe(error);
                return;
            }
            await run;
            expect(items.map((item) => item.status)).toStrictEqual([
                WRITE_ITEM_STATUS.ACTIVE,
                WRITE_ITEM_STATUS.FAILED,
                WRITE_ITEM_STATUS.ACTIVE
            ]);
            expect(items[0].incoming.serialized).toBe(true);
            expect(items[2].incoming.serialized).toBe(true);
            expect({
                stage: items[1].failure.stage,
                subject: items[1].failure.subject,
                error: items[1].failure.error
            }).toStrictEqual({
                stage: WRITE_FAILURE_STAGE.BUILD,
                subject: {
                    id: 'observation-1',
                    uuid: undefined,
                    sourceAssigningAuthority: 'authorityA',
                    resourceType: 'Observation'
                },
                error
            });
        }
    );

    test.each([
        {
            name: 'a source assigning authority tag',
            security: [{ system: SAA_SYSTEM, code: 'authorityB' }],
            expected: 'authorityB'
        },
        { name: 'an owner tag', security: [{ system: OWNER_SYSTEM, code: 'authorityC' }], expected: 'authorityC' },
        {
            name: 'only an access tag',
            security: [{ system: ACCESS_SYSTEM, code: 'authorityD' }],
            expected: 'authorityD'
        }
    ])(
        'a body with no _sourceAssigningAuthority gets it from $name before references are enriched',
        async ({ security, expected }) => {
            const items = buildItems().slice(0, 1);
            delete items[0].incoming._sourceAssigningAuthority;
            items[0].incoming.meta = { security };

            await buildStep().runAsync({ items, context: buildContext(), profile: {} });

            expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
            expect(items[0].incoming._sourceAssigningAuthority).toBe(expected);
            expect(items[0].incoming.subject._sourceAssigningAuthority).toBe(expected);
            expect(items[0].incoming.subject._uuid).toBe(`Patient/${generateUUIDv5(`patient-0|${expected}`)}`);
        }
    );

    test.each([
        { itemErrorsFailItem: true, expected: 'fails only that item at the BUILD stage' },
        { itemErrorsFailItem: undefined, expected: 'rejects the step' }
    ])(
        'with itemErrorsFailItem $itemErrorsFailItem, a body with no source assigning authority and no security tags $expected',
        async ({ itemErrorsFailItem }) => {
            const items = buildItems();
            delete items[1].incoming._sourceAssigningAuthority;

            const run = buildStep().runAsync({
                items,
                context: buildContext(),
                profile: { name: 'fake', accessRequested: 'u', action: 'merge', itemErrorsFailItem }
            });

            if (!itemErrorsFailItem) {
                await expect(run).rejects.toThrow('sourceAssigningAuthority is null for Observation/observation-1');
                return;
            }
            await run;
            expect(items[1].status).toBe(WRITE_ITEM_STATUS.FAILED);
            expect(items[1].failure.stage).toBe(WRITE_FAILURE_STAGE.BUILD);
            expect(items[1].failure.error.message).toContain(
                'sourceAssigningAuthority is null for Observation/observation-1'
            );
            expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
            expect(items[2].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
        }
    );

    test('a 400 error fails the item at the BUILD stage', async () => {
        jest.spyOn(FhirResourceWriteSerializer, 'serialize').mockImplementation(() => {
            throw new BadRequestError(new Error('synthetic bad request'));
        });
        const [item] = buildItems();

        await buildStep().runAsync({
            items: [item],
            context: buildContext(),
            profile: { itemErrorsFailItem: true }
        });

        expect(item.failure.stage).toBe(WRITE_FAILURE_STAGE.BUILD);
    });
});
