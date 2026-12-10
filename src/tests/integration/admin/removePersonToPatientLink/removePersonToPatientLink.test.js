// test file
const personResource = require('./fixtures/person/person.json');

// expected
const expectedPersonResources = require('./fixtures/expected/expectedPerson.json');
const expectedPersonAfterTest1 = require('./fixtures/expected/personAfterTest1.json');
const expectedPersonAfterTest2 = require('./fixtures/expected/personAfterTest2.json');
const expectedPersonAfterTest3 = require('./fixtures/expected/personAfterTest3.json');
const expectedTest1Result = require('./fixtures/expected/test1Result.json');
const expectedPersonAfterRemoveById = require('./fixtures/expected/personAfterRemoveById.json');
const expectedRemoveByIdResult = require('./fixtures/expected/removeByIdResult.json');
const expectedTest2Result = require('./fixtures/expected/test2Result.json');
const expectedTest3Result = require('./fixtures/expected/test3Result.json');

const { commonBeforeEach, commonAfterEach, getHeaders, createTestRequest, getHeadersWithCustomToken, getTestContainer } = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { MockKafkaClientV2 } = require('../../mocks/mockKafkaClientV2');

const PERSON_UUID = 'cb7e34dd-2684-55ac-a1ad-bb926123ffa1';
const PATIENT_UUID = 'cb7e34dd-2684-55ac-a1ad-bb926123ffa1';

const patientResource = {
    resourceType: 'Patient',
    id: '1',
    meta: {
        source: 'test',
        security: [{ system: 'https://www.icanbwell.com/owner', code: 'test' }]
    }
};

