const { describe, test, expect, jest, afterEach, beforeAll } = require('@jest/globals');
const { FhirResourceWriteSerializer } = require('../../../../../fhir/fhirResourceWriteSerializer');
const { BuildDocumentStep } = require('../../../../../operations/writePipeline/steps/buildDocumentStep');
const { WriteItem, WRITE_ITEM_STATUS } = require('../../../../../operations/writePipeline/writeItem');
const { WriteContext } = require('../../../../../operations/writePipeline/writeContext');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../../../../../operations/writePipeline/writeFailure');
const { ConfigManager } = require('../../../../../utils/configManager');
const BaseSerializer = require('../../../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');
const { generateUUIDv5 } = require('../../../../../utils/uid.util');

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
 * Builds three Patient items with synthetic ids.
 */
const buildItems = () =>
    [0, 1, 2].map((index) => new WriteItem({ index, incoming: { resourceType: 'Patient', id: `patient-${index}` } }));

/**
 * Builds a builder that records the body of each item it builds and fails none, unless `onBuild`
 * returns a failure or throws.
 */
const buildBuilder = (onBuild = () => null) => {
    const builtBodies = [];
    return {
        builtBodies,
        buildAsync: async ({ item }) => {
            builtBodies.push(item.incoming);
            return onBuild(item);
        }
    };
};

/**
 * Builds a candidate Observation owned by `authorityA` with an empty array and a bare reference.
 */
const buildCandidate = () => ({
    resourceType: 'Observation',
    id: 'observation-1',
    _sourceAssigningAuthority: 'authorityA',
    category: [],
    subject: { reference: 'Patient/patient-1' }
});

describe('BuildDocumentStep', () => {
    beforeAll(() => {
        BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: [] });
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test.each([{ itemErrorsFailItem: true }, { itemErrorsFailItem: undefined }])(
        'with itemErrorsFailItem $itemErrorsFailItem, builds each body as it is, without write-serializing it',
        async ({ itemErrorsFailItem }) => {
            const serialize = jest.spyOn(FhirResourceWriteSerializer, 'serialize');
            const builder = buildBuilder();
            const step = new BuildDocumentStep({ builder, configManager: new ConfigManager() });
            const items = buildItems();
            const originalBodies = items.map((item) => item.incoming);

            await step.runAsync({
                items,
                context: buildContext(),
                profile: { name: 'fake', accessRequested: 'u', action: 'merge', itemErrorsFailItem }
            });

            expect(serialize).not.toHaveBeenCalled();
            expect(builder.builtBodies).toStrictEqual(originalBodies);
            originalBodies.forEach((body, index) => expect(builder.builtBodies[index]).toBe(body));
        }
    );

    test('fails only the item whose builder throws, at the BUILD stage', async () => {
        const error = new Error('synthetic build failure');
        const builder = buildBuilder((item) => {
            if (item.incoming.id === 'patient-1') {
                throw error;
            }
            return null;
        });
        const step = new BuildDocumentStep({ builder, configManager: new ConfigManager() });
        const items = buildItems();

        await step.runAsync({ items, context: buildContext(), profile: {} });

        expect(items.map((item) => item.status)).toStrictEqual([
            WRITE_ITEM_STATUS.ACTIVE,
            WRITE_ITEM_STATUS.FAILED,
            WRITE_ITEM_STATUS.ACTIVE
        ]);
        expect({ stage: items[1].failure.stage, error: items[1].failure.error }).toStrictEqual({
            stage: WRITE_FAILURE_STAGE.BUILD,
            error
        });
    });

    test('fails only the item whose builder returns a failure, with that failure', async () => {
        const failure = new WriteFailure({
            stage: WRITE_FAILURE_STAGE.BUILD,
            subject: { id: 'patient-2', resourceType: 'Patient' },
            error: new Error('synthetic returned failure')
        });
        const builder = buildBuilder((item) => (item.incoming.id === 'patient-2' ? failure : null));
        const step = new BuildDocumentStep({ builder, configManager: new ConfigManager() });
        const items = buildItems();

        await step.runAsync({ items, context: buildContext(), profile: {} });

        expect(items.map((item) => item.status)).toStrictEqual([
            WRITE_ITEM_STATUS.ACTIVE,
            WRITE_ITEM_STATUS.ACTIVE,
            WRITE_ITEM_STATUS.FAILED
        ]);
        expect(items[2].failure).toBe(failure);
    });

    test('serializes the candidate of an update with its references enriched, in place', async () => {
        const candidate = buildCandidate();
        const builder = buildBuilder((item) => {
            item.candidate = candidate;
            item.writeMode = 'update';
            return null;
        });
        const step = new BuildDocumentStep({ builder, configManager: new ConfigManager() });
        const items = [new WriteItem({ index: 0, incoming: { resourceType: 'Observation', id: 'observation-1' } })];

        await step.runAsync({ items, context: buildContext(), profile: {} });

        expect(items[0].candidate).toBe(candidate);
        expect(candidate.category).toBeUndefined();
        expect(candidate.subject._sourceId).toBe('Patient/patient-1');
        expect(candidate.subject._uuid).toBe(`Patient/${generateUUIDv5('patient-1|authorityA')}`);
        expect(candidate.subject._sourceAssigningAuthority).toBe('authorityA');
    });

    test.each([
        { name: 'an insert', writeMode: 'insert', candidate: buildCandidate },
        { name: 'an update that changes nothing', writeMode: 'update', candidate: () => null }
    ])('does not serialize the candidate of $name', async ({ writeMode, candidate }) => {
        const serialize = jest.spyOn(FhirResourceWriteSerializer, 'serialize');
        const builder = buildBuilder((item) => {
            item.candidate = candidate();
            item.writeMode = writeMode;
            return null;
        });
        const step = new BuildDocumentStep({ builder, configManager: new ConfigManager() });
        const items = [new WriteItem({ index: 0, incoming: { resourceType: 'Observation', id: 'observation-1' } })];

        await step.runAsync({ items, context: buildContext(), profile: {} });

        expect(serialize).not.toHaveBeenCalled();
        expect(items[0].status).toBe(WRITE_ITEM_STATUS.ACTIVE);
    });

    test('fails the item at BUILD when serializing its update candidate throws', async () => {
        const error = new Error('synthetic serialization failure');
        jest.spyOn(FhirResourceWriteSerializer, 'serialize').mockImplementation(() => {
            throw error;
        });
        const builder = buildBuilder((item) => {
            item.candidate = buildCandidate();
            item.writeMode = 'update';
            return null;
        });
        const step = new BuildDocumentStep({ builder, configManager: new ConfigManager() });
        const items = [new WriteItem({ index: 0, incoming: { resourceType: 'Observation', id: 'observation-1' } })];

        await step.runAsync({ items, context: buildContext(), profile: {} });

        expect(items[0].status).toBe(WRITE_ITEM_STATUS.FAILED);
        expect({ stage: items[0].failure.stage, error: items[0].failure.error }).toStrictEqual({
            stage: WRITE_FAILURE_STAGE.BUILD,
            error
        });
    });
});
