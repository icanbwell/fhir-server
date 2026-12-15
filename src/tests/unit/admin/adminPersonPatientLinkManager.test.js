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
const { BadRequestError, NotFoundError } = require('../../../utils/httpErrors');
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
        mockR4ArgsParser = {
            parseArgs: jestGlobal.fn(({ resourceType, args }) => ({ resourceType, args }))
        };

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
         * Sets up a Person to delete that the caller can delete, `person-1` with `PERSON_UUID`,
         * and two parent Persons that link to it, each with an `id` that differs from its `_uuid`.
         * The runner answers each removal with the message the admin operation gives. Returns the
         * query manager's `fastFindOneAsync` mock.
         * @returns {Function}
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
            mockAccessFilteredFinder.findAsync.mockResolvedValue([{ id: 'person-1', _uuid: PERSON_UUID }]);
            const fastFindOneAsync = jestGlobal.fn(async () => (
                { id: 'person-1', _uuid: PERSON_UUID, link: [] }
            ));
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync,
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
            return fastFindOneAsync;
        }

        test(
            'deletePersonAsync removes the link of each parent through its cleanup operation, by the parent\'s and the deleted Person\'s _uuid, and answers with the parent\'s id',
            async () => {
                const fastFindOneAsync = setUpPersonWithParents();

                const result = await manager.deletePersonAsync({ req, requestId: 'req-1', personId: 'person-1' });

                expect(fastFindOneAsync.mock.calls.map(([args]) => args.query)).toStrictEqual([
                    { _uuid: PERSON_UUID }
                ]);
                expect(mockAdminWriteRunner.runAsync.mock.calls.map(([args]) => args)).toStrictEqual(
                    [PARENT_UUID, OTHER_PARENT_UUID].map((personId) => ({
                        operation: 'removeLinkToDeletedPerson',
                        req,
                        input: { personId, deletedPersonId: PERSON_UUID }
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
        const PERSON_UUID = '00000000-0000-4000-8000-0000000000e1';
        const OTHER_PERSON_UUID = '00000000-0000-4000-8000-0000000000e2';
        const PARENT_UUID = '00000000-0000-4000-8000-0000000000f1';

        /**
         * Sets up the Person query manager: `fastFindOneAsync` answers with the stored Person, or
         * null, and `findAsync` with a cursor over the parent Persons. Returns the query manager.
         * @param {Object|null} storedPerson
         * @param {Object[]} [parents]
         * @returns {{fastFindOneAsync: Function, findAsync: Function}}
         */
        function setUpStore ({ storedPerson, parents = [] }) {
            const remainingParents = [...parents];
            const cursor = {
                hasNext: jestGlobal.fn(async () => remainingParents.length > 0),
                next: jestGlobal.fn(async () => remainingParents.shift())
            };
            const queryManager = {
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(storedPerson),
                findAsync: jestGlobal.fn().mockResolvedValue(cursor)
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue(queryManager);
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn().mockResolvedValue(1);
            mockAdminWriteRunner.runAsync.mockResolvedValue({ json: {}, linkEvent: null });
            return queryManager;
        }

        test.each([
            ['a plain id', 'person-1', 'person-1'],
            ['a plain id with a Person/ prefix', 'Person/person-1', 'person-1'],
            ['a _uuid', PERSON_UUID, PERSON_UUID],
            ['an id|authority', 'person-1|tenant-a', generateUUIDv5('person-1|tenant-a')]
        ])(
            'given %s, looks the Person up with the caller\'s access filter and the d access letter, by the search id parameter',
            async (_label, personId, lookupId) => {
                setUpStore({ storedPerson: null });
                const requestInfo = { requestId: 'req-1' };

                await manager.deletePersonAsync({ req: {}, requestId: 'req-1', personId });

                expect(mockAccessFilteredFinder.findAsync).toHaveBeenCalledWith({
                    requestInfo,
                    base_version: '4_0_0',
                    resourceType: 'Person',
                    parsedArgs: { resourceType: 'Person', args: { base_version: '4_0_0', id: lookupId } },
                    accessRequested: 'd',
                    currentOperationName: 'admin',
                    limit: 2
                });
            }
        );

        test('given a Person the caller can delete, removes the links that name its _uuid, deletes the stored document and sends its change', async () => {
            const storedPerson = { id: 'person-1', _uuid: PERSON_UUID, _sourceAssigningAuthority: 'tenant-a', link: [] };
            mockAccessFilteredFinder.findAsync.mockResolvedValue([{ id: 'person-1', _uuid: PERSON_UUID }]);
            const queryManager = setUpStore({ storedPerson, parents: [{ id: 'parent-1', _uuid: PARENT_UUID }] });
            const req = {};

            const result = await manager.deletePersonAsync({ req, requestId: 'req-1', personId: 'person-1' });

            expect(queryManager.fastFindOneAsync).toHaveBeenCalledWith({ query: { _uuid: PERSON_UUID } });
            expect(queryManager.findAsync).toHaveBeenCalledWith({
                query: { 'link.target._uuid': `Person/${PERSON_UUID}` }
            });
            expect(mockAdminWriteRunner.runAsync).toHaveBeenCalledWith({
                operation: 'removeLinkToDeletedPerson',
                req,
                input: { personId: PARENT_UUID, deletedPersonId: PERSON_UUID }
            });
            expect(mockRemoveHelper.deleteManyAsync).toHaveBeenCalledWith({
                resources: [storedPerson],
                requestInfo: { requestId: 'req-1' },
                base_version: '4_0_0',
                resourceType: 'Person'
            });
            expect(mockPostSaveProcessor.afterSaveAsync).toHaveBeenCalledWith({
                requestId: 'req-1',
                eventType: 'U',
                resourceType: 'Person',
                doc: storedPerson
            });
            expect(result).toStrictEqual({
                deletedCount: 1,
                error: null,
                linksRemoved: [{
                    message: 'Removed link from Person/parent-1 to Person/person-1',
                    bwellPersonId: 'parent-1',
                    externalPersonId: 'person-1'
                }]
            });
        });

        test.each([
            ['a plain id', 'person-1', { id: 'person-1' }],
            ['a _uuid', PERSON_UUID, { _uuid: PERSON_UUID }],
            ['an id|authority', 'person-1|tenant-a', { _uuid: generateUUIDv5('person-1|tenant-a') }]
        ])(
            'given %s of a stored Person the caller cannot delete, throws a 404 and changes nothing',
            async (_label, personId, existenceQuery) => {
                const queryManager = setUpStore({
                    storedPerson: { id: 'person-1', _uuid: PERSON_UUID },
                    parents: [{ id: 'parent-1', _uuid: PARENT_UUID }]
                });

                const error = await manager
                    .deletePersonAsync({ req: {}, requestId: 'req-1', personId })
                    .catch((e) => e);

                expect(error).toBeInstanceOf(NotFoundError);
                expect(error.statusCode).toBe(404);
                expect(queryManager.fastFindOneAsync).toHaveBeenCalledWith({ query: existenceQuery });
                expect(queryManager.findAsync).not.toHaveBeenCalled();
                expect(mockAdminWriteRunner.runAsync).not.toHaveBeenCalled();
                expect(mockRemoveHelper.deleteManyAsync).not.toHaveBeenCalled();
                expect(mockPostSaveProcessor.afterSaveAsync).not.toHaveBeenCalled();
            }
        );

        test('given an id no Person has, removes the links that still name the id sent and deletes nothing', async () => {
            const queryManager = setUpStore({
                storedPerson: null,
                parents: [{ id: 'parent-1', _uuid: PARENT_UUID }]
            });
            const req = {};

            const result = await manager.deletePersonAsync({ req, requestId: 'req-1', personId: 'Person/person-1' });

            expect(queryManager.findAsync).toHaveBeenCalledWith({
                query: { 'link.target.reference': 'Person/person-1' }
            });
            expect(mockAdminWriteRunner.runAsync).toHaveBeenCalledWith({
                operation: 'removeLinkToDeletedPerson',
                req,
                input: { personId: PARENT_UUID, deletedPersonId: 'person-1' }
            });
            expect(mockRemoveHelper.deleteManyAsync).not.toHaveBeenCalled();
            expect(result).toStrictEqual({ deletedCount: 0 });
        });

        test.each([
            ['a plain id', 'person-1', BadRequestError, 400, 'The id matches more than one Person; pass the _uuid'],
            ['a _uuid', PERSON_UUID, Error, undefined, `Multiple resources found with _uuid Person/${PERSON_UUID}`]
        ])(
            'given %s that matches more than one Person the caller can delete, throws and changes nothing',
            async (_label, personId, ErrorType, statusCode, message) => {
                mockAccessFilteredFinder.findAsync.mockResolvedValue([
                    { id: 'person-1', _uuid: PERSON_UUID },
                    { id: 'person-1', _uuid: OTHER_PERSON_UUID }
                ]);
                const queryManager = setUpStore({ storedPerson: null });

                const error = await manager
                    .deletePersonAsync({ req: {}, requestId: 'req-1', personId })
                    .catch((e) => e);

                expect(error).toBeInstanceOf(ErrorType);
                expect(error.statusCode).toBe(statusCode);
                expect(error.message).toBe(message);
                expect(queryManager.findAsync).not.toHaveBeenCalled();
                expect(mockAdminWriteRunner.runAsync).not.toHaveBeenCalled();
                expect(mockRemoveHelper.deleteManyAsync).not.toHaveBeenCalled();
            }
        );

        test('a failed removal of a parent\'s link is thrown, and the Person is not deleted', async () => {
            mockAccessFilteredFinder.findAsync.mockResolvedValue([{ id: 'person-1', _uuid: PERSON_UUID }]);
            setUpStore({
                storedPerson: { id: 'person-1', _uuid: PERSON_UUID },
                parents: [{ id: 'parent-1', _uuid: PARENT_UUID }]
            });
            const failure = new Error('synthetic removal failure');
            mockAdminWriteRunner.runAsync.mockRejectedValue(failure);

            await expect(
                manager.deletePersonAsync({ req: {}, requestId: 'req-1', personId: 'person-1' })
            ).rejects.toBe(failure);

            expect(mockRemoveHelper.deleteManyAsync).not.toHaveBeenCalled();
        });
    });
});
