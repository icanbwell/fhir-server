const observation = require('./fixtures/observation.json');
const consent = require('./fixtures/consent.json');
const { describe, beforeEach, afterEach, beforeAll, afterAll, jest, test, expect } = require('@jest/globals');
const { commonBeforeEach, commonAfterEach, getTestRequestInfo } = require('../../common');
const { createTestContainer } = require('../../createTestContainer');
const { ChangeEventProducer } = require('../../../../utils/changeEventProducer');
const { Collection, MongoInvalidArgumentError } = require('mongodb');
const { PostSaveProcessor } = require('../../../../dataLayer/postSaveProcessor');
const { MONGO_ERROR } = require('../../../../constants');
const { FhirResourceWriteSerializer } = require('../../../../fhir/fhirResourceWriteSerializer');
const { ALL_WRITE_ENRICHMENTS } = require('../../../../fhir/writeEnrichments');
const deepcopy = require('deepcopy');


class MockChangeEventProducer extends ChangeEventProducer {
    /**
     * Constructor
     * @param {KafkaClient} kafkaClient
     * @param {ResourceManager} resourceManager
     * @param {string} fhirResourceChangeTopic
     * @param {RequestSpecificCache} requestSpecificCache
     * @param {ConfigManager} configManager
     */
    constructor ({
                    kafkaClient,
                    resourceManager,
                    fhirResourceChangeTopic,
                    requestSpecificCache,
                    configManager
                }) {
        super({
            kafkaClient,
            resourceManager,
            fhirResourceChangeTopic,
            requestSpecificCache,
            configManager
        });
    }
}

/** Returns a copy of the resource serialized for a write, as the bulk inserter expects it. */
const toWriteDoc = (resource) =>
    FhirResourceWriteSerializer.serialize({ obj: deepcopy(resource), context: { enrich: ALL_WRITE_ENRICHMENTS } });

