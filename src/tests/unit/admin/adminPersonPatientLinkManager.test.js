const { describe, test, expect, beforeEach, jest: jestGlobal } = require('@jest/globals');

// Mock the problematic transitive dependency before requiring AdminPersonPatientLinkManager
jestGlobal.mock('../../../operations/fhirOperationsManager', () => {
    class FhirOperationsManager {
        getRequestInfo () { return { requestId: 'req-1' }; }
    }
    return { FhirOperationsManager };
});

jestGlobal.mock('../../../operations/remove/removeHelper', () => {
    class RemoveHelper {
        async deleteManyAsync () { return 0; }
    }
    return { RemoveHelper };
});

jestGlobal.mock('../../../utils/assertType', () => {
    const { jest: j } = require('@jest/globals');
    return {
        assertTypeEquals: j.fn(),
        assertIsValid: j.fn()
    };
});

jestGlobal.mock('../../../operations/common/logging', () => {
    const { jest: j } = require('@jest/globals');
    return {
        logInfo: j.fn(),
        logDebug: j.fn(),
        logError: j.fn(),
        logWarn: j.fn()
    };
});

const { AdminPersonPatientLinkManager } = require('../../../admin/adminPersonPatientLinkManager');
const { DatabaseQueryFactory } = require('../../../dataLayer/databaseQueryFactory');
const { FhirOperationsManager } = require('../../../operations/fhirOperationsManager');
const { PostSaveProcessor } = require('../../../dataLayer/postSaveProcessor');
const { RemoveHelper } = require('../../../operations/remove/removeHelper');
const { CompositionGenerationEventProducer } = require('../../../utils/compositionGenerationEventProducer');
const { AdminWriteRunner } = require('../../../admin/adminWriteRunner');
const { generateUUIDv5 } = require('../../../utils/uid.util');

function createMockInstance (ClassType) {
    const instance = Object.create(ClassType.prototype);
    return instance;
}

