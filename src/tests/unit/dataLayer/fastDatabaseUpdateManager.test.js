'use strict';

const { describe, test, beforeEach, expect, jest: jestObj } = require('@jest/globals');

// Mock external logging/system calls
jestObj.mock('../../../operations/common/systemEventLogging', () => ({
    logTraceSystemEventAsync: jestObj.fn().mockResolvedValue(undefined)
}));
jestObj.mock('../../../operations/common/logging', () => ({
    logInfo: jestObj.fn(),
    logError: jestObj.fn()
}));

const { FastDatabaseUpdateManager } = require('../../../dataLayer/fastDatabaseUpdateManager');
const { ResourceLocatorFactory } = require('../../../operations/common/resourceLocatorFactory');
const { ResourceMerger } = require('../../../operations/common/resourceMerger');
const { DatabaseQueryFactory } = require('../../../dataLayer/databaseQueryFactory');
const { ConfigManager } = require('../../../utils/configManager');
const { Base64DataManager } = require('../../../dataLayer/base64DataManager');
const { FhirRequestInfo } = require('../../../utils/fhirRequestInfo');
const { RethrownError } = require('../../../utils/rethrownError');
const { generateUUIDv5 } = require('../../../utils/uid.util');
const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');
const { ALL_WRITE_ENRICHMENTS } = require('../../../fhir/writeEnrichments');
const { SecurityTagSystem } = require('../../../utils/securityTagSystem');
const BaseSerializer = require('../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');

BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: [] });

function createPrototypedMock(RealClass) {
    return Object.create(RealClass.prototype);
}

function defineGetter(obj, prop, value) {
    Object.defineProperty(obj, prop, { get: () => value, configurable: true });
}

function createMockFhirRequestInfo(overrides = {}) {
    const info = createPrototypedMock(FhirRequestInfo);
    info.requestId = overrides.requestId || 'test-req-id';
    info.userRequestId = overrides.userRequestId || 'user-req-1';
    info.method = overrides.method || 'PUT';
    info.headers = overrides.headers || { 'origin-service': 'test-service' };
    return info;
}

function createMockDoc(overrides = {}) {
    return {
        id: overrides.id || 'res-1',
        resourceType: overrides.resourceType || 'Patient',
        _uuid: overrides._uuid || 'uuid-res-1',
        _sourceAssigningAuthority: overrides._sourceAssigningAuthority || 'auth1',
        meta: {
            versionId: overrides.versionId || '1',
            source: overrides.source || 'test'
        }
    };
}

function createManager(overrides = {}) {
    const resourceLocatorFactory = createPrototypedMock(ResourceLocatorFactory);
    const mockCollection = {
        insertOne: jestObj.fn().mockResolvedValue({ insertedId: 'id1' }),
        replaceOne: jestObj.fn().mockResolvedValue({ matchedCount: 1, modifiedCount: 1 })
    };
    const mockResourceLocator = {
        getCollectionForResourceAsync: jestObj.fn().mockResolvedValue(mockCollection)
    };
    resourceLocatorFactory.createResourceLocator = jestObj.fn().mockReturnValue(mockResourceLocator);

    const resourceMerger = createPrototypedMock(ResourceMerger);
    resourceMerger.fastMergeResourceAsync = jestObj.fn().mockResolvedValue({
        updatedResource: null
    });
    resourceMerger.fastUpdateMeta = jestObj.fn().mockImplementation(({ patched_resource_incoming }) => patched_resource_incoming);

    const databaseQueryFactory = createPrototypedMock(DatabaseQueryFactory);
    const mockDatabaseQueryManager = {
        fastFindOneAsync: jestObj.fn().mockResolvedValue(null)
    };
    databaseQueryFactory.createQuery = jestObj.fn().mockReturnValue(mockDatabaseQueryManager);

    const configManager = createPrototypedMock(ConfigManager);
    defineGetter(configManager, 'replaceRetries', overrides.replaceRetries || 10);

    const base64DataManager = createPrototypedMock(Base64DataManager);
    base64DataManager.resolveWriteForExternalizedDataChange = jestObj.fn().mockImplementation(
        async (mergeResult) => mergeResult
    );
    base64DataManager.deleteOwnUploadedLiveObjectsAsync = jestObj.fn().mockResolvedValue(undefined);
    base64DataManager.snapshotOwnDocument = jestObj.fn().mockReturnValue(null);

    const inst = new FastDatabaseUpdateManager({
        resourceLocatorFactory,
        resourceMerger,
        resourceType: overrides.resourceType || 'Patient',
        base_version: '4_0_0',
        databaseQueryFactory,
        configManager,
        base64DataManager
    });

    return {
        manager: inst,
        mocks: {
            collection: mockCollection,
            resourceLocator: mockResourceLocator,
            resourceMerger,
            databaseQueryFactory,
            databaseQueryManager: mockDatabaseQueryManager,
            configManager,
            base64DataManager
        }
    };
}

