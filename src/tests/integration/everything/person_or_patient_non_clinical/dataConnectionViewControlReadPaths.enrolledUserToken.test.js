/**
 * Read-path specs for an enrolled client with a user token. All data is synthetic.
 */
const { describe, beforeEach, afterEach, test, expect, jest: jestObj } = require('@jest/globals');
const { PatientDataViewControlManager } = require('../../../../utils/patientDataViewController');
const deepcopy = require('deepcopy');
const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getHeadersWithAdmin,
    getCustomGraphQLHeaders
} = require('../../common');
const { PERSON_ID, userHeaders, userGraphqlHeaders } = require('./viewControlUserFixtures');
const {
    fx,
    BLOCKED_UUID,
    BLOCKED,
    UNBLOCKED,
    UNBLOCKED_UUID,
    CONSENT_ID,
    idsOf,
    allIdValues,
    gqlV1Ids,
    createRequestHelpers
} = require('./dataConnectionViewControlReadPathsHelpers');

describe('dataConnectionViewControl Consent on REST search/read and GraphQL v1', () => {
    let savedEnrolled;
    let request;

    const { merge, gqlV1, seed } = createRequestHelpers(
        () => request,
        (created) => {
            request = created;
        }
    );

    beforeEach(async () => {
        savedEnrolled = process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL;
        process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL = 'healthsystem1';
        await commonBeforeEach();
    });

    afterEach(async () => {
        if (savedEnrolled === undefined) {
            delete process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL;
        } else {
            process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL = savedEnrolled;
        }
        await commonAfterEach();
    });


    describe('enrolled client, user token', () => {
        beforeEach(async () => {
            await seed();
        });

        test.each([
            ['default (array) response', '/4_0_0/CarePlan'],
            ['bundle response', '/4_0_0/CarePlan?_bundle=1'],
            ['streaming response', '/4_0_0/CarePlan?_streamResponse=1']
        ])('REST search hides the blocked resource and keeps the unblocked one: %s', async (_name, url) => {
            const resp = await request.get(url).set(userHeaders());
            expect(resp.status).toBe(200);
            expect(idsOf(resp.body)).toEqual([UNBLOCKED]);
        });

        test('REST search by explicit _id still hides the blocked resource', async () => {
            const resp = await request
                .get(`/4_0_0/CarePlan?_id=${BLOCKED_UUID},${UNBLOCKED}`)
                .set(userHeaders());
            expect(idsOf(resp.body)).toEqual([UNBLOCKED]);
        });

        test('REST search keeps a caller-supplied _id:not next to the consent exclusion', async () => {
            const resp = await request
                .get(`/4_0_0/CarePlan?_id:not=${UNBLOCKED}`)
                .set(userHeaders());
            expect(resp.status).toBe(200);
            expect(idsOf(resp.body)).toEqual([]);
        });

        test('REST read-by-id of the blocked resource is a 404 identical to a missing resource', async () => {
            const blocked = await request.get(`/4_0_0/CarePlan/${BLOCKED_UUID}`).set(userHeaders());
            const missingId = '00000000-0000-4000-8000-000000000000';
            const missing = await request.get(`/4_0_0/CarePlan/${missingId}`).set(userHeaders());
            expect(blocked.status).toBe(404);
            expect(missing.status).toBe(404);
            const normalise = (body, id) => JSON.stringify(body).split(id).join('<id>');
            expect(normalise(blocked.body, BLOCKED_UUID)).toEqual(normalise(missing.body, missingId));
        });

        test('REST read-by-id of an unblocked resource is still 200', async () => {
            const resp = await request.get(`/4_0_0/CarePlan/${UNBLOCKED}`).set(userHeaders());
            expect(resp.status).toBe(200);
            expect(resp.body.id).toBe(UNBLOCKED);
        });

        test('GraphQL v1 query without arguments hides the blocked resource', async () => {
            const resp = await gqlV1('query { carePlan { entry { resource { id } } } }');
            expect(gqlV1Ids(resp)).toEqual([UNBLOCKED]);
        });

        test('GraphQL v1 query shaped like health-data-service (patient person proxy + _id) hides it', async () => {
            const query = `query {
                carePlan(patient: { value: "Patient/person.${PERSON_ID}" }) { entry { resource { id } } }
            }`;
            expect(gqlV1Ids(await gqlV1(query))).toEqual([UNBLOCKED]);

            const byIds = `query {
                carePlan(_id: { value: "${BLOCKED_UUID},${UNBLOCKED}" }) { entry { resource { id } } }
            }`;
            expect(gqlV1Ids(await gqlV1(byIds))).toEqual([UNBLOCKED]);
        });

        test('GraphQL v2 still hides it (regression guard)', async () => {
            const resp = await request
                .post('/4_0_0/$graphqlv2')
                .send({ operationName: null, variables: {}, query: 'query { carePlans { entry { resource { id } } } }' })
                .set(userGraphqlHeaders());
            expect(gqlV1Ids(resp)).toEqual([UNBLOCKED_UUID]);
        });

        test('the Consent is loaded once per request, not once per resolver / query (no N+1)', async () => {
            const spy = jestObj.spyOn(PatientDataViewControlManager.prototype, 'getConsentAsync');
            try {
                const resp = await gqlV1(`query {
                    carePlan { entry { resource { id } } }
                    condition { entry { resource { id } } }
                    procedure { entry { resource { id } } }
                }`);
                expect(resp.body.errors).toBeUndefined();
                expect(spy).toHaveBeenCalledTimes(1);

                spy.mockClear();
                await request.get('/4_0_0/CarePlan').set(userHeaders());
                expect(spy).toHaveBeenCalledTimes(1);
            } finally {
                spy.mockRestore();
            }
        });

        test.each([
            ['GraphQL v2 with several resolvers', (r) => r.post('/4_0_0/$graphqlv2').send({
                operationName: null,
                variables: {},
                query: `query {
                    carePlans { entry { resource { id } } }
                    conditions { entry { resource { id } } }
                    procedures { entry { resource { id } } }
                }`
            }).set(userGraphqlHeaders())],
            ['$everything', (r) => r.get(`/4_0_0/Patient/person.${PERSON_ID}/$everything`).set(userHeaders())]
        ])('the Consent is loaded once per request: %s', async (_name, send) => {
            const spy = jestObj.spyOn(PatientDataViewControlManager.prototype, 'getConsentAsync');
            try {
                const resp = await send(request);
                expect(resp.status).toBe(200);
                // the user's own Consent may come back and name the blocked CarePlan in its
                // provision; what must not come back is the blocked resource itself
                expect(allIdValues(resp.body)).not.toEqual(expect.arrayContaining([BLOCKED_UUID]));
                expect(allIdValues(resp.body)).not.toEqual(expect.arrayContaining([BLOCKED]));
                expect(spy).toHaveBeenCalledTimes(1);
            } finally {
                spy.mockRestore();
            }
        });

        test.each([
            ['REST search', (r) => r.get('/4_0_0/CarePlan').set(userHeaders()),
                (resp) => expect(resp.status).toBeGreaterThanOrEqual(500)],
            // the stream has started when the lookup fails, so the status is already 200: the failure
            // shows as an error OperationOutcome entry and no CarePlan is sent
            ['live $everything', (r) => r.get(`/4_0_0/Patient/person.${PERSON_ID}/$everything`).set(userHeaders()),
                (resp) => {
                    const outcomes = (resp.body.entry || [])
                        .map((e) => e.resource)
                        .filter((r) => r?.resourceType === 'OperationOutcome');
                    expect(outcomes).toHaveLength(1);
                    expect(outcomes[0].issue[0].severity).toBe('error');
                    expect(allIdValues(resp.body)).not.toContain(BLOCKED_UUID);
                    expect(allIdValues(resp.body)).not.toContain(UNBLOCKED_UUID);
                }],
            ['GraphQL v1', () => gqlV1('query { carePlan { entry { resource { id } } } }'),
                (resp) => expect(resp.body.errors).toBeDefined()]
        ])('a failed Consent lookup fails the request and returns no data: %s', async (_name, send, assertFailed) => {
            const spy = jestObj.spyOn(PatientDataViewControlManager.prototype, 'getConsentAsync')
                .mockRejectedValue(new Error('consent store unavailable'));
            try {
                const resp = await send(request);
                assertFailed(resp);
                const body = String(resp.text);
                expect(body).not.toContain(BLOCKED);
                expect(body).not.toContain(UNBLOCKED);
                // the internal error message is not sent to the caller
                expect(body).not.toContain('consent store unavailable');
            } finally {
                spy.mockRestore();
            }
        });

        // _include/_revinclude are accepted but not implemented: no search returns included resources,
        // so they are not a path around the Consent. The service-token rows prove that (a service
        // token is not filtered, so it would get the included CarePlan if includes worked). If they
        // are ever implemented these rows fail, and the included resources need the view-control
        // filter too.
        describe('_include/_revinclude aimed at the blocked CarePlan', () => {
            beforeEach(async () => {
                const security = ['access', 'owner', 'sourceAssigningAuthority'].map((tag) => ({
                    system: `https://www.icanbwell.com/${tag}`,
                    code: 'healthsystem1'
                }));
                await merge('Procedure', {
                    resourceType: 'Procedure',
                    id: 'procedure-based-on-blocked',
                    meta: { source: 'healthsystem1', security },
                    status: 'completed',
                    subject: { reference: 'Patient/patient1' },
                    basedOn: [{ reference: `CarePlan/${BLOCKED}` }]
                });
            });

            const resourcesOf = (body) => (body.entry || []).map((e) => e.resource);
            test.each([
                ['_include', '/4_0_0/Procedure?_id=procedure-based-on-blocked&_include=Procedure:based-on&_bundle=1', 'Procedure'],
                ['_revinclude', '/4_0_0/Patient?_id=patient1&_revinclude=CarePlan:subject&_bundle=1', 'Patient']
            ])('%s returns no included resources at all, even for a service token', async (_name, url, primaryType) => {
                for (const headers of [getHeaders(), userHeaders()]) {
                    const resp = await request.get(url).set(headers);
                    expect(resp.status).toBe(200);
                    const resources = resourcesOf(resp.body);
                    expect(resources.length).toBeGreaterThan(0);
                    expect(resources.map((r) => r.resourceType)).toEqual(resources.map(() => primaryType));
                    expect(allIdValues(resp.body)).not.toEqual(expect.arrayContaining([BLOCKED]));
                    expect(allIdValues(resp.body)).not.toEqual(expect.arrayContaining([BLOCKED_UUID]));
                }
            });
        });

        test('resource types the Consent does not mention are unaffected', async () => {
            const resp = await request.get('/4_0_0/Condition').set(userHeaders());
            expect(resp.status).toBe(200);
            expect(idsOf(resp.body).length).toBeGreaterThan(0);
        });

        // The mutation's Patient lookup resolves the caller's linked patients without recording the
        // Person owner; the Practitioner lookup that follows applies view control in the same
        // request and must still find the owner.
        test('GraphQL v1 updateGeneralPractitioner succeeds after an earlier linked-patient lookup', async () => {
            await merge('Practitioner', fx('Practitioner/practitioner.json'));
            const resp = await gqlV1(`mutation {
                updateGeneralPractitioner(patientId: "patient1", practitionerId: "1679033641", remove: false) {
                    id
                    generalPractitioner { ... on Practitioner { id } }
                }
            }`);
            expect(resp.body.errors).toBeUndefined();
            expect(resp.body.data.updateGeneralPractitioner.generalPractitioner).toEqual([{ id: '1679033641' }]);
        });

        test('service token (no user) still sees the blocked resource everywhere', async () => {
            const search = await request.get('/4_0_0/CarePlan').set(getHeaders());
            expect(idsOf(search.body)).toContain(BLOCKED);
            const read = await request.get(`/4_0_0/CarePlan/${BLOCKED_UUID}`).set(getHeaders());
            expect(read.status).toBe(200);
            const gql = await gqlV1('query { carePlan { entry { resource { id } } } }', getCustomGraphQLHeaders({
                scope: 'user/*.* access/*.*', username: 'svc', client_id: 'svc', token_use: 'access'
            }));
            expect(gqlV1Ids(gql)).toContain(BLOCKED);
        });

        test('admin token still sees the blocked resource', async () => {
            const search = await request.get('/4_0_0/CarePlan').set(getHeadersWithAdmin());
            expect(idsOf(search.body)).toContain(BLOCKED);
            const read = await request.get(`/4_0_0/CarePlan/${BLOCKED_UUID}`).set(getHeadersWithAdmin());
            expect(read.status).toBe(200);
        });

        test('deleting the Consent makes the resource visible again on every path', async () => {
            const del = await request.delete(`/4_0_0/Consent/${CONSENT_ID}`).set(getHeaders());
            expect(del.status).toBe(204);

            const search = await request.get('/4_0_0/CarePlan').set(userHeaders());
            expect(idsOf(search.body).sort()).toEqual([BLOCKED, UNBLOCKED]);
            const read = await request.get(`/4_0_0/CarePlan/${BLOCKED_UUID}`).set(userHeaders());
            expect(read.status).toBe(200);
            const gql = await gqlV1('query { carePlan { entry { resource { id } } } }');
            expect(gqlV1Ids(gql)).toContain(BLOCKED);
        });

        // Documented behavior: the consent filter is NOT applied to history/version reads. Patient-scoped
        // user tokens are rejected on those endpoints anyway (403), so nothing leaks today; this pins
        // that so that if history is ever opened to user tokens the consent has to be wired in.
        test.each([
            ['history by id', `/4_0_0/CarePlan/${BLOCKED_UUID}/_history`],
            ['type-level history', '/4_0_0/CarePlan/_history'],
            ['version read', `/4_0_0/CarePlan/${BLOCKED_UUID}/_history/1`]
        ])('history not covered by the consent filter, rejected for user tokens: %s', async (_name, url) => {
            const resp = await request.get(url).set(userHeaders());
            expect(resp.status).toBe(403);
        });
    });
});
