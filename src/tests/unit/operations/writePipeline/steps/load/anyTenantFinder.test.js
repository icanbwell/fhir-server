const { describe, test, expect, beforeEach, afterEach } = require('@jest/globals');
const { AnyTenantFinder } = require('../../../../../../operations/writePipeline/steps/load/anyTenantFinder');
const { DatabaseQueryFactory } = require('../../../../../../dataLayer/databaseQueryFactory');
const { FhirResourceWriteSerializer } = require('../../../../../../fhir/fhirResourceWriteSerializer');
const BaseSerializer = require('../../../../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');

const PERSON_UUID = '00000000-0000-4000-8000-0000000000a1';

const buildRawPerson = () => ({
    _id: 'synthetic-mongo-id',
    resourceType: 'Person',
    id: 'synthetic-person-id',
    _uuid: PERSON_UUID,
    _sourceAssigningAuthority: 'tenant-b',
    meta: { versionId: '1', security: [{ system: 'https://www.icanbwell.com/owner', code: 'tenant-b' }] },
    notAFhirField: 'dropped'
});

const buildFinder = (matches = []) => {
    const calls = { create: [], find: [] };
    const databaseQueryFactory = Object.create(DatabaseQueryFactory.prototype);
    databaseQueryFactory.createQuery = (args) => {
        calls.create.push(args);
        return {
            findAsync: async (findArgs) => {
                calls.find.push(findArgs);
                return { toArrayAsync: async () => matches };
            }
        };
    };
    return { finder: new AnyTenantFinder({ databaseQueryFactory }), calls };
};

const buildFindArgs = (id, overrides = {}) => ({
    requestInfo: { user: 'synthetic-user', scope: 'user/*.* access/tenant-a.*' },
    base_version: '4_0_0',
    resourceType: 'Person',
    parsedArgs: { getRawArgs: () => ({ _id: id }) },
    accessRequested: 'u',
    currentOperationName: 'admin',
    ...overrides
});

describe('AnyTenantFinder', () => {
    let previousSerializerConfig;

    beforeEach(() => {
        previousSerializerConfig = BaseSerializer.configManager;
        BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: [] });
    });

    afterEach(() => {
        BaseSerializer.setConfigManager(previousSerializerConfig);
    });

    test('finds a document in any tenant by its _uuid, with no access filter, and returns it write-serialized', async () => {
        const { finder, calls } = buildFinder([buildRawPerson()]);

        const resources = await finder.findAsync(buildFindArgs(PERSON_UUID, { limit: 2 }));

        expect(calls.create).toStrictEqual([{ resourceType: 'Person', base_version: '4_0_0' }]);
        expect(calls.find).toStrictEqual([{
            query: { _uuid: PERSON_UUID },
            extraInfo: { currentOperationName: 'admin' },
            options: { limit: 2 }
        }]);
        expect(resources).toStrictEqual([FhirResourceWriteSerializer.serialize({ obj: buildRawPerson() })]);
        expect(resources[0]).not.toHaveProperty('_id');
    });

    test('finds a document by its id when the id is not a _uuid, and reads without a limit when none is given', async () => {
        const { finder, calls } = buildFinder([]);

        const resources = await finder.findAsync(buildFindArgs('synthetic-person-id'));

        expect(resources).toStrictEqual([]);
        expect(calls.find).toStrictEqual([{
            query: { id: 'synthetic-person-id' },
            extraInfo: { currentOperationName: 'admin' }
        }]);
    });

    test('rejects a missing id instead of reading every document', async () => {
        const { finder, calls } = buildFinder([buildRawPerson()]);

        await expect(finder.findAsync(buildFindArgs(undefined))).rejects.toThrow();

        expect(calls.find).toStrictEqual([]);
    });

    test('rejects a missing database query factory', () => {
        expect(() => new AnyTenantFinder({})).toThrow();
    });
});
