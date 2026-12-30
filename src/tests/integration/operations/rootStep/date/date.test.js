const carePlan1Resource = require('./fixtures/careplan1.json');

const { commonBeforeEach, commonAfterEach, createTestRequest, getTestContainer, getTestRequestInfo } = require('../../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const deepcopy = require('deepcopy');
const { FhirResourceWriteSerializer } = require('../../../../../fhir/fhirResourceWriteSerializer');
const { ALL_WRITE_ENRICHMENTS } = require('../../../../../fhir/writeEnrichments');
const activityDetails0String = '2023-10-06';
const activityDetails1StartDate = 'Jan 1, 2023';
const activityDetails1EndDate = '02/28/2023';
const activityDetails2String = '2022/05/21';
const metaLastUpdatedDate = new Date('2024-04-17T15:18:45.000Z');
const badDate = 'bad date';

describe('Dates of a stored document', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    describe('valid and invalid dates', () => {
        const base_version = '4_0_0';
        test('Only date fields the date rule selects are stored as dates', async () => {
            await createTestRequest();
            /**
             * @type {SimpleContainer}
             */
            const container = getTestContainer();
            const requestId = '1234';
            const requestInfo = getTestRequestInfo({ requestId });
            const { _id, ...carePlan } = deepcopy(carePlan1Resource);
            const resource = FhirResourceWriteSerializer.serialize({
                obj: carePlan,
                context: { enrich: ALL_WRITE_ENRICHMENTS }
            });

            await container.fastDatabaseBulkInserter.insertOneAsync({
                requestInfo,
                resourceType: 'CarePlan',
                doc: resource
            });
            await container.fastDatabaseBulkInserter.executeAsync({ requestInfo, base_version });
            await container.postRequestProcessor.waitTillDoneAsync({ requestId });

            const db = await container.mongoDatabaseManager.getClientDbAsync();
            const storedResource = await db.collection('CarePlan_4_0_0').findOne({ id: carePlan1Resource.id });
            expect(storedResource.activity[0].detail.scheduledString).toEqual(activityDetails0String);
            expect(storedResource.activity[1].detail.scheduledPeriod.start).toEqual(activityDetails1StartDate);
            expect(storedResource.activity[1].detail.scheduledPeriod.end).toEqual(activityDetails1EndDate);
            expect(storedResource.activity[2].detail.scheduledString).toEqual(activityDetails2String);
            expect(storedResource.meta.lastUpdated).toEqual(metaLastUpdatedDate);
            expect(storedResource.created).toEqual(badDate);
        });
    });
});
