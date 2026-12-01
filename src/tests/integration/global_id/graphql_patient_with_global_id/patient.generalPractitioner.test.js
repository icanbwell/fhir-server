const expectedUpdateGraphQlResponse = require('./fixtures/expected_update_graphql_response.json');
const expectedPractitionerMissingUserScopesResponse = require('./fixtures/expected_practitioner_missing_user_scopes_response.json');
const expectedPractitionerMissingAccessScopesResponse = require('./fixtures/expected_practitioner_missing_access_scopes_response.json');

const patientBundleResource = require('./fixtures/patients.json');
const practitionerBundleResource = require('./fixtures/practitioners.json');

const fs = require('fs');
const path = require('path');

const updatePractitionerQuery = fs.readFileSync(
    path.resolve(__dirname, './fixtures/updatePractitioner.graphql'),
    'utf8'
);

const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getGraphQLHeaders,
    getUnAuthenticatedGraphQLHeaders,
    createTestRequest,
    getTestContainer
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { AuditLogger } = require('../../../../utils/auditLogger');

/**
 * Waits for the audit entries of earlier requests to reach the audit collection and returns
 * the count. Each request queues its read audit entries as post-request tasks that finish
 * after the response is sent, and the post-request wait can return while the last task is
 * still running, so one flush right after it may write only some of the entries. Wait,
 * flush and count again until the expected count shows up or the timeout passes.
 * @param {Object} params
 * @param {import('../../../../utils/postRequestProcessor').PostRequestProcessor} params.postRequestProcessor
 * @param {import('../../../../utils/auditLogger').AuditLogger} params.auditLogger
 * @param {import('mongodb').Collection} params.collection
 * @param {number} params.expectedCount
 * @param {number} [params.timeoutInMs]
 * @return {Promise<number>}
 */