describe('AdminPersonPatientLinkManager', () => {
    let manager;
    let mockDatabaseQueryFactory;
    let mockFhirOperationsManager;
    let mockPostSaveProcessor;
    let mockRemoveHelper;
    let mockCompositionGenerationEventProducer;
    let mockAdminWriteRunner;
    let mockAccessFilteredFinder;
    let mockR4ArgsParser;

    beforeEach(() => {
        mockDatabaseQueryFactory = createMockInstance(DatabaseQueryFactory);
        mockFhirOperationsManager = createMockInstance(FhirOperationsManager);
        mockPostSaveProcessor = createMockInstance(PostSaveProcessor);
        mockRemoveHelper = createMockInstance(RemoveHelper);
        mockCompositionGenerationEventProducer = createMockInstance(CompositionGenerationEventProducer);

        mockFhirOperationsManager.getRequestInfo = jestGlobal.fn().mockReturnValue({ requestId: 'req-1' });
        mockPostSaveProcessor.afterSaveAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mockCompositionGenerationEventProducer.produceEventAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mockAdminWriteRunner = createMockInstance(AdminWriteRunner);
        mockAdminWriteRunner.runAsync = jestGlobal.fn();
        mockAccessFilteredFinder = { findAsync: jestGlobal.fn().mockResolvedValue([]) };
        mockR4ArgsParser = { parseArgs: jestGlobal.fn(({ args }) => args) };

        manager = new AdminPersonPatientLinkManager({
            databaseQueryFactory: mockDatabaseQueryFactory,
            fhirOperationsManager: mockFhirOperationsManager,
            postSaveProcessor: mockPostSaveProcessor,
            removeHelper: mockRemoveHelper,
            compositionGenerationEventProducer: mockCompositionGenerationEventProducer,
            adminWriteRunner: mockAdminWriteRunner,
            accessFilteredFinder: mockAccessFilteredFinder,
            r4ArgsParser: mockR4ArgsParser
        });
    });

    describe('routing to the write pipeline', () => {
        const PERSON_UUID = '00000000-0000-4000-8000-0000000000a1';
        const OTHER_PERSON_UUID = '00000000-0000-4000-8000-0000000000a2';
        const PATIENT_UUID = '00000000-0000-4000-8000-0000000000b1';
        const OBSERVATION_UUID = '00000000-0000-4000-8000-0000000000c1';
        const ROUTED_METHODS = [
            [
                'createPersonToPersonLinkAsync',
                'createPersonToPersonLink',
                { bwellPersonId: `Person/${PERSON_UUID}`, externalPersonId: OTHER_PERSON_UUID }
            ],
            [
                'removePersonToPersonLinkAsync',
                'removePersonToPersonLink',
                { bwellPersonId: PERSON_UUID, externalPersonId: `Person/${OTHER_PERSON_UUID}` }
            ],
            [
                'createPersonToPatientLinkAsync',
                'createPersonToPatientLink',
                { externalPersonId: PERSON_UUID, patientId: `Patient/${PATIENT_UUID}` }
            ],
            [
                'removePersonToPatientLinkAsync',
                'removePersonToPatientLink',
                { personId: PERSON_UUID, patientId: PATIENT_UUID }
            ],
            [
                'updatePatientLinkAsync',
                'updatePatientReference',
                {
                    resourceId: OBSERVATION_UUID,
                    resourceType: 'Observation',
                    patientId: PATIENT_UUID
                }
            ]
        ];
        const req = { body: { synthetic: true } };

        test.each(ROUTED_METHODS)(
            '%s runs %s through the runner with the ids as given and returns its json',
            async (method, operation, ids) => {
                const json = { message: 'synthetic' };
                mockAdminWriteRunner.runAsync.mockResolvedValue({ json, linkEvent: null });
                mockDatabaseQueryFactory.createQuery = jestGlobal.fn();

                const result = await manager[`${method}`]({ req, ...ids });

                expect(result).toBe(json);
                expect(mockAdminWriteRunner.runAsync).toHaveBeenCalledTimes(1);
                expect(mockAdminWriteRunner.runAsync).toHaveBeenCalledWith({
                    operation,
                    req,
                    input: ids
                });
                expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
                expect(mockCompositionGenerationEventProducer.produceEventAsync).not.toHaveBeenCalled();
            }
        );

        test.each([
            [
                'createPersonToPatientLinkAsync',
                { externalPersonId: PERSON_UUID, patientId: PATIENT_UUID },
                true
            ],
            [
                'removePersonToPatientLinkAsync',
                { personId: PERSON_UUID, patientId: PATIENT_UUID },
                false
            ]
        ])(
            '%s sends the runner\'s link event once',
            async (method, ids, isLinking) => {
                const json = { message: 'synthetic' };
                const linkEvent = { personId: PERSON_UUID, patientId: PATIENT_UUID, isLinking };
                mockAdminWriteRunner.runAsync.mockResolvedValue({ json, linkEvent });

                const result = await manager[`${method}`]({ req, ...ids });

                expect(result).toBe(json);
                expect(mockCompositionGenerationEventProducer.produceEventAsync).toHaveBeenCalledTimes(1);
                expect(mockCompositionGenerationEventProducer.produceEventAsync).toHaveBeenCalledWith({
                    personId: PERSON_UUID,
                    isLinking
                });
            }
        );

        test('an error from the runner is rethrown and no link event is sent', async () => {
            const error = new Error('synthetic runner failure');
            mockAdminWriteRunner.runAsync.mockRejectedValue(error);

            await expect(
                manager.createPersonToPatientLinkAsync({
                    req,
                    externalPersonId: PERSON_UUID,
                    patientId: PATIENT_UUID
                })
            ).rejects.toBe(error);

            expect(mockCompositionGenerationEventProducer.produceEventAsync).not.toHaveBeenCalled();
        });

        const PARENT_UUID = '00000000-0000-4000-8000-0000000000d1';
        const OTHER_PARENT_UUID = '00000000-0000-4000-8000-0000000000d2';

        /**
         * Sets up a stored Person to delete, `person-1` with `PERSON_UUID`, and two parent Persons
         * that link to it, each with an `id` that differs from its `_uuid`. The runner answers
         * each removal with the message the admin operation gives.
         */
        function setUpPersonWithParents () {
            const parents = [
                { id: 'parent-1', _uuid: PARENT_UUID },
                { id: 'parent-2', _uuid: OTHER_PARENT_UUID }
            ];
            const cursor = {
                hasNext: jestGlobal.fn(async () => parents.length > 0),
                next: jestGlobal.fn(async () => parents.shift())
            };
            mockAccessFilteredFinder.findAsync.mockResolvedValue([
                { id: 'person-1', _uuid: PERSON_UUID, link: [] }
            ]);
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                findAsync: jestGlobal.fn().mockResolvedValue(cursor)
            });
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn().mockResolvedValue(1);
            mockAdminWriteRunner.runAsync.mockImplementation(async ({ input }) => ({
                json: {
                    message: `Removed link from Person/${input.personId} to Person/${input.deletedPersonId}`,
                    personId: input.personId,
                    deletedPersonId: input.deletedPersonId
                },
                linkEvent: null
            }));
        }

        test(
            'deletePersonAsync removes the link of each parent through its cleanup operation, by the parent\'s _uuid, and answers with the parent\'s id',
            async () => {
                setUpPersonWithParents();

                const result = await manager.deletePersonAsync({ req, requestId: 'req-1', personId: 'person-1' });

                expect(mockAdminWriteRunner.runAsync.mock.calls.map(([args]) => args)).toStrictEqual(
                    [PARENT_UUID, OTHER_PARENT_UUID].map((personId) => ({
                        operation: 'removeLinkToDeletedPerson',
                        req,
                        input: { personId, deletedPersonId: 'person-1' }
                    }))
                );
                expect(result.deletedCount).toBe(1);
                expect(result.linksRemoved).toStrictEqual(['parent-1', 'parent-2'].map((id) => ({
                    message: `Removed link from Person/${id} to Person/person-1`,
                    bwellPersonId: id,
                    externalPersonId: 'person-1'
                })));
            }
        );
    });

    describe('showPersonToPersonLinkAsync', () => {
        test('strips Person/ prefix', async () => {
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(null),
                findAsync: jestGlobal.fn().mockResolvedValue({ toArrayAsync: jestGlobal.fn().mockResolvedValue([]) })
            });

            const result = await manager.showPersonToPersonLinkAsync({ bwellPersonId: 'Person/person-1' });
            expect(result.id).toBe('person-1');
            expect(result.source).toBe('[Resource missing]');
        });
    });

    describe('findPersonAndChildrenAsync', () => {
        test('returns resource missing when person not found', async () => {
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(null),
                findAsync: jestGlobal.fn().mockResolvedValue({ toArrayAsync: jestGlobal.fn().mockResolvedValue([]) })
            });

            const result = await manager.findPersonAndChildrenAsync({ personId: 'missing', level: 1 });
            expect(result.id).toBe('missing');
            expect(result.source).toBe('[Resource missing]');
        });

        test('returns person with patient children', async () => {
            const person = {
                id: 'person-1',
                resourceType: 'Person',
                meta: {
                    source: 'http://source.com',
                    security: [
                        { system: 'https://www.icanbwell.com/owner', code: 'owner-1' },
                        { system: 'https://www.icanbwell.com/access', code: 'access-1' }
                    ]
                },
                link: [
                    { target: { reference: 'Patient/patient-1', type: 'Patient' } }
                ]
            };
            const patient = {
                id: 'patient-1',
                resourceType: 'Patient',
                meta: {
                    source: 'http://patient-source.com',
                    security: [
                        { system: 'https://www.icanbwell.com/owner', code: 'owner-2' }
                    ]
                }
            };

            const personQueryManager = {
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(person),
                findAsync: jestGlobal.fn().mockResolvedValue({ toArrayAsync: jestGlobal.fn().mockResolvedValue([]) })
            };
            const patientQueryManager = {
                findAsync: jestGlobal.fn().mockResolvedValue({ toArrayAsync: jestGlobal.fn().mockResolvedValue([patient]) })
            };

            mockDatabaseQueryFactory.createQuery = jestGlobal.fn()
                .mockReturnValueOnce(personQueryManager) // Person query for fastFindOneAsync
                .mockReturnValueOnce(patientQueryManager); // Patient query for children

            const result = await manager.findPersonAndChildrenAsync({ personId: 'person-1', level: 1 });

            expect(result.id).toBe('person-1');
            expect(result.source).toBe('http://source.com');
            expect(result.owner).toEqual(['owner-1']);
            expect(result.access).toEqual(['access-1']);
            expect(result.children).toHaveLength(1);
            expect(result.children[0].id).toBe('patient-1');
        });

        test('marks missing patients in children', async () => {
            const person = {
                id: 'person-1',
                resourceType: 'Person',
                meta: { source: 'src' },
                link: [
                    { target: { reference: 'Patient/patient-1' } },
                    { target: { reference: 'Patient/patient-missing' } }
                ]
            };
            const patient = {
                id: 'patient-1',
                resourceType: 'Patient',
                meta: { source: 'src' }
            };

            const personQueryManager = {
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(person),
                findAsync: jestGlobal.fn().mockResolvedValue({ toArrayAsync: jestGlobal.fn().mockResolvedValue([]) })
            };
            const patientQueryManager = {
                findAsync: jestGlobal.fn().mockResolvedValue({ toArrayAsync: jestGlobal.fn().mockResolvedValue([patient]) })
            };

            mockDatabaseQueryFactory.createQuery = jestGlobal.fn()
                .mockReturnValueOnce(personQueryManager)
                .mockReturnValueOnce(patientQueryManager);

            const result = await manager.findPersonAndChildrenAsync({ personId: 'person-1', level: 1 });

            expect(result.children).toHaveLength(2);
            const missingChild = result.children.find(c => c.id === 'patient-missing');
            expect(missingChild.source).toBe('[Resource missing]');
        });

        test('includes parent persons at level 1', async () => {
            const person = {
                id: 'person-1',
                resourceType: 'Person',
                meta: { source: 'src' },
                link: []
            };
            const parentPerson = {
                id: 'parent-1',
                resourceType: 'Person',
                meta: { source: 'parent-src', security: [] }
            };

            const personQueryManager = {
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(person),
                findAsync: jestGlobal.fn().mockResolvedValue({ toArrayAsync: jestGlobal.fn().mockResolvedValue([parentPerson]) })
            };

            mockDatabaseQueryFactory.createQuery = jestGlobal.fn()
                .mockReturnValueOnce(personQueryManager);

            const result = await manager.findPersonAndChildrenAsync({ personId: 'person-1', level: 1 });

            expect(result.parents).toHaveLength(1);
            expect(result.parents[0].id).toBe('parent-1');
        });

        test('does not include parents at level > 1', async () => {
            const person = {
                id: 'person-1',
                resourceType: 'Person',
                meta: { source: 'src' },
                link: []
            };

            const personQueryManager = {
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(person),
                findAsync: jestGlobal.fn().mockResolvedValue({ toArrayAsync: jestGlobal.fn().mockResolvedValue([]) })
            };

            mockDatabaseQueryFactory.createQuery = jestGlobal.fn()
                .mockReturnValueOnce(personQueryManager);

            const result = await manager.findPersonAndChildrenAsync({ personId: 'person-1', level: 2 });

            expect(result.parents).toBeUndefined();
        });

        test('returns result without children when person has no links', async () => {
            const person = {
                id: 'person-1',
                resourceType: 'Person',
                meta: { source: 'src', security: [] },
                link: null
            };

            const personQueryManager = {
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(person),
                findAsync: jestGlobal.fn().mockResolvedValue({ toArrayAsync: jestGlobal.fn().mockResolvedValue([]) })
            };

            mockDatabaseQueryFactory.createQuery = jestGlobal.fn()
                .mockReturnValueOnce(personQueryManager);

            const result = await manager.findPersonAndChildrenAsync({ personId: 'person-1', level: 1 });

            expect(result.children).toBeUndefined();
        });

        test('handles empty meta.security gracefully', async () => {
            const person = {
                id: 'person-1',
                resourceType: 'Person',
                meta: { source: 'src' },
                link: []
            };

            const personQueryManager = {
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(person),
                findAsync: jestGlobal.fn().mockResolvedValue({ toArrayAsync: jestGlobal.fn().mockResolvedValue([]) })
            };

            mockDatabaseQueryFactory.createQuery = jestGlobal.fn()
                .mockReturnValueOnce(personQueryManager);

            const result = await manager.findPersonAndChildrenAsync({ personId: 'person-1', level: 1 });

            expect(result.owner).toEqual([]);
            expect(result.access).toEqual([]);
        });
    });

    describe('deletePersonAsync', () => {
        test('returns 0 deleted count when person not found', async () => {
            const mockCursor = {
                hasNext: jestGlobal.fn().mockResolvedValue(false),
                next: jestGlobal.fn()
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                findAsync: jestGlobal.fn().mockResolvedValue(mockCursor)
            });

            const result = await manager.deletePersonAsync({
                req: {},
                requestId: 'req-1',
                personId: 'person-1'
            });

            expect(result.deletedCount).toBe(0);
        });

        test('deletes person and returns count', async () => {
            const personToDelete = {
                id: 'person-1',
                _uuid: 'person-uuid-1',
                link: []
            };
            const mockCursor = {
                hasNext: jestGlobal.fn().mockResolvedValue(false),
                next: jestGlobal.fn()
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                findAsync: jestGlobal.fn().mockResolvedValue(mockCursor)
            });
            mockAccessFilteredFinder.findAsync.mockResolvedValue([personToDelete]);
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn().mockResolvedValue(1);

            const result = await manager.deletePersonAsync({
                req: {},
                requestId: 'req-1',
                personId: 'person-1'
            });

            expect(result.deletedCount).toBe(1);
            expect(mockRemoveHelper.deleteManyAsync).toHaveBeenCalled();
        });

        test('removes links from parent persons before deletion', async () => {
            const personToDelete = {
                id: 'person-1',
                _uuid: 'person-uuid-1',
                link: []
            };
            const parentPerson = {
                id: 'parent-1',
                _uuid: 'parent-uuid-1',
                link: [{ target: { reference: 'Person/person-1', _uuid: 'Person/person-1' } }]
            };

            const mockCursor = {
                hasNext: jestGlobal.fn()
                    .mockResolvedValueOnce(true)
                    .mockResolvedValueOnce(false),
                next: jestGlobal.fn()
                    .mockResolvedValueOnce(parentPerson)
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                findAsync: jestGlobal.fn().mockResolvedValue(mockCursor)
            });
            mockAccessFilteredFinder.findAsync.mockResolvedValue([personToDelete]);
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn().mockResolvedValue(1);
            mockAdminWriteRunner.runAsync.mockResolvedValue({
                json: {
                    message: 'Removed link from Person/parent-uuid-1 to Person/person-1',
                    personId: 'parent-uuid-1',
                    deletedPersonId: 'person-1'
                },
                linkEvent: null
            });

            const result = await manager.deletePersonAsync({
                req: {},
                requestId: 'req-1',
                personId: 'person-1'
            });

            expect(result.deletedCount).toBe(1);
            expect(result.linksRemoved).toStrictEqual([{
                message: 'Removed link from Person/parent-1 to Person/person-1',
                bwellPersonId: 'parent-1',
                externalPersonId: 'person-1'
            }]);
            expect(mockAdminWriteRunner.runAsync).toHaveBeenCalledTimes(1);
        });

        test('a failed removal of a parent\'s link is thrown, and the Person is not deleted', async () => {
            const mockCursor = {
                hasNext: jestGlobal.fn().mockResolvedValueOnce(true),
                next: jestGlobal.fn().mockResolvedValueOnce({ id: 'parent-1', _uuid: 'parent-uuid-1' })
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                findAsync: jestGlobal.fn().mockResolvedValue(mockCursor)
            });
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn();
            const failure = new Error('synthetic removal failure');
            mockAdminWriteRunner.runAsync.mockRejectedValue(failure);

            await expect(
                manager.deletePersonAsync({ req: {}, requestId: 'req-1', personId: 'person-1' })
            ).rejects.toBe(failure);

            expect(mockRemoveHelper.deleteManyAsync).not.toHaveBeenCalled();
        });

        test('looks up the Person to delete through the caller\'s access filter for delete', async () => {
            const mockCursor = {
                hasNext: jestGlobal.fn().mockResolvedValue(false),
                next: jestGlobal.fn()
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                findAsync: jestGlobal.fn().mockResolvedValue(mockCursor)
            });
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn();

            const result = await manager.deletePersonAsync({
                req: {},
                requestId: 'req-1',
                personId: 'Person/person-1'
            });

            expect(mockAccessFilteredFinder.findAsync).toHaveBeenCalledWith(expect.objectContaining({
                requestInfo: { requestId: 'req-1' },
                resourceType: 'Person',
                parsedArgs: expect.objectContaining({ id: 'person-1' }),
                accessRequested: 'd',
                limit: 2
            }));
            expect(result.deletedCount).toBe(0);
            expect(mockRemoveHelper.deleteManyAsync).not.toHaveBeenCalled();
        });

        test.each([
            ['a comma, which the search reads as two ids', 'person-1,person-2'],
            ['a backslash, the search escape character', 'person-1\\,x'],
            ['more than one |', 'person-1|tenant-a|x'],
            ['nothing before its |', '|tenant-a'],
            ['nothing after its |', 'person-1|']
        ])('rejects an id with %s with a 400 before any lookup or link removal', async (_, personId) => {
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn();
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn();

            const error = await manager.deletePersonAsync({ req: {}, requestId: 'req-1', personId })
                .catch((e) => e);

            expect(error.statusCode).toBe(400);

            expect(mockAccessFilteredFinder.findAsync).not.toHaveBeenCalled();
            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
            expect(mockAdminWriteRunner.runAsync).not.toHaveBeenCalled();
            expect(mockRemoveHelper.deleteManyAsync).not.toHaveBeenCalled();
        });

        test('rejects a plain id that matches more than one Person with a 400 that asks for the _uuid, and changes nothing', async () => {
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn();
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn();
            mockAccessFilteredFinder.findAsync.mockResolvedValue([
                { id: 'person-1', _uuid: 'person-uuid-a' },
                { id: 'person-1', _uuid: 'person-uuid-b' }
            ]);

            const error = await manager.deletePersonAsync({ req: {}, requestId: 'req-1', personId: 'person-1' })
                .catch((e) => e);

            expect(error.statusCode).toBe(400);
            expect(error.message).toBe('The id matches more than one Person; pass the _uuid');

            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
            expect(mockAdminWriteRunner.runAsync).not.toHaveBeenCalled();
            expect(mockRemoveHelper.deleteManyAsync).not.toHaveBeenCalled();
        });

        test('rejects a _uuid that matches more than one Person with a server error', async () => {
            const uuid = generateUUIDv5('person-1|tenant-a');
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn();
            mockAccessFilteredFinder.findAsync.mockResolvedValue([{ _uuid: uuid }, { _uuid: uuid }]);

            const error = await manager.deletePersonAsync({ req: {}, requestId: 'req-1', personId: uuid })
                .catch((e) => e);

            expect(error.message).toBe(`Multiple resources found with _uuid Person/${uuid}`);
            expect(error.statusCode).toBeUndefined();
            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
        });

        test('removes no link when the lookup is refused', async () => {
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn();
            const refusal = Object.assign(new Error('synthetic refusal'), { statusCode: 403 });
            mockAccessFilteredFinder.findAsync.mockRejectedValue(refusal);

            await expect(
                manager.deletePersonAsync({ req: {}, requestId: 'req-1', personId: 'person-1' })
            ).rejects.toBe(refusal);

            expect(mockDatabaseQueryFactory.createQuery).not.toHaveBeenCalled();
            expect(mockAdminWriteRunner.runAsync).not.toHaveBeenCalled();
        });

        test('finds an id|authority by its _uuid and removes only the links to that _uuid', async () => {
            const uuid = generateUUIDv5('person-1|tenant-a');
            const personToDelete = { id: 'person-1', _uuid: uuid };
            const parentPerson = { id: 'parent-1', _uuid: 'parent-uuid-1' };
            const linkQueryFindAsync = jestGlobal.fn().mockResolvedValue({
                hasNext: jestGlobal.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false),
                next: jestGlobal.fn().mockResolvedValueOnce(parentPerson)
            });
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({ findAsync: linkQueryFindAsync });
            mockAccessFilteredFinder.findAsync.mockResolvedValue([personToDelete]);
            mockAdminWriteRunner.runAsync.mockResolvedValue({ json: {}, linkEvent: null });
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn().mockResolvedValue(1);

            const result = await manager.deletePersonAsync({
                req: {},
                requestId: 'req-1',
                personId: 'person-1|tenant-a'
            });

            expect(mockAccessFilteredFinder.findAsync).toHaveBeenCalledWith(expect.objectContaining({
                parsedArgs: expect.objectContaining({ id: uuid })
            }));
            expect(linkQueryFindAsync).toHaveBeenCalledWith({
                query: { 'link.target._uuid': `Person/${uuid}` }
            });
            expect(mockAdminWriteRunner.runAsync).toHaveBeenCalledWith(expect.objectContaining({
                operation: 'removeLinkToDeletedPerson',
                input: { personId: 'parent-uuid-1', deletedPersonId: uuid }
            }));
            expect(result.deletedCount).toBe(1);
            expect(mockRemoveHelper.deleteManyAsync).toHaveBeenCalledWith(expect.objectContaining({
                resources: [personToDelete]
            }));
        });

        test('strips Person/ prefix from personId', async () => {
            const mockCursor = {
                hasNext: jestGlobal.fn().mockResolvedValue(false),
                next: jestGlobal.fn()
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                findAsync: jestGlobal.fn().mockResolvedValue(mockCursor)
            });

            const result = await manager.deletePersonAsync({
                req: {},
                requestId: 'req-1',
                personId: 'Person/person-1'
            });

            expect(result.deletedCount).toBe(0);
        });

        test('calls postSaveProcessor.afterSaveAsync after deletion', async () => {
            const personToDelete = {
                id: 'person-1',
                _uuid: 'person-uuid-1',
                link: []
            };
            const mockCursor = {
                hasNext: jestGlobal.fn().mockResolvedValue(false),
                next: jestGlobal.fn()
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                findAsync: jestGlobal.fn().mockResolvedValue(mockCursor)
            });
            mockAccessFilteredFinder.findAsync.mockResolvedValue([personToDelete]);
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn().mockResolvedValue(1);

            await manager.deletePersonAsync({
                req: {},
                requestId: 'req-1',
                personId: 'person-1'
            });

            expect(mockPostSaveProcessor.afterSaveAsync).toHaveBeenCalledWith(expect.objectContaining({
                requestId: 'req-1',
                eventType: 'U',
                resourceType: 'Person',
                doc: personToDelete
            }));
        });
    });
});
