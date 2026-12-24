// provider file
const practitionerResource = require('./fixtures/practitioner/practitioner.json');
const practitionerResource2 = require('./fixtures/practitioner/practitioner2.json');
const auditEvent = require('./fixtures/auditEvent/audit_event.json');
const patient = require('./fixtures/Patient/patient1.json');
const person = require('./fixtures/Person/person1.json');
const observation = require('./fixtures/Observation/observation1.json');
const consent = require('./fixtures/Consent/consent1.json');
// The delegated token names the Consent by its uuid (uuidv5 of 'consent-for-delegated-actor|bwell').
const CONSENT_ENTITLEMENT = 'Consent/05eb6663-b84b-5ec2-9a4d-cf20d61400dd';

// expected
// Expected remote address is 127.0.0.1: supertest 7.3+ binds the test server to IPv4 loopback only,
// so req.socket.remoteAddress has no ::ffff: prefix. Test-only; production listen is unchanged.
const expectedSinglePractitionerResource = require('./fixtures/expected/expected_single_practitioner.json');
const expectedAuditEvents1 = require('./fixtures/expected/expected_audit_events_1.json');
const expectedAuditEvents2 = require('./fixtures/expected/expected_audit_events_2.json');
const expectedAuditEvents3 = require('./fixtures/expected/expected_audit_events_3.json');
const expectedPatientScopeAuditEvent = require('./fixtures/expected/expected_audit_event_patient_scope.json');
const expectedDelegatedActorAuditEvent = require('./fixtures/expected/expected_audit_event_delegated_actor.json');
const expectedDelegatedActorWithEntitlementsAuditEvent = require('./fixtures/expected/expected_audit_event_delegated_actor_with_entitlements.json');