describe('databaseBulkInserter Tests', () => {
    beforeEach(async () => {
        await commonBeforeEach();
        jest.restoreAllMocks();
    });

    afterEach(async () => {
        await commonAfterEach();
    });
    describe('databaseBulkInserter Tests', () => {
        const base_version = '4_0_0';
        test('execAsync works', async () => {
            const container = createTestContainer((container1) => {
                container1.register(
                    'changeEventProducer',
                    (c) =>
                        new MockChangeEventProducer({
                            kafkaClient: c.kafkaClient,
                            resourceManager: c.resourceManager,
                            fhirResourceChangeTopic: process.env.KAFKA_RESOURCE_CHANGE_TOPIC || 'business.events',
                            configManager: c.configManager,
                            requestSpecificCache: c.requestSpecificCache
                        })
                );
                return container1;
            });

            // noinspection JSCheckFunctionSignatures
            const onResourceChangeAsync = jest
                .spyOn(MockChangeEventProducer.prototype, 'onResourceChangeAsync')
                .mockImplementation(() => {
                });
            /**
             * @type {FastDatabaseBulkInserter}
             */
            const databaseBulkInserter = container.fastDatabaseBulkInserter;
            const requestId = '1234';
            const requestInfo = getTestRequestInfo({ requestId });

            await databaseBulkInserter.insertOneAsync({
                base_version,
                requestInfo,
                resourceType: 'Observation',
                doc: toWriteDoc(observation)
            });
            await databaseBulkInserter.insertOneAsync({
                base_version,
                requestInfo,
                resourceType: 'Consent',
                doc: toWriteDoc(consent)
            });

            // now execute the bulk inserts
            /**
             * @type {MergeResultEntry[]}
             */
            const mergeResults = await databaseBulkInserter.executeAsync({
                requestInfo,
                base_version
            });

            expect(mergeResults.length).toStrictEqual(2);
            expect(mergeResults[0].created).toStrictEqual(true);
            expect(mergeResults[1].created).toStrictEqual(true);

            /**
             * @type {PostRequestProcessor}
             */
            const postRequestProcessor = container.postRequestProcessor;
            await postRequestProcessor.executeAsync({ requestId });
            await postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 20 });

            /**
             * @type {MongoDatabaseManager}
             */
            const mongoDatabaseManager = container.mongoDatabaseManager;
            /**
             * mongo connection
             * @type {import('mongodb').Db}
             */
            const fhirDb = await mongoDatabaseManager.getClientDbAsync();
            // check observations
            const observationCollection = `Observation_${base_version}`;
            const observations = await fhirDb.collection(observationCollection).find().toArray();
            expect(observations.length).toStrictEqual(1);
            expect(observations[0].id).toStrictEqual('2354-InAgeCohort');

            expect(onResourceChangeAsync).toHaveBeenCalledTimes(1);
        });

        test('execAsync handles mongo error', async () => {
            const container = createTestContainer((container1) => {
                container1.register(
                    'changeEventProducer',
                    (c) =>
                        new MockChangeEventProducer({
                            kafkaClient: c.kafkaClient,
                            resourceManager: c.resourceManager,
                            fhirResourceChangeTopic: process.env.KAFKA_RESOURCE_CHANGE_TOPIC || 'business.events',
                            configManager: c.configManager,
                            requestSpecificCache: c.requestSpecificCache
                        })
                );
                return container1;
            });

            // noinspection JSCheckFunctionSignatures
            const onResourceChangeAsync = jest
                .spyOn(MockChangeEventProducer.prototype, 'onResourceChangeAsync')
                .mockImplementation(() => {
                });
            /**
             * @type {MongoDatabaseManager}
             */
            const mongoDatabaseManager = container.mongoDatabaseManager;
            /**
             * mongo connection
             * @type {import('mongodb').Db}
             */
            const fhirDb = await mongoDatabaseManager.getClientDbAsync();
            const base_version = '4_0_0';
            // noinspection JSCheckFunctionSignatures
            jest
                .spyOn(Collection.prototype, 'bulkWrite')
                .mockImplementation(() => {
                    const result = {
                        nMatched: 1,
                        nUpserted: 1,
                        hasWriteErrors: () => true,
                        getWriteErrors: () => [
                            {
                                code: 1,
                                index: 1,
                                errMsg: 'Error msg test',
                                toJSON: () => JSON.parse('{"code": 1, "index": 1, "errMsg": "Error msg test"}')
                            }
                        ]
                    };
                    return result;
                });
            /**
             * @type {FastDatabaseBulkInserter}
             */
            const databaseBulkInserter = container.fastDatabaseBulkInserter;
            const requestId = '1234';
            const requestInfo = getTestRequestInfo({ requestId });

            await databaseBulkInserter.insertOneAsync({
                base_version,
                requestInfo,
                resourceType: 'Observation',
                doc: toWriteDoc(observation)
            });
            await databaseBulkInserter.insertOneAsync({
                base_version,
                requestInfo,
                resourceType: 'Consent',
                doc: toWriteDoc(consent)
            });

            // now execute the bulk inserts
            const result = await databaseBulkInserter.executeAsync({
                requestInfo,
                base_version
            });

            /**
             * @type {PostRequestProcessor}
             */
            const postRequestProcessor = container.postRequestProcessor;
            await postRequestProcessor.executeAsync({ requestId });
            await postRequestProcessor.waitTillDoneAsync({ requestId });

            // Check the result has errors
            expect(result).not.toBeNull();
            expect(result.length).toBeGreaterThanOrEqual(2);

            // check observations
            const observationCollection = `Observation_${base_version}`;
            const observations = await fhirDb.collection(observationCollection).find().toArray();
            expect(observations.length).toStrictEqual(0);

            expect(onResourceChangeAsync).toHaveBeenCalledTimes(1);
        });

        test('execAsync handles thrown mongo error', async () => {
            const container = createTestContainer((container1) => {
                container1.register(
                    'changeEventProducer',
                    (c) =>
                        new MockChangeEventProducer({
                            kafkaClient: c.kafkaClient,
                            resourceManager: c.resourceManager,
                            fhirResourceChangeTopic:
                                process.env.KAFKA_RESOURCE_CHANGE_TOPIC || 'business.events',
                            configManager: c.configManager,
                            requestSpecificCache: c.requestSpecificCache
                        })
                );
                return container1;
            });

            // noinspection JSCheckFunctionSignatures
            const onResourceChangeAsync = jest
                .spyOn(MockChangeEventProducer.prototype, 'onResourceChangeAsync')
                .mockImplementation(() => {});
            /**
             * @type {MongoDatabaseManager}
             */
            const mongoDatabaseManager = container.mongoDatabaseManager;
            /**
             * mongo connection
             * @type {import('mongodb').Db}
             */
            const fhirDb = await mongoDatabaseManager.getClientDbAsync();
            const base_version = '4_0_0';
            // noinspection JSCheckFunctionSignatures
            const mockBulkWrite = jest.spyOn(Collection.prototype, 'bulkWrite');

            mockBulkWrite.mockImplementation((operations) => {
                throw new MongoInvalidArgumentError(MONGO_ERROR.RESOURCE_SIZE_EXCEEDS);
            });

            /**
             * @type {FastDatabaseBulkInserter}
             */
            const databaseBulkInserter = container.fastDatabaseBulkInserter;
            const requestId = '1234';
            const requestInfo = getTestRequestInfo({ requestId });

            await databaseBulkInserter.insertOneAsync({
                base_version,
                requestInfo,
                resourceType: 'Observation',
                doc: toWriteDoc(observation)
            });

            await databaseBulkInserter.insertOneAsync({
                base_version,
                requestInfo,
                resourceType: 'Consent',
                doc: toWriteDoc(consent)
            });

            // now execute the bulk inserts
            const result = await databaseBulkInserter.executeAsync({
                requestInfo,
                base_version
            });

            /**
             * @type {PostRequestProcessor}
             */
            const postRequestProcessor = container.postRequestProcessor;
            await postRequestProcessor.executeAsync({ requestId });
            await postRequestProcessor.waitTillDoneAsync({ requestId });

            // Check the result has errors
            expect(result).not.toBeNull();
            expect(result.length).toBeGreaterThanOrEqual(2);
            expect(result.map((r) => r.toJSON())).toMatchObject([
                {
                    issue: {
                        severity: 'error',
                        code: 'exception',
                        details: {
                            text: 'Error in one of the resources of Observation: MongoInvalidArgumentError: Document is larger than the maximum size 16777216'
                        },
                        diagnostics:
                            'Error in one of the resources of Observation: MongoInvalidArgumentError: Document is larger than the maximum size 16777216'
                    },
                    created: false,
                    id: '2354-InAgeCohort',
                    uuid: 'c5678da4-227a-5d46-9498-58f992804404',
                    resourceType: 'Observation',
                    updated: false,
                    sourceAssigningAuthority: 'A'
                },
                {
                    issue: {
                        severity: 'error',
                        code: 'exception',
                        details: {
                            text: 'Error in one of the resources of Consent: MongoInvalidArgumentError: Document is larger than the maximum size 16777216'
                        },
                        diagnostics:
                            'Error in one of the resources of Consent: MongoInvalidArgumentError: Document is larger than the maximum size 16777216'
                    },
                    created: false,
                    id: '1167dbd7-b5de-4843-b3aa-3804b28a7573',
                    uuid: '1167dbd7-b5de-4843-b3aa-3804b28a7573',
                    resourceType: 'Consent',
                    updated: false,
                    sourceAssigningAuthority: 'client'
                }
            ]);
            // check observations
            const observationCollection = `Observation_${base_version}`;
            const observations = await fhirDb.collection(observationCollection).find().toArray();
            expect(observations.length).toStrictEqual(0);

            expect(onResourceChangeAsync).toHaveBeenCalledTimes(0);
            expect(mockBulkWrite).toHaveBeenCalledTimes(2);
        });

        describe('contextData parameter', () => {
            // Enable ClickHouse for contextData tests
            beforeAll(() => {
                process.env.ENABLE_CLICKHOUSE = '1';
                process.env.MONGO_WITH_CLICKHOUSE_RESOURCES = 'Group';
            });

            afterAll(() => {
                delete process.env.ENABLE_CLICKHOUSE;
                delete process.env.MONGO_WITH_CLICKHOUSE_RESOURCES;
            });

            test.each([
                [
                    'Group resource with contextData',
                    'Group',
                    {
                        id: 'group-1',
                        resourceType: 'Group',
                        type: 'person',
                        actual: true,
                        member: [{ entity: { reference: 'Patient/1' } }],
                        meta: {
                            versionId: '1',
                            security: [
                                { system: 'https://www.icanbwell.com/owner', code: 'test-owner' },
                                { system: 'https://www.icanbwell.com/access', code: 'test-access' }
                            ]
                        }
                    },
                    {
                        groupMembers: [{ entity: { reference: 'Patient/1' } }],
                        resourceType: 'Group',
                        resourceId: 'group-1',
                        useExternalStorage: true
                    },
                    true
                ],
                [
                    'Group resource without contextData',
                    'Group',
                    {
                        id: 'group-2',
                        resourceType: 'Group',
                        type: 'person',
                        actual: true,
                        member: [{ entity: { reference: 'Patient/2' } }],
                        meta: {
                            versionId: '1',
                            security: [
                                { system: 'https://www.icanbwell.com/owner', code: 'test-owner' },
                                { system: 'https://www.icanbwell.com/access', code: 'test-access' }
                            ]
                        }
                    },
                    null,
                    false
                ],
                [
                    'Patient resource with contextData null',
                    'Patient',
                    {
                        id: 'patient-1',
                        resourceType: 'Patient',
                        meta: {
                            versionId: '1',
                            security: [
                                { system: 'https://www.icanbwell.com/owner', code: 'test-owner' },
                                { system: 'https://www.icanbwell.com/access', code: 'test-access' }
                            ]
                        }
                    },
                    null,
                    false
                ]
            ])('%s', async (_, resourceType, doc, contextData, shouldStripMember) => {
                const container = createTestContainer((c) => {
                    // Mock postSaveProcessor to skip ClickHouse writes (unit test for bulk inserter, not integration)
                    c.register('postSaveProcessor', () => new PostSaveProcessor({ handlers: [] }));
                    return c;
                });
                const databaseBulkInserter = container.fastDatabaseBulkInserter;
                const mongoDatabaseManager = container.mongoDatabaseManager;
                const requestId = '1234';
                const requestInfo = getTestRequestInfo({ requestId });

                await databaseBulkInserter.insertOneAsync({
                    base_version,
                    requestInfo,
                    resourceType,
                    doc: toWriteDoc(doc),
                    contextData
                });

                const mergeResults = await databaseBulkInserter.executeAsync({
                    requestInfo,
                    base_version
                });

                expect(mergeResults).not.toBeNull();
                expect(mergeResults.length).toBe(1);
                expect(mergeResults[0].created).toBe(true);

                if (shouldStripMember && resourceType === 'Group') {
                    const fhirDb = await mongoDatabaseManager.getClientDbAsync();
                    const collection = `Group_${base_version}`;
                    const savedGroups = await fhirDb.collection(collection).find({ id: doc.id }).toArray();
                    expect(savedGroups.length).toBe(1);
                    // Member field should be deleted from MongoDB when useExternalStorage is set
                    expect(savedGroups[0].member).toBeUndefined();
                    // externalStorageFields tag should be added to meta.tag
                    const externalStorageTag = (savedGroups[0].meta.tag || []).find(
                        t => t.system === 'https://www.icanbwell.com/externalStorageFields'
                    );
                    expect(externalStorageTag).toBeDefined();
                    expect(externalStorageTag.code).toBe('member');
                }
            });
        });
    });
});
