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
const { AdminResourceWriter } = require('../../../admin/adminResourceWriter');
const { FhirOperationsManager } = require('../../../operations/fhirOperationsManager');
const { PostSaveProcessor } = require('../../../dataLayer/postSaveProcessor');
const { RemoveHelper } = require('../../../operations/remove/removeHelper');
const { PatientPersonManualLinkingEventProducer } = require('../../../utils/patientPersonManualLinkingEventProducer');
const { AdminWriteRunner } = require('../../../admin/adminWriteRunner');

function createMockInstance (ClassType) {
    const instance = Object.create(ClassType.prototype);
    return instance;
}

describe('AdminPersonPatientLinkManager', () => {
    let manager;
    let mockDatabaseQueryFactory;
    let mockAdminResourceWriter;
    let mockFhirOperationsManager;
    let mockPostSaveProcessor;
    let mockRemoveHelper;
    let mockPatientPersonManualLinkingEventProducer;
    let mockAdminWriteRunner;

    beforeEach(() => {
        mockDatabaseQueryFactory = createMockInstance(DatabaseQueryFactory);
        mockAdminResourceWriter = createMockInstance(AdminResourceWriter);
        mockAdminResourceWriter.writeAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mockFhirOperationsManager = createMockInstance(FhirOperationsManager);
        mockPostSaveProcessor = createMockInstance(PostSaveProcessor);
        mockRemoveHelper = createMockInstance(RemoveHelper);
        mockPatientPersonManualLinkingEventProducer = createMockInstance(PatientPersonManualLinkingEventProducer);

        mockFhirOperationsManager.getRequestInfo = jestGlobal.fn().mockReturnValue({ requestId: 'req-1' });
        mockPostSaveProcessor.afterSaveAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mockPatientPersonManualLinkingEventProducer.produceEventAsync = jestGlobal.fn().mockResolvedValue(undefined);
        mockAdminWriteRunner = createMockInstance(AdminWriteRunner);
        mockAdminWriteRunner.runAsync = jestGlobal.fn();

        manager = new AdminPersonPatientLinkManager({
            databaseQueryFactory: mockDatabaseQueryFactory,
            adminResourceWriter: mockAdminResourceWriter,
            fhirOperationsManager: mockFhirOperationsManager,
            postSaveProcessor: mockPostSaveProcessor,
            removeHelper: mockRemoveHelper,
            patientPersonManualLinkingEventProducer: mockPatientPersonManualLinkingEventProducer,
            adminWriteRunner: mockAdminWriteRunner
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
                expect(mockAdminResourceWriter.writeAsync).not.toHaveBeenCalled();
                expect(mockPatientPersonManualLinkingEventProducer.produceEventAsync).not.toHaveBeenCalled();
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
                expect(mockPatientPersonManualLinkingEventProducer.produceEventAsync).toHaveBeenCalledTimes(1);
                expect(mockPatientPersonManualLinkingEventProducer.produceEventAsync).toHaveBeenCalledWith({
                    personId: PERSON_UUID,
                    patientId: PATIENT_UUID,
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

            expect(mockPatientPersonManualLinkingEventProducer.produceEventAsync).not.toHaveBeenCalled();
        });

        const PARENT_UUID = '00000000-0000-4000-8000-0000000000d1';
        const OTHER_PARENT_UUID = '00000000-0000-4000-8000-0000000000d2';

        /**
         * Sets up a stored Person to delete, `person-1` with `PERSON_UUID`, and two parent Persons
         * that link to it and to one other Person, each with an `id` that differs from its `_uuid`
         * and found by its `_sourceId`. Returns the query manager's `fastFindOneAsync` mock.
         * @returns {Function}
         */
        function setUpPersonWithParents () {
            const parentsBySourceId = {
                'parent-1': { id: 'parent-1', _uuid: PARENT_UUID },
                'parent-2': { id: 'parent-2', _uuid: OTHER_PARENT_UUID }
            };
            for (const parent of Object.values(parentsBySourceId)) {
                parent.link = [
                    { target: { reference: 'Person/person-1' } },
                    { target: { reference: 'Person/other-person' } }
                ];
            }
            const parents = Object.values(parentsBySourceId);
            const cursor = {
                hasNext: jestGlobal.fn(async () => parents.length > 0),
                next: jestGlobal.fn(async () => parents.shift())
            };
            const fastFindOneAsync = jestGlobal.fn(async ({ query }) => (
                query._sourceId
                    ? parentsBySourceId[query._sourceId]
                    : { id: 'person-1', _uuid: PERSON_UUID, link: [] }
            ));
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync,
                findAsync: jestGlobal.fn().mockResolvedValue(cursor)
            });
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn().mockResolvedValue(1);
            return fastFindOneAsync;
        }

        test(
            'deletePersonAsync removes each parent link through the admin resource writer by the parent\'s id and the given person id',
            async () => {
                const fastFindOneAsync = setUpPersonWithParents();

                const result = await manager.deletePersonAsync({ req, requestId: 'req-1', personId: 'person-1' });

                expect(mockAdminWriteRunner.runAsync).not.toHaveBeenCalled();
                expect(fastFindOneAsync.mock.calls.map(([args]) => args.query)).toStrictEqual([
                    { _sourceId: 'parent-1' },
                    { _sourceId: 'parent-2' },
                    { id: 'person-1' }
                ]);
                expect(
                    mockAdminResourceWriter.writeAsync.mock.calls.map(([args]) => ({
                        id: args.resource.id,
                        link: args.resource.link,
                        smartMerge: args.smartMerge
                    }))
                ).toStrictEqual(['parent-1', 'parent-2'].map((id) => ({
                    id,
                    link: [{ target: { reference: 'Person/other-person' } }],
                    smartMerge: false
                })));
                expect(result.deletedCount).toBe(1);
                expect(result.linksRemoved).toStrictEqual(['parent-1', 'parent-2'].map((id) => ({
                    message: `Removed link from Person/${id} to Person/person-1`,
                    bwellPersonId: id,
                    externalPersonId: 'person-1'
                })));
            }
        );
    });

    describe('removePersonToPersonLinkThroughWriterAsync', () => {
        test('returns message when person not found', async () => {
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(null)
            });

            const result = await manager.removePersonToPersonLinkThroughWriterAsync({
                req: {},
                bwellPersonId: 'person-1',
                externalPersonId: 'person-2'
            });

            expect(result.message).toContain('No Person found');
        });

        test('returns message when no link exists (link array present but no match)', async () => {
            const existingPerson = {
                id: 'person-1',
                link: [{ target: { reference: 'Person/person-3', _uuid: 'Person/uuid-3' } }]
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(existingPerson)
            });

            const result = await manager.removePersonToPersonLinkThroughWriterAsync({
                req: {},
                bwellPersonId: 'person-1',
                externalPersonId: 'person-2'
            });

            expect(result.message).toContain('No Link exists');
        });

        test('returns no link message when person has no link array', async () => {
            const existingPerson = { id: 'person-1', link: null };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(existingPerson)
            });

            const result = await manager.removePersonToPersonLinkThroughWriterAsync({
                req: {},
                bwellPersonId: 'person-1',
                externalPersonId: 'person-2'
            });

            expect(result.message).toContain('No Link exists');
        });

        test('removes link when it exists by reference', async () => {
            const existingPerson = {
                id: 'person-1',
                link: [
                    { target: { reference: 'Person/person-2', _uuid: 'Person/uuid-2' } },
                    { target: { reference: 'Person/person-3', _uuid: 'Person/uuid-3' } }
                ]
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(existingPerson)
            });

            const result = await manager.removePersonToPersonLinkThroughWriterAsync({
                req: {},
                bwellPersonId: 'person-1',
                externalPersonId: 'person-2'
            });

            expect(result.message).toContain('Removed link');
            expect(existingPerson.link.length).toBe(1);
            expect(existingPerson.link[0].target.reference).toBe('Person/person-3');
        });

        test('removes link when matched by _uuid', async () => {
            const existingPerson = {
                id: 'person-1',
                link: [
                    { target: { reference: 'Person/other-ref', _uuid: 'Person/person-2' } }
                ]
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(existingPerson)
            });

            const result = await manager.removePersonToPersonLinkThroughWriterAsync({
                req: {},
                bwellPersonId: 'person-1',
                externalPersonId: 'person-2'
            });

            expect(result.message).toContain('Removed link');
            expect(existingPerson.link.length).toBe(0);
        });

        test('strips Person/ prefix from ids', async () => {
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(null)
            });

            const result = await manager.removePersonToPersonLinkThroughWriterAsync({
                req: {},
                bwellPersonId: 'Person/person-1',
                externalPersonId: 'Person/person-2'
            });

            expect(result.bwellPersonId).toBe('person-1');
            expect(result.externalPersonId).toBe('person-2');
        });

        test('writes the Person without the link through the admin resource writer using replace semantics', async () => {
            const existingPerson = {
                id: 'person-1',
                link: [{ target: { reference: 'Person/person-2', _uuid: 'Person/uuid-2' } }]
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(existingPerson)
            });

            await manager.removePersonToPersonLinkThroughWriterAsync({
                req: {},
                bwellPersonId: 'person-1',
                externalPersonId: 'person-2'
            });

            expect(mockAdminResourceWriter.writeAsync).toHaveBeenCalledTimes(1);
            expect(mockAdminResourceWriter.writeAsync).toHaveBeenCalledWith({
                requestInfo: { requestId: 'req-1' },
                base_version: '4_0_0',
                resourceType: 'Person',
                resource: existingPerson,
                smartMerge: false
            });
            expect(existingPerson.link).toEqual([]);
            expect(mockPostSaveProcessor.afterSaveAsync).not.toHaveBeenCalled();
        });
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
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(null),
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
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(personToDelete),
                findAsync: jestGlobal.fn().mockResolvedValue(mockCursor)
            });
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
                fastFindOneAsync: jestGlobal.fn()
                    .mockResolvedValueOnce(parentPerson)
                    .mockResolvedValueOnce(personToDelete),
                findAsync: jestGlobal.fn().mockResolvedValue(mockCursor)
            });
            mockRemoveHelper.deleteManyAsync = jestGlobal.fn().mockResolvedValue(1);

            const result = await manager.deletePersonAsync({
                req: {},
                requestId: 'req-1',
                personId: 'person-1'
            });

            expect(result.deletedCount).toBe(1);
            expect(result.linksRemoved).toBeDefined();
            expect(result.linksRemoved.length).toBe(1);
            expect(result.linksRemoved[0].message).toContain('Removed link from Person/parent-1');
            expect(mockAdminResourceWriter.writeAsync).toHaveBeenCalledWith(
                expect.objectContaining({
                    resourceType: 'Person',
                    smartMerge: false,
                    resource: expect.objectContaining({ id: 'parent-1', link: [] })
                })
            );
        });

        test('strips Person/ prefix from personId', async () => {
            const mockCursor = {
                hasNext: jestGlobal.fn().mockResolvedValue(false),
                next: jestGlobal.fn()
            };
            mockDatabaseQueryFactory.createQuery = jestGlobal.fn().mockReturnValue({
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(null),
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
                fastFindOneAsync: jestGlobal.fn().mockResolvedValue(personToDelete),
                findAsync: jestGlobal.fn().mockResolvedValue(mockCursor)
            });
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
