const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getTestContainer
} = require('../../common');

describe('Delete indexes in a database that also holds a view', () => {
    const collectionName = 'Patient_4_0_0';
    const viewName = 'Patient_4_0_0_view';

    beforeEach(async () => {
        await commonBeforeEach();
        await createTestRequest();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test.each([
        ['no collection filter', undefined],
        ['a collection regex that also matches the view name', collectionName]
    ])('drops the collection indexes and skips the view with %s', async (_label, collectionRegex) => {
        const container = getTestContainer();
        const indexManager = container.indexManager;
        const fhirDb = await container.mongoDatabaseManager.getClientDbAsync();
        const patientCollection = fhirDb.collection(collectionName);
        await patientCollection.insertOne({ id: '1', resourceType: 'Patient' });
        await patientCollection.createIndex({ id: 1 }, { name: 'id_1' });
        await fhirDb.createCollection(viewName, { viewOn: collectionName, pipeline: [] });

        await indexManager.deleteIndexesInAllCollectionsInDatabaseAsync({ db: fhirDb, collectionRegex });

        const remainingIndexNames = (await patientCollection.indexes()).map((index) => index.name);
        expect(remainingIndexNames).toStrictEqual(['_id_']);
        const views = await fhirDb.listCollections({ type: 'view' }, { nameOnly: true }).toArray();
        expect(views.map((view) => view.name)).toStrictEqual([viewName]);
    });
});