describe('Person Tests', () => {
    /**
     * @type {MockKafkaClientV2}
     */
    let mockKafkaClient;

    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    describe('Remove person to patient link test', () => {
        test('person to patient links are removed & added using uuid', async () => {
            const ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS = process.env.ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS;
            process.env.ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS = '1';
            const ENABLE_EVENTS_KAFKA_V2 = process.env.ENABLE_EVENTS_KAFKA_V2;
            process.env.ENABLE_EVENTS_KAFKA_V2 = '1';

            const request = await createTestRequest((c) => {
                c.register(
                    'kafkaClientV2',
                    () =>
                        new MockKafkaClientV2({
                            configManager: c.configManager
                        })
                );
                mockKafkaClient = c.kafkaClientV2;
                return c;
            });

            // add the person resource to FHIR server
            let resp = await request
                .post('/4_0_0/Person/$merge?validate=true')
                .send(personResource)
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .get(`/4_0_0/Person/${personResource.id}`)
                .set(getHeaders())
                .expect(200);

            // The link is removed from the person resource.
            expect(resp).toHaveResponse(expectedPersonResources);

            // Remove person to person link using admin panel
            resp = await request
                .post('/admin/removePersonToPatientLink')
                .send({
                    personId: `Person/${PERSON_UUID}`,
                    patientId: `Patient/${PATIENT_UUID}`
                })
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            // Expect removed meesage to be returned
            expect(resp).toHaveResponse(expectedTest1Result);

            resp = await request
                .get(`/4_0_0/Person/${personResource.id}`)
                .set(getHeaders())
                .expect(200);

            // The link is removed from the person resource.
            expect(resp).toHaveResponse(expectedPersonAfterTest1);

            // Expect the history collection to be created
            resp = await request
                .get(`/4_0_0/Person/${personResource.id}/_history/2`)
                .set(getHeaders())
                .expect(200);

            // The history collection is created.
            expect(resp).toHaveResponse(expectedPersonAfterTest1);

            let mockHeaders = {
                'content-type': 'application/json;charset=utf-8',
                ce_type: 'composition.generate.requested',
                ce_source: 'https://www.icanbwell.com/fhir-server',
                ce_subject: PERSON_UUID,
                ce_specversion: '1.0',
                ce_datacontenttype: 'application/json;charset=utf-8'
            };
            expect(mockKafkaClient.cloudEventMessages.length).toBe(1);
            expect(mockKafkaClient.cloudEventMessages[0].value).toBe(
                JSON.stringify({
                    person_id: PERSON_UUID,
                    composition_type: 'all',
                    reason: 'patient_person_manually_unlinked'
                })
            );
            delete mockKafkaClient.cloudEventMessages[0].headers['ce_time'];
            delete mockKafkaClient.cloudEventMessages[0].headers['ce_id'];
            expect(mockKafkaClient.cloudEventMessages[0].headers).toStrictEqual(mockHeaders);

            mockKafkaClient.cloudEventMessages = [];

            await request
                .post('/4_0_0/Patient/$merge')
                .send(patientResource)
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            // Add person to patient link using admin panel
            resp = await request
                .post('/admin/createPersonToPatientLink')
                .send({
                    externalPersonId: `Person/${PERSON_UUID}`,
                    patientId: `Patient/${PATIENT_UUID}`
                })
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            mockHeaders = {
                'content-type': 'application/json;charset=utf-8',
                ce_type: 'composition.generate.requested',
                ce_source: 'https://www.icanbwell.com/fhir-server',
                ce_subject: PERSON_UUID,
                ce_specversion: '1.0',
                ce_datacontenttype: 'application/json;charset=utf-8'
            };
            expect(mockKafkaClient.cloudEventMessages.length).toBe(1);
            expect(mockKafkaClient.cloudEventMessages[0].value).toBe(
                JSON.stringify({
                    person_id: PERSON_UUID,
                    composition_type: 'all',
                    reason: 'patient_person_manually_linked'
                })
            );
            delete mockKafkaClient.cloudEventMessages[0].headers['ce_time'];
            delete mockKafkaClient.cloudEventMessages[0].headers['ce_id'];
            expect(mockKafkaClient.cloudEventMessages[0].headers).toStrictEqual(mockHeaders);

            mockKafkaClient.cloudEventMessages = [];

            process.env.ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS = ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS;
            if (ENABLE_EVENTS_KAFKA_V2 === undefined) {
                delete process.env.ENABLE_EVENTS_KAFKA_V2;
            } else {
                process.env.ENABLE_EVENTS_KAFKA_V2 = ENABLE_EVENTS_KAFKA_V2;
            }
        });

        test('person to patient link is removed & added using id', async () => {
            const ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS = process.env.ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS;
            process.env.ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS = '1';
            const ENABLE_EVENTS_KAFKA_V2 = process.env.ENABLE_EVENTS_KAFKA_V2;
            process.env.ENABLE_EVENTS_KAFKA_V2 = '1';

            const request = await createTestRequest((c) => {
                c.register(
                    'kafkaClientV2',
                    () =>
                        new MockKafkaClientV2({
                            configManager: c.configManager
                        })
                );
                mockKafkaClient = c.kafkaClientV2;
                return c;
            });

            // add the person resource to FHIR server
            let resp = await request
                .post('/4_0_0/Person/$merge?validate=true')
                .send(personResource)
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .get(`/4_0_0/Person/${personResource.id}`)
                .set(getHeaders())
                .expect(200);

            // The link is removed from the person resource.
            expect(resp).toHaveResponse(expectedPersonResources);

            // Remove person to person link using admin panel
            resp = await request
                .post('/admin/removePersonToPatientLink')
                .send({
                    personId: 'Person/1',
                    patientId: 'Patient/1'
                })
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            // Expect removed meesage to be returned
            expect(resp).toHaveResponse(expectedRemoveByIdResult);

            resp = await request
                .get(`/4_0_0/Person/${personResource.id}`)
                .set(getHeaders())
                .expect(200);

            // The link is removed from the person resource.
            expect(resp).toHaveResponse(expectedPersonAfterRemoveById);

            // Expect the history collection to be created
            resp = await request
                .get(`/4_0_0/Person/${personResource.id}/_history/2`)
                .set(getHeaders())
                .expect(200);

            // The history collection is created.
            expect(resp).toHaveResponse(expectedPersonAfterRemoveById);

            let mockHeaders = {
                'content-type': 'application/json;charset=utf-8',
                ce_type: 'composition.generate.requested',
                ce_source: 'https://www.icanbwell.com/fhir-server',
                ce_subject: 'cb7e34dd-2684-55ac-a1ad-bb926123ffa1',
                ce_specversion: '1.0',
                ce_datacontenttype: 'application/json;charset=utf-8'
            };
            expect(mockKafkaClient.cloudEventMessages.length).toBe(1);
            expect(mockKafkaClient.cloudEventMessages[0].value).toBe(
                JSON.stringify({
                    person_id: 'cb7e34dd-2684-55ac-a1ad-bb926123ffa1',
                    composition_type: 'all',
                    reason: 'patient_person_manually_unlinked'
                })
            );
            delete mockKafkaClient.cloudEventMessages[0].headers['ce_time'];
            delete mockKafkaClient.cloudEventMessages[0].headers['ce_id'];
            expect(mockKafkaClient.cloudEventMessages[0].headers).toStrictEqual(mockHeaders);

            mockKafkaClient.cloudEventMessages = [];

            // Add person to patient link using admin panel
            resp = await request
                .post('/admin/createPersonToPatientLink')
                .send({
                    externalPersonId: 'Person/1',
                    patientId: 'Patient/1'
                })
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            mockHeaders = {
                'content-type': 'application/json;charset=utf-8',
                ce_type: 'composition.generate.requested',
                ce_source: 'https://www.icanbwell.com/fhir-server',
                ce_subject: 'cb7e34dd-2684-55ac-a1ad-bb926123ffa1',
                ce_specversion: '1.0',
                ce_datacontenttype: 'application/json;charset=utf-8'
            };
            expect(mockKafkaClient.cloudEventMessages.length).toBe(1);
            expect(mockKafkaClient.cloudEventMessages[0].value).toBe(
                JSON.stringify({
                    person_id: 'cb7e34dd-2684-55ac-a1ad-bb926123ffa1',
                    composition_type: 'all',
                    reason: 'patient_person_manually_linked'
                })
            );
            delete mockKafkaClient.cloudEventMessages[0].headers['ce_time'];
            delete mockKafkaClient.cloudEventMessages[0].headers['ce_id'];
            expect(mockKafkaClient.cloudEventMessages[0].headers).toStrictEqual(mockHeaders);

            mockKafkaClient.cloudEventMessages = [];

            process.env.ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS = ENABLE_PERSON_PATIENT_MANUAL_LINKING_KAFKA_EVENTS;
            if (ENABLE_EVENTS_KAFKA_V2 === undefined) {
                delete process.env.ENABLE_EVENTS_KAFKA_V2;
            } else {
                process.env.ENABLE_EVENTS_KAFKA_V2 = ENABLE_EVENTS_KAFKA_V2;
            }
        });

        test('person to patient link is removed using id and sourceAssigningAuthority', async () => {
            const request = await createTestRequest();
            // add the person resource to FHIR server
            let resp = await request
                .post('/4_0_0/Person/$merge?validate=true')
                .send(personResource)
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .get(`/4_0_0/Person/${personResource.id}`)
                .set(getHeaders())
                .expect(200);

            // The link is removed from the person resource.
            expect(resp).toHaveResponse(expectedPersonResources);

            // Remove person to person link using admin panel
            resp = await request
                .post('/admin/removePersonToPatientLink')
                .send({
                    personId: 'Person/1',
                    patientId: 'Patient/1|test'
                })
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            // Expect removed meesage to be returned
            expect(resp).toHaveResponse(expectedTest2Result);

            resp = await request
                .get(`/4_0_0/Person/${personResource.id}`)
                .set(getHeaders())
                .expect(200);

            // The link is removed from the person resource.
            expect(resp).toHaveResponse(expectedPersonAfterTest2);

            // Expect the history collection to be created
            resp = await request
                .get(`/4_0_0/Person/${personResource.id}/_history/2`)
                .set(getHeaders())
                .expect(200);

            // The history collection is created.
            expect(resp).toHaveResponse(expectedPersonAfterTest2);
        });

        test('person to patient link is removed using uuid', async () => {
            const request = await createTestRequest();
            // add the person resource to FHIR server
            let resp = await request
                .post('/4_0_0/Person/$merge?validate=true')
                .send(personResource)
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .get(`/4_0_0/Person/${personResource.id}`)
                .set(getHeaders())
                .expect(200);

            // The link is removed from the person resource.
            expect(resp).toHaveResponse(expectedPersonResources);

            // Remove person to person link using admin panel
            resp = await request
                .post('/admin/removePersonToPatientLink')
                .send({
                    personId: `Person/${PERSON_UUID}`,
                    patientId: 'Patient/0bf61676-9672-50e0-ae12-347ecddca84f'
                })
                .set(getHeadersWithCustomToken('user/*.read user/*.write admin/*.*'))
                .expect(200);

            // Expect removed meesage to be returned
            expect(resp).toHaveResponse(expectedTest3Result);

            resp = await request
                .get(`/4_0_0/Person/${personResource.id}`)
                .set(getHeaders())
                .expect(200);

            // The link is removed from the person resource.
            expect(resp).toHaveResponse(expectedPersonAfterTest3);

            // Expect the history collection to be created
            resp = await request
                .get(`/4_0_0/Person/${personResource.id}/_history/2`)
                .set(getHeaders())
                .expect(200);

            // The history collection is created.
            expect(resp).toHaveResponse(expectedPersonAfterTest3);
        });
    });
});