async function waitForAuditCountAsync({
    postRequestProcessor,
    auditLogger,
    collection,
    expectedCount,
    timeoutInMs = 10000
}) {
    const deadline = Date.now() + timeoutInMs;
    let count = 0;
    while (Date.now() < deadline) {
        await postRequestProcessor.waitTillAllRequestsDoneAsync({});
        await auditLogger.flushAsync();
        count = await collection.countDocuments();
        if (count >= expectedCount) {
            return count;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return count;
}

// No mockHttpContext() here: it gives every request in a test the same request id, so one
// request's post-request cleanup can clear the audit tasks another request has just queued.
// Each request gets its own id, as in production, so every read audit entry is written.
describe('GraphQL Patient Tests', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    describe('GraphQL Update General Practitioner', () => {
        test('GraphQL Update General Practitioner for Patient', async () => {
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
            const graphqlQueryText = updatePractitionerQuery.replace(/\\n/g, '');
            /**
             * @type {MongoDatabaseManager}
             */
            const mongoDatabaseManager = container.mongoDatabaseManager;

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
            const internalAuditEventCollection = auditEventDb.collection(mongoCollectionName);
            // start clean: a failed earlier attempt (jest retry) never reaches the cleanup below
            await internalAuditEventCollection.deleteMany({});
            // no audit logs should be created since there were no resources returned
            expect(await internalAuditEventCollection.countDocuments()).toStrictEqual(0);

            let resp = await request.get('/4_0_0/Patient').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(0);

            resp = await request.get('/4_0_0/Practitioner').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(0);

            resp = await request
                .post('/4_0_0/Patient/1/$merge')
                .send(patientBundleResource)
                .set(getHeaders())
                .expect(200);

            resp = await request
                .post('/4_0_0/Practitioner/1/$merge')
                .send(practitionerBundleResource)
                .set(getHeaders())
                .expect(200);

            resp = await request.get('/4_0_0/Patient/').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(2);

            resp = await request.get('/4_0_0/Practitioner/').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(2);

            expect(
                await waitForAuditCountAsync({
                    postRequestProcessor,
                    auditLogger,
                    collection: internalAuditEventCollection,
                    expectedCount: 4
                })
            ).toStrictEqual(4);
            // clear out audit table
            await internalAuditEventCollection.deleteMany({});

            resp = await request
                .post('/$graphql')
                .send({
                    operationName: null,
                    variables: {},
                    query: graphqlQueryText
                })
                .set(
                    getGraphQLHeaders(
                        'user/Patient.read user/Patient.write user/Practitioner.read access/client.*'
                    )
                )
                .expect(200);

            const body = resp.body;
            if (body.errors) {
                console.log(body.errors);
                expect(body.errors).toBeUndefined();
            }
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResponse(expectedUpdateGraphQlResponse);

            // check that the audit entry is made
            expect(
                await waitForAuditCountAsync({
                    postRequestProcessor,
                    auditLogger,
                    collection: internalAuditEventCollection,
                    expectedCount: 4
                })
            ).toStrictEqual(4);
        });
        test('GraphQL Update General Practitioner for Patient (unauthenticated)', async () => {
            const request = await createTestRequest();
            const graphqlQueryText = updatePractitionerQuery.replace(/\\n/g, '');

            let resp = await request.get('/4_0_0/Patient').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(0);

            resp = await request.get('/4_0_0/Practitioner').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(0);

            resp = await request
                .post('/4_0_0/Patient/1/$merge')
                .send(patientBundleResource)
                .set(getHeaders())
                .expect(200);

            resp = await request
                .post('/4_0_0/Practitioner/1/$merge')
                .send(practitionerBundleResource)
                .set(getHeaders())
                .expect(200);

            resp = await request.get('/4_0_0/Patient/').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(2);

            resp = await request.get('/4_0_0/Practitioner/').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(2);

            await request
                .post('/$graphql')
                .send({
                    operationName: null,
                    variables: {},
                    query: graphqlQueryText
                })
                .set(getUnAuthenticatedGraphQLHeaders())
                .expect(401);
        });
        test('GraphQL Update General Practitioner for Patient (missing user scopes)', async () => {
            const request = await createTestRequest();
            const graphqlQueryText = updatePractitionerQuery.replace(/\\n/g, '');

            let resp = await request.get('/4_0_0/Patient').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(0);

            resp = await request.get('/4_0_0/Practitioner').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(0);

            resp = await request
                .post('/4_0_0/Patient/1/$merge')
                .send(patientBundleResource)
                .set(getHeaders())
                .expect(200);

            resp = await request
                .post('/4_0_0/Practitioner/1/$merge')
                .send(practitionerBundleResource)
                .set(getHeaders())
                .expect(200);

            resp = await request.get('/4_0_0/Patient/').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(2);

            resp = await request.get('/4_0_0/Practitioner/').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(2);

            resp = await request
                .post('/$graphql')
                .send({
                    operationName: null,
                    variables: {},
                    query: graphqlQueryText
                })
                .set(getGraphQLHeaders('user/Patient.read user/Practitioner.read access/client.*'))
                .expect(200);

            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResponse(expectedPractitionerMissingUserScopesResponse);
        });
        test('GraphQL Update General Practitioner for Patient (missing access scopes)', async () => {
            const request = await createTestRequest();
            const graphqlQueryText = updatePractitionerQuery.replace(/\\n/g, '');

            let resp = await request.get('/4_0_0/Patient').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(0);

            resp = await request.get('/4_0_0/Practitioner').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(0);

            resp = await request
                .post('/4_0_0/Patient/1/$merge')
                .send(patientBundleResource)
                .set(getHeaders())
                .expect(200);

            resp = await request
                .post('/4_0_0/Practitioner/1/$merge')
                .send(practitionerBundleResource)
                .set(getHeaders())
                .expect(200);

            resp = await request.get('/4_0_0/Patient/').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(2);

            resp = await request.get('/4_0_0/Practitioner/').set(getHeaders()).expect(200);
            expect(resp.body.length).toBe(2);

            resp = await request
                .post('/$graphql')
                .send({
                    operationName: null,
                    variables: {},
                    query: graphqlQueryText
                })
                .set(
                    getGraphQLHeaders(
                        'user/Patient.read user/Patient.write user/Practitioner.read access/fake.*'
                    )
                )
                .expect(200);

            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResponse(expectedPractitionerMissingAccessScopesResponse);
        });
    });
});