/**
 * Builds a Patient that has been serialized for a write by a caller with an access tag only.
 */
function createSerializedDoc() {
    return FhirResourceWriteSerializer.serialize({
        obj: {
            resourceType: 'Patient',
            id: 'synthetic-patient',
            meta: { versionId: '1', security: [{ system: SecurityTagSystem.access, code: 'client' }] }
        },
        context: { enrich: ALL_WRITE_ENRICHMENTS }
    });
}

const MERGED_UUID = '00000000-0000-4000-8000-000000000011';

describe('FastDatabaseUpdateManager', () => {
    let manager;
    let mocks;

    beforeEach(() => {
        const setup = createManager();
        manager = setup.manager;
        mocks = setup.mocks;
    });

    describe('constructor', () => {
        test('creates resource locator using factory with correct params', () => {
            const setup = createManager({ resourceType: 'Observation' });
            expect(setup.mocks.resourceLocator).toBeDefined();
        });

        test('stores resourceType and base_version', () => {
            const setup = createManager({ resourceType: 'Condition' });
            expect(setup.manager._resourceType).toBe('Condition');
            expect(setup.manager._base_version).toBe('4_0_0');
        });
    });

    describe('insertOneAsync', () => {
        test('calls collection.insertOne with the doc', async () => {
            const doc = createMockDoc({ versionId: '3' });

            await manager.insertOneAsync({ doc });

            expect(mocks.collection.insertOne).toHaveBeenCalledWith(doc);
        });

        test('sets versionId to 1 when versionId is missing', async () => {
            const doc = createMockDoc();
            doc.meta.versionId = undefined;

            const result = await manager.insertOneAsync({ doc });
            expect(result.meta.versionId).toBe('1');
        });

        test('sets versionId to 1 when versionId is NaN', async () => {
            const doc = createMockDoc({ versionId: 'abc' });

            const result = await manager.insertOneAsync({ doc });
            expect(result.meta.versionId).toBe('1');
        });

        test('preserves valid numeric versionId', async () => {
            const doc = createMockDoc({ versionId: '7' });

            const result = await manager.insertOneAsync({ doc });
            expect(result.meta.versionId).toBe('7');
        });

        test('returns the inserted doc', async () => {
            const doc = createMockDoc({ id: 'pat-123' });

            const result = await manager.insertOneAsync({ doc });
            expect(result.id).toBe('pat-123');
        });

        test('throws RethrownError when collection.insertOne fails', async () => {
            mocks.collection.insertOne.mockRejectedValue(new Error('DB write failed'));
            const doc = createMockDoc();

            await expect(
                manager.insertOneAsync({ doc })
            ).rejects.toThrow();
        });

        test('keeps the internal columns, tags and labels of the serialized document', async () => {
            const doc = createSerializedDoc();
            const { _access, _sourceId, _uuid, _sourceAssigningAuthority, meta: { security } } = structuredClone(doc);

            await manager.insertOneAsync({ doc });

            expect(mocks.collection.insertOne.mock.calls[0][0]).toMatchObject({
                _access, _sourceId, _uuid, _sourceAssigningAuthority, meta: { security }
            });
        });
    });

    describe('updateOneAsync', () => {
        test('replaces the stored document that has the same _uuid', async () => {
            const doc = createMockDoc({ id: 'p1', _uuid: 'u1', versionId: '2' });

            await manager.updateOneAsync({ doc });

            expect(mocks.collection.replaceOne).toHaveBeenCalledTimes(1);
            expect(mocks.collection.replaceOne).toHaveBeenCalledWith({ _uuid: { $eq: 'u1' } }, doc);
        });

        test('keeps the internal columns, tags and labels of the serialized document', async () => {
            const doc = createSerializedDoc();
            const { _access, _sourceId, _uuid, _sourceAssigningAuthority, meta: { security } } = structuredClone(doc);

            await manager.updateOneAsync({ doc });

            expect(mocks.collection.replaceOne.mock.calls[0][1]).toMatchObject({
                _access, _sourceId, _uuid, _sourceAssigningAuthority, meta: { security }
            });
        });

        test('throws RethrownError when collection.replaceOne fails', async () => {
            mocks.collection.replaceOne.mockRejectedValue(new Error('DB update failed'));
            const doc = createMockDoc({ id: 'p3', _uuid: 'u3', versionId: '1' });

            await expect(manager.updateOneAsync({ doc })).rejects.toThrow(RethrownError);
        });
    });

    describe('replaceOneAsync', () => {
        test('an insert because nothing is stored keeps the internal columns, tags and labels of the serialized document', async () => {
            const doc = createSerializedDoc();
            const { _access, _sourceId, _uuid, _sourceAssigningAuthority, meta: { security } } = structuredClone(doc);

            await manager.replaceOneAsync({ requestInfo: createMockFhirRequestInfo(), doc });

            expect(mocks.collection.insertOne.mock.calls[0][0]).toMatchObject({
                _access, _sourceId, _uuid, _sourceAssigningAuthority, meta: { security }
            });
        });

        test('inserts when no existing resource in database', async () => {
            const doc = createMockDoc({ _uuid: 'new-uuid', versionId: '1' });
            const requestInfo = createMockFhirRequestInfo();
            mocks.databaseQueryManager.fastFindOneAsync.mockResolvedValue(null);

            const result = await manager.replaceOneAsync({
                base_version: '4_0_0',
                requestInfo,
                doc
            });

            expect(result.savedResource).toBeTruthy();
            expect(mocks.collection.insertOne).toHaveBeenCalled();
        });

        test('returns null savedResource when merge shows no change', async () => {
            const doc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const existingDoc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const requestInfo = createMockFhirRequestInfo();

            mocks.databaseQueryManager.fastFindOneAsync.mockResolvedValue(existingDoc);
            mocks.resourceMerger.fastMergeResourceAsync.mockResolvedValue({
                updatedResource: null
            });
            mocks.base64DataManager.resolveWriteForExternalizedDataChange.mockResolvedValue(null);

            const result = await manager.replaceOneAsync({
                base_version: '4_0_0',
                requestInfo,
                doc
            });

            expect(result.savedResource).toBeNull();
        });

        test('successfully replaces when merge returns updated resource', async () => {
            const doc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const existingDoc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const mergedDoc = createMockDoc({ _uuid: 'u1', versionId: '2' });
            const requestInfo = createMockFhirRequestInfo();

            mocks.databaseQueryManager.fastFindOneAsync.mockResolvedValue(existingDoc);
            mocks.resourceMerger.fastMergeResourceAsync.mockResolvedValue({
                updatedResource: mergedDoc
            });
            mocks.base64DataManager.resolveWriteForExternalizedDataChange.mockResolvedValue(mergedDoc);
            mocks.collection.replaceOne.mockResolvedValue({ matchedCount: 1 });

            const result = await manager.replaceOneAsync({
                base_version: '4_0_0',
                requestInfo,
                doc
            });

            expect(result.savedResource).toBeTruthy();
            expect(mocks.collection.replaceOne).toHaveBeenCalledTimes(1);
        });

        describe('references of the resource it writes', () => {
            const withBareReference = (doc) => ({
                ...doc,
                managingOrganization: { reference: 'Organization/org-1' }
            });

            const expectStamped = (resource) => {
                expect(resource.managingOrganization._sourceId).toBe('Organization/org-1');
                expect(resource.managingOrganization._uuid).toBe(`Organization/${generateUUIDv5('org-1|auth1')}`);
                expect(resource.managingOrganization._sourceAssigningAuthority).toBe('auth1');
            };

            test.each([
                { name: 'the first merge', concurrentUpdate: false },
                { name: 'the merge after a concurrent update', concurrentUpdate: true }
            ])('stamps a reference that $name adds to the resource it writes', async ({ concurrentUpdate }) => {
                mocks.databaseQueryManager.fastFindOneAsync.mockResolvedValue(
                    createMockDoc({ _uuid: 'u1', versionId: '1' })
                );
                const merged = withBareReference(createMockDoc({ _uuid: 'u1', versionId: '2' }));
                if (concurrentUpdate) {
                    mocks.resourceMerger.fastMergeResourceAsync
                        .mockResolvedValueOnce({ updatedResource: createMockDoc({ _uuid: 'u1', versionId: '2' }) })
                        .mockResolvedValueOnce({ updatedResource: merged });
                    mocks.collection.replaceOne
                        .mockResolvedValueOnce({ matchedCount: 0 })
                        .mockResolvedValueOnce({ matchedCount: 1 });
                } else {
                    mocks.resourceMerger.fastMergeResourceAsync.mockResolvedValue({ updatedResource: merged });
                    mocks.collection.replaceOne.mockResolvedValue({ matchedCount: 1 });
                }

                await manager.replaceOneAsync({
                    requestInfo: createMockFhirRequestInfo(),
                    doc: createMockDoc({ _uuid: 'u1', versionId: '1' })
                });

                expectStamped(mocks.collection.replaceOne.mock.calls.at(-1)[1]);
            });
        });

        test('uses filter with _uuid and previous versionId for replaceOne', async () => {
            const doc = createMockDoc({ id: MERGED_UUID, _uuid: MERGED_UUID, versionId: '1' });
            const existingDoc = createMockDoc({ id: MERGED_UUID, _uuid: MERGED_UUID, versionId: '1' });
            const mergedDoc = createMockDoc({ id: MERGED_UUID, _uuid: MERGED_UUID, versionId: '2' });
            const requestInfo = createMockFhirRequestInfo();

            mocks.databaseQueryManager.fastFindOneAsync.mockResolvedValue(existingDoc);
            mocks.resourceMerger.fastMergeResourceAsync.mockResolvedValue({
                updatedResource: mergedDoc
            });
            mocks.base64DataManager.resolveWriteForExternalizedDataChange.mockResolvedValue(mergedDoc);
            mocks.collection.replaceOne.mockResolvedValue({ matchedCount: 1 });

            await manager.replaceOneAsync({
                base_version: '4_0_0',
                requestInfo,
                doc
            });

            const filterUsed = mocks.collection.replaceOne.mock.calls[0][0];
            // versionId is '2', so previousVersionId = 1
            expect(filterUsed).toEqual({
                $and: [{ _uuid: MERGED_UUID }, { 'meta.versionId': '1' }]
            });
        });

        test('uses only _uuid filter when previousVersionId is 0 or less', async () => {
            const doc = createMockDoc({ id: MERGED_UUID, _uuid: MERGED_UUID, versionId: '1' });
            const existingDoc = createMockDoc({ id: MERGED_UUID, _uuid: MERGED_UUID, versionId: '1' });
            // mergedDoc with versionId '1' means previousVersionId = 0
            const mergedDoc = createMockDoc({ id: MERGED_UUID, _uuid: MERGED_UUID, versionId: '1' });
            const requestInfo = createMockFhirRequestInfo();

            mocks.databaseQueryManager.fastFindOneAsync.mockResolvedValue(existingDoc);
            mocks.resourceMerger.fastMergeResourceAsync.mockResolvedValue({
                updatedResource: mergedDoc
            });
            mocks.base64DataManager.resolveWriteForExternalizedDataChange.mockResolvedValue(mergedDoc);
            mocks.collection.replaceOne.mockResolvedValue({ matchedCount: 1 });

            await manager.replaceOneAsync({
                base_version: '4_0_0',
                requestInfo,
                doc
            });

            const filterUsed = mocks.collection.replaceOne.mock.calls[0][0];
            expect(filterUsed).toEqual({ _uuid: MERGED_UUID });
        });

        test('retries when matchedCount is 0 and re-reads from database', async () => {
            const doc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const existingDoc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const mergedDoc = createMockDoc({ _uuid: 'u1', versionId: '2' });
            const updatedExisting = createMockDoc({ _uuid: 'u1', versionId: '2' });
            const reMergedDoc = createMockDoc({ _uuid: 'u1', versionId: '3' });
            const requestInfo = createMockFhirRequestInfo();

            mocks.databaseQueryManager.fastFindOneAsync
                .mockResolvedValueOnce(existingDoc)
                .mockResolvedValueOnce(updatedExisting);

            mocks.resourceMerger.fastMergeResourceAsync
                .mockResolvedValueOnce({ updatedResource: mergedDoc })
                .mockResolvedValueOnce({ updatedResource: reMergedDoc });

            mocks.base64DataManager.resolveWriteForExternalizedDataChange
                .mockResolvedValueOnce(mergedDoc)
                .mockResolvedValueOnce(reMergedDoc);

            mocks.collection.replaceOne
                .mockResolvedValueOnce({ matchedCount: 0 })
                .mockResolvedValueOnce({ matchedCount: 1 });

            const result = await manager.replaceOneAsync({
                base_version: '4_0_0',
                requestInfo,
                doc
            });

            expect(result.savedResource).toBeTruthy();
            expect(mocks.databaseQueryManager.fastFindOneAsync).toHaveBeenCalledTimes(2);
        });

        test.each([[true], [false]])(
            'passes smartMerge=%s to the re-merge after a concurrent update',
            async (smartMerge) => {
                const doc = createMockDoc({ _uuid: 'u1', versionId: '1' });
                const existingDoc = createMockDoc({ _uuid: 'u1', versionId: '1' });
                const mergedDoc = createMockDoc({ _uuid: 'u1', versionId: '2' });
                const updatedExisting = createMockDoc({ _uuid: 'u1', versionId: '2' });
                const reMergedDoc = createMockDoc({ _uuid: 'u1', versionId: '3' });
                const requestInfo = createMockFhirRequestInfo();

                mocks.databaseQueryManager.fastFindOneAsync
                    .mockResolvedValueOnce(existingDoc)
                    .mockResolvedValueOnce(updatedExisting);
                mocks.resourceMerger.fastMergeResourceAsync
                    .mockResolvedValueOnce({ updatedResource: mergedDoc })
                    .mockResolvedValueOnce({ updatedResource: reMergedDoc });
                mocks.base64DataManager.resolveWriteForExternalizedDataChange
                    .mockResolvedValueOnce(mergedDoc)
                    .mockResolvedValueOnce(reMergedDoc);
                mocks.collection.replaceOne
                    .mockResolvedValueOnce({ matchedCount: 0 })
                    .mockResolvedValueOnce({ matchedCount: 1 });

                await manager.replaceOneAsync({ base_version: '4_0_0', requestInfo, doc, smartMerge });

                expect(mocks.resourceMerger.fastMergeResourceAsync).toHaveBeenCalledTimes(2);
                expect(mocks.resourceMerger.fastMergeResourceAsync.mock.calls[1][0]).toEqual(
                    expect.objectContaining({ smartMerge })
                );
            }
        );

        test('throws error after exhausting retries', async () => {
            const setup = createManager({ replaceRetries: 2 });
            const doc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const existingDoc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const mergedDoc = createMockDoc({ _uuid: 'u1', versionId: '2' });
            const requestInfo = createMockFhirRequestInfo();

            setup.mocks.databaseQueryManager.fastFindOneAsync.mockResolvedValue(existingDoc);
            setup.mocks.resourceMerger.fastMergeResourceAsync.mockResolvedValue({
                updatedResource: mergedDoc
            });
            setup.mocks.base64DataManager.resolveWriteForExternalizedDataChange.mockResolvedValue(mergedDoc);
            setup.mocks.collection.replaceOne.mockResolvedValue({ matchedCount: 0 });

            await expect(
                setup.manager.replaceOneAsync({
                    base_version: '4_0_0',
                    requestInfo,
                    doc
                })
            ).rejects.toThrow(/Unable to save resource/);
        });

        test('throws when resource disappears from database during retry', async () => {
            const doc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const existingDoc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const mergedDoc = createMockDoc({ _uuid: 'u1', versionId: '2' });
            const requestInfo = createMockFhirRequestInfo();

            mocks.databaseQueryManager.fastFindOneAsync
                .mockResolvedValueOnce(existingDoc)
                .mockResolvedValueOnce(null);

            mocks.resourceMerger.fastMergeResourceAsync.mockResolvedValue({
                updatedResource: mergedDoc
            });
            mocks.base64DataManager.resolveWriteForExternalizedDataChange.mockResolvedValue(mergedDoc);
            mocks.collection.replaceOne.mockResolvedValue({ matchedCount: 0 });

            await expect(
                manager.replaceOneAsync({
                    base_version: '4_0_0',
                    requestInfo,
                    doc
                })
            ).rejects.toThrow(/Unable to read resource/);
        });

        test('calls deleteOwnUploadedLiveObjectsAsync on error', async () => {
            const doc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const requestInfo = createMockFhirRequestInfo();

            mocks.databaseQueryManager.fastFindOneAsync.mockRejectedValue(new Error('DB crash'));

            await expect(
                manager.replaceOneAsync({
                    base_version: '4_0_0',
                    requestInfo,
                    doc
                })
            ).rejects.toThrow();

            expect(mocks.base64DataManager.deleteOwnUploadedLiveObjectsAsync).toHaveBeenCalled();
        });

        test('passes smartMerge parameter to fastMergeResourceAsync', async () => {
            const doc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const existingDoc = createMockDoc({ _uuid: 'u1', versionId: '1' });
            const requestInfo = createMockFhirRequestInfo();

            mocks.databaseQueryManager.fastFindOneAsync.mockResolvedValue(existingDoc);
            mocks.resourceMerger.fastMergeResourceAsync.mockResolvedValue({
                updatedResource: null
            });
            mocks.base64DataManager.resolveWriteForExternalizedDataChange.mockResolvedValue(null);

            await manager.replaceOneAsync({
                base_version: '4_0_0',
                requestInfo,
                doc,
                smartMerge: false
            });

            expect(mocks.resourceMerger.fastMergeResourceAsync).toHaveBeenCalledWith(
                expect.objectContaining({ smartMerge: false })
            );
        });

        test('creates databaseQueryManager with base_version 4_0_0', async () => {
            const doc = createMockDoc({ _uuid: 'u1' });
            const requestInfo = createMockFhirRequestInfo();

            mocks.databaseQueryManager.fastFindOneAsync.mockResolvedValue(null);

            await manager.replaceOneAsync({
                base_version: '4_0_0',
                requestInfo,
                doc
            });

            expect(mocks.databaseQueryFactory.createQuery).toHaveBeenCalledWith({
                resourceType: 'Patient',
                base_version: '4_0_0'
            });
        });
    });

    describe('_forceBase64Write', () => {
        test('calls resourceMerger.fastUpdateMeta with deepcopy and incrementVersion', () => {
            const currentResource = createMockDoc({ versionId: '3' });

            manager._forceBase64Write(currentResource);

            expect(mocks.resourceMerger.fastUpdateMeta).toHaveBeenCalledWith(
                expect.objectContaining({
                    currentResource,
                    original_source: 'test',
                    incrementVersion: true
                })
            );
        });

        test('returns result of fastUpdateMeta', () => {
            const currentResource = createMockDoc({ versionId: '3' });
            const expected = createMockDoc({ versionId: '4' });
            mocks.resourceMerger.fastUpdateMeta.mockReturnValue(expected);

            const result = manager._forceBase64Write(currentResource);
            expect(result).toBe(expected);
        });
    });
});