const {
    commonBeforeEach,
    createCallerPersonsAsync,
    commonAfterEach,
    getHeaders,
    getHeadersWithCustomPayload,
    createTestRequest,
    getTestContainer,
    mockHttpContext
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const moment = require('moment-timezone');
const { AuditLogger } = require('../../../../utils/auditLogger');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');

// A real client-issued identity token carries the Person's _uuid, not its plain source id --
// and since IDG-5 a patient-scoped caller's own-Person lookup resolves strictly by _uuid, so the
// source id would no longer resolve at all. person1's _uuid is uuidv5('person1|healthsystem1')
// (its sourceAssigningAuthority comes from its owner tag). Consent/consent1.json's proxy-patient
// reference is written against this same uuid so delegated-access consent matching still lines up.
const PERSON1_UUID = '5f3ca115-8630-5e55-a97d-4d6ee26c0adc';

const headers = {
    ...getHeadersWithCustomPayload({
        scope: 'patient/*.* user/*.* access/*.*',
        username: 'patient-123@example.com',
        clientFhirPersonId: PERSON1_UUID,
        clientFhirPatientId: patient.id,
        bwellFhirPersonId: PERSON1_UUID,
        bwellFhirPatientId: patient.id,
        sub: 'unique-identifier-123',
        token_use: 'access'
    }),
    Host: 'localhost:3000'
};

describe('InternalAuditLog Tests', () => {
    let requestId;
    beforeEach(async () => {
        await commonBeforeEach();
        await createCallerPersonsAsync('clientFhirPerson');
        requestId = mockHttpContext();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    describe('InternalAuditLog Tests', () => {
        test('InternalAuditLog works', async () => {
            const request = await createTestRequest((container) => {
                // Using unmocked audit logger to test creation of audit logs in db
                container.register(
                    'auditLogger',
                    (c) =>
                        new AuditLogger({
                            postRequestProcessor: c.postRequestProcessor,
                            databaseBulkInserter: c.fastDatabaseBulkInserter,
                            preSaveManager: c.preSaveManager,
                            configManager: c.configManager
                        })
                );
                return container;
            });
            const container = getTestContainer();

            /**
             * @type {PostRequestProcessor}
             */
            const postRequestProcessor = container.postRequestProcessor;
            /**
             * @type {import('../../../utils/auditLogger').AuditLogger}
             */
            const auditLogger = container.auditLogger;
            // first confirm there are no practitioners
            let resp = await request.get('/4_0_0/Practitioner').set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResourceCount(0);

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();
            // check that InternalAuditLog is created
            /**
             * @type {MongoDatabaseManager}
             */
            const mongoDatabaseManager = container.mongoDatabaseManager;
            /**
             * mongo connection
             * @type {import('mongodb').Db}
             */
            const fhirDb = await mongoDatabaseManager.getClientDbAsync();
            // noinspection JSValidateTypes
            /**
             * mongo auditEventDb connection
             * @type {import('mongodb').Db}
             */
            const auditEventDb = await mongoDatabaseManager.getAuditDbAsync();
            /**
             * @type {string}
             */
            const mongoCollectionName = "AuditEvent_4_0_0";
            /**
             * mongo collection
             * @type {import('mongodb').Collection}
             */
            const auditEventCollection = auditEventDb.collection(mongoCollectionName);
            // no audit logs should be created since there were no resources returned
            expect(await auditEventCollection.countDocuments()).toStrictEqual(0);

            // now add a record
            resp = await request
                .post('/4_0_0/Practitioner/1679033641/$merge?validate=true')
                .send(practitionerResource)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();
            let logs = await auditEventCollection.find({}).toArray();
            expect(logs.length).toStrictEqual(1);
            logs.forEach((log) => {
                delete log.meta.lastUpdated;
                delete log._id;
                delete log.id;
                delete log._uuid;
                delete log._sourceId;
                delete log.recorded;
            });
            expectedAuditEvents1.forEach((log) => {
                delete log.meta.lastUpdated;
                delete log._id;
                delete log.id;
                delete log._uuid;
                delete log._sourceId;
                delete log.recorded;
            });
            expect(logs).toStrictEqual(expectedAuditEvents1);

            // now add another record
            resp = await request
                .post('/4_0_0/Practitioner/0/$merge')
                .send(practitionerResource2)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            // wait for post request processing to finish
            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();
            // confirm the audit log is created in the AUDIT_EVENT_CLIENT_DB
            logs = await auditEventCollection.find({}).toArray();
            expect(logs.length).toStrictEqual(2);
            logs.forEach((log) => {
                delete log.meta.lastUpdated;
                delete log._id;
                delete log.id;
                delete log._uuid;
                delete log._sourceId;
                delete log.recorded;
            });
            expectedAuditEvents2.forEach((log) => {
                delete log.meta.lastUpdated;
                delete log._id;
                delete log.id;
                delete log._uuid;
                delete log._sourceId;
                delete log.recorded;
            });
            expect(logs).toStrictEqual(expectedAuditEvents2);

            // confirm no audit event log is created in the normal auditEventDb
            expect(
                (await fhirDb.collection(mongoCollectionName).find({}).toArray()).length
            ).toStrictEqual(0);

            // try to merge the same item again. No audit event should be created
            resp = await request
                .post('/4_0_0/Practitioner/0/$merge')
                .send(practitionerResource2)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: false, updated: false });

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();
            logs = await auditEventCollection.find({}).toArray();
            expect(logs.length).toStrictEqual(2);
            logs.forEach((log) => {
                delete log.meta.lastUpdated;
                delete log._id;
                delete log.id;
                delete log._uuid;
                delete log._sourceId;
                delete log.recorded;
            });
            expectedAuditEvents2.forEach((log) => {
                delete log.meta.lastUpdated;
                delete log._id;
                delete log.id;
                delete log._uuid;
                delete log._sourceId;
                delete log.recorded;
            });
            expect(logs).toStrictEqual(expectedAuditEvents2);

            // now check that we get the right record back
            resp = await request.get('/4_0_0/Practitioner/0').set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResourceCount(1);

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();
            // one audit log should be created
            logs = await auditEventCollection.find({}).toArray();
            expect(logs.length).toStrictEqual(3);
            logs.forEach((log) => {
                delete log.meta.lastUpdated;
                delete log._id;
                delete log.id;
                delete log._uuid;
                delete log._sourceId;
                delete log.recorded;
            });
            expectedAuditEvents3.forEach((log) => {
                delete log.meta.lastUpdated;
                delete log._id;
                delete log.id;
                delete log._uuid;
                delete log._sourceId;
                delete log.recorded;
            });
            expect(logs).toStrictEqual(expectedAuditEvents3);

            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResponse(expectedSinglePractitionerResource);
        });

        test('InternalAuditLog works with patient scope', async () => {
            const request = await createTestRequest((container) => {
                // Using unmocked audit logger to test creation of audit logs in db
                container.register(
                    'auditLogger',
                    (c) =>
                        new AuditLogger({
                            postRequestProcessor: c.postRequestProcessor,
                            databaseBulkInserter: c.fastDatabaseBulkInserter,
                            preSaveManager: c.preSaveManager,
                            configManager: c.configManager
                        })
                );
                return container;
            });
            const container = getTestContainer();

            /**
             * @type {PostRequestProcessor}
             */
            const postRequestProcessor = container.postRequestProcessor;
            /**
             * @type {import('../../../utils/auditLogger').AuditLogger}
             */
            const auditLogger = container.auditLogger;
            /**
             * @type {MongoDatabaseManager}
             */
            const mongoDatabaseManager = container.mongoDatabaseManager;
            /**
             * mongo auditEventDb connection
             * @type {import('mongodb').Db}
             */
            const auditEventDb = await mongoDatabaseManager.getAuditDbAsync();
            const fieldDate = new Date(moment.utc().format('YYYY-MM-DDTHH:mm:ssZ'));
            /**
             * @type {string}
             */
            const mongoCollectionName = "AuditEvent_4_0_0";
            /**
             * mongo collection
             * @type {import('mongodb').Collection}
             */
            const auditEventCollection = auditEventDb.collection(mongoCollectionName);

            // Creating audit event, should not create internal Audit log.
            let resp = await request
                .post('/4_0_0/AuditEvent/$merge')
                .send(auditEvent)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();
            let logs = await auditEventCollection.find({}).toArray();
            expect(logs.length).toStrictEqual(1);

            await createCallerPersonsAsync(PERSON1_UUID);

            // Creating audit event with patients scope, 200 should be received but object not created
            resp = await request
                .post('/4_0_0/AuditEvent/$merge')
                .send(auditEvent)
                .set(headers);
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveStatusCode(200);
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: false });

            // Create practitioner object so audit event is created
            resp = await request
                .post('/4_0_0/Practitioner/1679033641/$merge?validate=true')
                .send(practitionerResource)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();
            logs = await auditEventCollection.find({}).toArray();
            expect(logs.length).toStrictEqual(3);

            // No audit event must be fetched when using patients scope
            const currentDate = fieldDate.toISOString().split('T')[0];
            resp = await request
                .get(`/4_0_0/AuditEvent?date=le${currentDate}&date=ge${currentDate}`)
                .set(headers);
            expect(resp.body.length).toStrictEqual(0);

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();
            logs = await auditEventCollection.find({}).toArray();
            // No new audit event must be created as nothing is fetched
            expect(logs.length).toStrictEqual(3);
        });

        test('InternalAuditLog creates audit logs with patient-scoped headers', async () => {
            const request = await createTestRequest((container) => {
                // Using unmocked audit logger to test creation of audit logs in db
                container.register(
                    'auditLogger',
                    (c) =>
                        new AuditLogger({
                            postRequestProcessor: c.postRequestProcessor,
                            databaseBulkInserter: c.fastDatabaseBulkInserter,
                            preSaveManager: c.preSaveManager,
                            configManager: c.configManager
                        })
                );
                return container;
            });
            const container = getTestContainer();

            /**
             * @type {PostRequestProcessor}
             */
            const postRequestProcessor = container.postRequestProcessor;
            /**
             * @type {import('../../../utils/auditLogger').AuditLogger}
             */
            const auditLogger = container.auditLogger;
            /**
             * @type {MongoDatabaseManager}
             */
            const mongoDatabaseManager = container.mongoDatabaseManager;
            /**
             * mongo auditEventDb connection
             * @type {import('mongodb').Db}
             */
            const auditEventDb = await mongoDatabaseManager.getAuditDbAsync();
            /**
             * @type {string}
             */
            const mongoCollectionName = 'AuditEvent_4_0_0';
            /**
             * mongo collection
             * @type {import('mongodb').Collection}
             */
            const auditEventCollection = auditEventDb.collection(mongoCollectionName);

            expect(await auditEventCollection.countDocuments()).toStrictEqual(0);

            // create setup records with normal headers so patient-scoped read can find them
            let resp = await request
                .post(`/4_0_0/Patient/${patient.id}/$merge?validate=true`)
                .send(patient)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .post(`/4_0_0/Person/${person.id}/$merge?validate=true`)
                .send(person)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .post(`/4_0_0/Observation/${observation.id}/$merge?validate=true`)
                .send(observation)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();

            const initialCount = await auditEventCollection.countDocuments();

            // now read it back using patient-scoped headers (to generate an AuditEvent under patient scope)
            resp = await request.get(`/4_0_0/Observation/${observation.id}`).set(headers);
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResourceCount(1);

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();

            const logs = await auditEventCollection
                .find({})
                .sort({ 'meta.lastUpdated': -1, _id: -1 })
                .toArray();
            expect(logs.length).toStrictEqual(initialCount + 1);
            const latestLog = logs[0];
            delete latestLog.meta.lastUpdated;
            delete latestLog._id;
            delete latestLog.id;
            delete latestLog._uuid;
            delete latestLog._sourceId;
            delete latestLog.recorded;
            expect(latestLog).toStrictEqual(expectedPatientScopeAuditEvent);
        });

        test('InternalAuditLog creates audit logs with delegated actor (act claim)', async () => {
            const hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
            process.env.ENABLE_DELEGATED_ACCESS_DETECTION = 'true';
            const request = await createTestRequest((container) => {
                // Using unmocked audit logger to test creation of audit logs in db
                container.register(
                    'auditLogger',
                    (c) =>
                        new AuditLogger({
                            postRequestProcessor: c.postRequestProcessor,
                            databaseBulkInserter: c.fastDatabaseBulkInserter,
                            preSaveManager: c.preSaveManager,
                            configManager: c.configManager
                        })
                );
                return container;
            });
            const container = getTestContainer();

            /**
             * @type {PostRequestProcessor}
             */
            const postRequestProcessor = container.postRequestProcessor;
            /**
             * @type {import('../../../utils/auditLogger').AuditLogger}
             */
            const auditLogger = container.auditLogger;
            /**
             * @type {MongoDatabaseManager}
             */
            const mongoDatabaseManager = container.mongoDatabaseManager;
            /**
             * mongo auditEventDb connection
             * @type {import('mongodb').Db}
             */
            const auditEventDb = await mongoDatabaseManager.getAuditDbAsync();
            /**
             * @type {string}
             */
            const mongoCollectionName = 'AuditEvent_4_0_0';
            /**
             * mongo collection
             * @type {import('mongodb').Collection}
             */
            const auditEventCollection = auditEventDb.collection(mongoCollectionName);

            expect(await auditEventCollection.countDocuments()).toStrictEqual(0);

            // create setup records with normal headers so patient-scoped read can find them
            let resp = await request
                .post(`/4_0_0/Patient/${patient.id}/$merge?validate=true`)
                .send(patient)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .post(`/4_0_0/Person/${person.id}/$merge?validate=true`)
                .send(person)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .post(`/4_0_0/Observation/${observation.id}/$merge?validate=true`)
                .send(observation)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            // merge consent for delegated actor
            resp = await request
                .post(`/4_0_0/Consent/${consent.id}/$merge?validate=true`)
                .send(consent)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();

            const initialCount = await auditEventCollection.countDocuments();

            // build headers with a delegated actor (act claim)
            const delegatedHeaders = {
                ...getHeadersWithCustomPayload({
                    scope: 'patient/*.* user/*.* access/*.*',
                    username: 'patient-123@example.com',
                    clientFhirPersonId: PERSON1_UUID,
                    clientFhirPatientId: patient.id,
                    bwellFhirPersonId: PERSON1_UUID,
                    bwellFhirPatientId: patient.id,
                    sub: 'unique-identifier-123',
                    token_use: 'access',
                    act: {
                        reference: 'RelatedPerson/8d5fcbff-3707-405c-b0b2-3053a3adc013',
                        sub: 'related-person-sub-123'
                    },
                    entitlements: [CONSENT_ENTITLEMENT]
                }),
                Host: 'localhost:3000'
            };

            // read observation with delegated-actor patient-scoped headers
           // now read it back using patient-scoped headers (to generate an AuditEvent under patient scope)
            resp = await request.get(`/4_0_0/Observation/${observation.id}`).set(delegatedHeaders);
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResourceCount(1);

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();

            const logs = await auditEventCollection
                .find({})
                .sort({ 'meta.lastUpdated': -1, _id: -1 })
                .toArray();
            expect(logs.length).toStrictEqual(initialCount + 1);
            const latestLog = logs[0];
            delete latestLog.meta.lastUpdated;
            delete latestLog._id;
            delete latestLog.id;
            delete latestLog._uuid;
            delete latestLog._sourceId;
            delete latestLog.recorded;
            expect(latestLog).toStrictEqual(expectedDelegatedActorAuditEvent);
            delete process.env.ENABLE_DELEGATED_ACCESS_DETECTION;
            hintSpy.mockRestore();
        });

        test('InternalAuditLog records purposeOfEvent from entitlements claim on delegated token', async () => {
            const hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
            process.env.ENABLE_DELEGATED_ACCESS_DETECTION = 'true';
            const request = await createTestRequest((container) => {
                container.register(
                    'auditLogger',
                    (c) =>
                        new AuditLogger({
                            postRequestProcessor: c.postRequestProcessor,
                            databaseBulkInserter: c.fastDatabaseBulkInserter,
                            preSaveManager: c.preSaveManager,
                            configManager: c.configManager
                        })
                );
                return container;
            });
            const container = getTestContainer();
            const postRequestProcessor = container.postRequestProcessor;
            const auditLogger = container.auditLogger;
            const mongoDatabaseManager = container.mongoDatabaseManager;
            const auditEventDb = await mongoDatabaseManager.getAuditDbAsync();
            const auditEventCollection = auditEventDb.collection('AuditEvent_4_0_0');

            expect(await auditEventCollection.countDocuments()).toStrictEqual(0);

            // seed resources with admin headers
            const seedFixtures = [
                { url: `/4_0_0/Patient/${patient.id}/$merge?validate=true`, body: patient },
                { url: `/4_0_0/Person/${person.id}/$merge?validate=true`, body: person },
                { url: `/4_0_0/Observation/${observation.id}/$merge?validate=true`, body: observation },
                { url: `/4_0_0/Consent/${consent.id}/$merge?validate=true`, body: consent }
            ];
            for (const { url, body } of seedFixtures) {
                const seedResp = await request.post(url).send(body).set(getHeaders());
                // noinspection JSUnresolvedFunction
                expect(seedResp).toHaveMergeResponse({ created: true });
            }

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();

            const initialCount = await auditEventCollection.countDocuments();

            // delegated headers + entitlements claim
            const delegatedHeadersWithEntitlements = {
                ...getHeadersWithCustomPayload({
                    scope: 'patient/*.* user/*.* access/*.*',
                    username: 'patient-123@example.com',
                    clientFhirPersonId: PERSON1_UUID,
                    clientFhirPatientId: patient.id,
                    bwellFhirPersonId: PERSON1_UUID,
                    bwellFhirPatientId: patient.id,
                    sub: 'unique-identifier-123',
                    token_use: 'access',
                    act: {
                        reference: 'RelatedPerson/8d5fcbff-3707-405c-b0b2-3053a3adc013',
                        sub: 'related-person-sub-123'
                    },
                    entitlements: [CONSENT_ENTITLEMENT, 'FAMRQT']
                }),
                Host: 'localhost:3000'
            };

            const resp = await request
                .get(`/4_0_0/Observation/${observation.id}`)
                .set(delegatedHeadersWithEntitlements);
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResourceCount(1);

            await postRequestProcessor.waitTillDoneAsync({ requestId });
            await auditLogger.flushAsync();

            const logs = await auditEventCollection
                .find({})
                .sort({ 'meta.lastUpdated': -1, _id: -1 })
                .toArray();
            expect(logs.length).toStrictEqual(initialCount + 1);

            const latestLog = logs[0];
            delete latestLog.meta.lastUpdated;
            delete latestLog._id;
            delete latestLog.id;
            delete latestLog._uuid;
            delete latestLog._sourceId;
            delete latestLog.recorded;
            expect(latestLog).toStrictEqual(expectedDelegatedActorWithEntitlementsAuditEvent);
            delete process.env.ENABLE_DELEGATED_ACCESS_DETECTION;
            hintSpy.mockRestore();
        });
    });

    describe('History read audit', () => {
        const practitionerUuid = 'aa8a8ff8-af25-5878-8cf3-bc74227d44dd';

        /**
         * Creates each practitioner and updates it once, so version 1 of each lands in the history
         * collection, then clears the pending audit queue. Uses the real AuditLogger.
         */
        async function arrangeAsync(practitioners) {
            const request = await createTestRequest((container) => {
                // Using unmocked audit logger to test creation of audit logs in db
                container.register(
                    'auditLogger',
                    (c) =>
                        new AuditLogger({
                            postRequestProcessor: c.postRequestProcessor,
                            databaseBulkInserter: c.fastDatabaseBulkInserter,
                            preSaveManager: c.preSaveManager,
                            configManager: c.configManager
                        })
                );
                return container;
            });
            const container = getTestContainer();
            const flushAsync = async () => {
                await container.postRequestProcessor.waitTillDoneAsync({ requestId });
                await container.auditLogger.flushAsync();
            };
            const auditEventDb = await container.mongoDatabaseManager.getAuditDbAsync();
            const auditEventCollection = auditEventDb.collection('AuditEvent_4_0_0');

            // every request in this file shares one request id, so wait for each write's post-request
            // history flush before the next write or any read of history
            const postRequestProcessor = container.postRequestProcessor;
            for (const practitioner of practitioners) {
                let resp = await request
                    .post(`/4_0_0/Practitioner/${practitioner.id}/$merge?validate=true`)
                    .send(practitioner)
                    .set(getHeaders());
                expect(resp).toHaveMergeResponse({ created: true });
                await postRequestProcessor.waitTillDoneAsync({ requestId });
                resp = await request
                    .post(`/4_0_0/Practitioner/${practitioner.id}/$merge?validate=true`)
                    .send({ ...practitioner, active: !practitioner.active })
                    .set(getHeaders());
                expect(resp).toHaveMergeResponse({ updated: true });
                await postRequestProcessor.waitTillDoneAsync({ requestId });
            }
            await flushAsync();
            return { request, flushAsync, auditEventCollection };
        }

        const readEntityReferences = (log) => log.entity.map((e) => e.what.reference);
        const requestUrlOf = (log) => log.entity[0].detail.find((d) => d.type === 'requestUrl').valueString;

        test.each([
            ['_history', `/4_0_0/Practitioner/_history`],
            ['_history/:id', `/4_0_0/Practitioner/${practitionerResource.id}/_history`],
            ['version read', `/4_0_0/Practitioner/${practitionerResource.id}/_history/1`]
        ])('%s creates a read audit event', async (_operation, url) => {
            const { request, flushAsync, auditEventCollection } = await arrangeAsync([practitionerResource]);

            const resp = await request.get(url).set(getHeaders());
            expect(resp.status).toBe(200);
            await flushAsync();

            // exactly one read audit event, for this resource
            const logs = await auditEventCollection.find({ action: 'R' }).toArray();
            expect(logs).toHaveLength(1);
            expect(readEntityReferences(logs[0])).toStrictEqual([`Practitioner/${practitionerUuid}`]);
            expect(requestUrlOf(logs[0])).toStrictEqual(url);
        });

        test('type-level _history lists every returned resource once in a single event', async () => {
            const { request, flushAsync, auditEventCollection } = await arrangeAsync([
                practitionerResource,
                practitionerResource2
            ]);
            // the references the server itself assigned when it audited the two creates
            const created = await auditEventCollection.find({ action: 'C' }).toArray();
            const expectedReferences = [...new Set(created.flatMap(readEntityReferences))].sort();
            expect(expectedReferences).toHaveLength(2);

            const resp = await request.get('/4_0_0/Practitioner/_history').set(getHeaders());
            expect(resp.status).toBe(200);
            await flushAsync();

            const logs = await auditEventCollection.find({ action: 'R' }).toArray();
            expect(logs).toHaveLength(1);
            // each resource has one history row per prior version; it must still be listed once
            expect([...readEntityReferences(logs[0])].sort()).toStrictEqual(expectedReferences);
        });

        test.each([
            ['an unknown version', `/4_0_0/Practitioner/${practitionerResource.id}/_history/99`, getHeaders(), 404],
            [
                'a patient-scoped caller',
                `/4_0_0/Practitioner/${practitionerResource.id}/_history`,
                getHeaders('patient/*.* access/*.* user/*.*'),
                403
            ]
        ])('%s does not create a read audit event', async (_case, url, headers, expectedStatus) => {
            const { request, flushAsync, auditEventCollection } = await arrangeAsync([practitionerResource]);

            const resp = await request.get(url).set(headers);
            expect(resp.status).toBe(expectedStatus);
            await flushAsync();

            expect(await auditEventCollection.countDocuments({ action: 'R' })).toStrictEqual(0);
        });
    });
});
