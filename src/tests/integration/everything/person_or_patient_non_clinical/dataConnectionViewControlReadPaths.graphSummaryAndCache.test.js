/**
 * Read-path specs for $graph, $summary, mixed exclusion lists and the $everything cache. All data is synthetic.
 */
const { describe, beforeEach, afterEach, test, expect, jest: jestObj } = require('@jest/globals');
const { PatientDataViewControlManager } = require('../../../../utils/patientDataViewController');
const deepcopy = require('deepcopy');
const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    createTestRequest,
    getHeadersWithCustomPayload,
    getTestContainer
} = require('../../common');
const { PERSON_ID, USER_PAYLOAD, userHeaders, userGraphqlHeaders } = require('./viewControlUserFixtures');
const {
    fx,
    SEED,
    BLOCKED_UUID,
    BLOCKED,
    UNBLOCKED,
    UNBLOCKED_UUID,
    consentBlocking,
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


    // $summary is built on the same graph as $graph, so both are covered by the filter on the graph's
    // link queries: the start resource, a reverse link and a forward link.
    describe('$graph and $summary', () => {
        const PATIENT_UUID = '24a5930e-11b4-5525-b482-669174917044';
        const graphDefinition = (start, link) => ({
            resourceType: 'GraphDefinition', id: 'g', name: 'g', status: 'active', start, link
        });
        const reverseCarePlanGraph = graphDefinition('Patient', [
            { target: [{ type: 'CarePlan', params: 'patient={ref}' }] }
        ]);
        const forwardPatientGraph = graphDefinition('CarePlan', [
            { path: 'subject', target: [{ type: 'Patient' }] }
        ]);
        const postGraph = (r, url, body, headers) => r.post(url).set(headers).send(body);
        // $graph answers with source ids and $summary with uuids, so a resource counts as returned
        // under either
        const carePlanIds = (resp) => allIdValues(resp.body).filter((id) => [
            BLOCKED, UNBLOCKED, BLOCKED_UUID, UNBLOCKED_UUID
        ].includes(id));
        const returns = (resp, ...ids) => ids.some((id) => allIdValues(resp.body).includes(id));

        test.each([
            ['$graph reverse link', (r, h) => postGraph(r, `/4_0_0/Patient/${PATIENT_UUID}/$graph`, reverseCarePlanGraph, h)],
            ['$summary', (r, h) => r.get(`/4_0_0/Patient/person.${PERSON_ID}/$summary`).set(h)]
        ])('%s hides the blocked CarePlan from a user token but not from a service token', async (_name, send) => {
            await seed();

            const user = await send(request, userHeaders());
            expect(user.status).toBe(200);
            expect(returns(user, BLOCKED, BLOCKED_UUID)).toBe(false);
            expect(returns(user, UNBLOCKED, UNBLOCKED_UUID)).toBe(true);

            const service = await send(request, getHeaders());
            expect(service.status).toBe(200);
            expect(returns(service, BLOCKED, BLOCKED_UUID)).toBe(true);
        });

        test('$graph started on the blocked CarePlan returns nothing to a user token', async () => {
            await seed();
            const simple = graphDefinition('CarePlan', [{ path: 'subject', target: [{ type: 'Patient' }] }]);
            const user = await postGraph(request, `/4_0_0/CarePlan/${BLOCKED_UUID}/$graph`, simple, userHeaders());
            expect(returns(user, BLOCKED, BLOCKED_UUID)).toBe(false);

            const service = await postGraph(request, `/4_0_0/CarePlan/${BLOCKED_UUID}/$graph`, simple, getHeaders());
            expect(returns(service, BLOCKED, BLOCKED_UUID)).toBe(true);
        });

        test('$graph forward link does not return a Patient the Consent hides', async () => {
            await seed(consentBlocking([`Patient/${PATIENT_UUID}`]));
            const user = await postGraph(request, `/4_0_0/CarePlan/${UNBLOCKED_UUID}/$graph`, forwardPatientGraph, userHeaders());
            expect(returns(user, 'patient1', PATIENT_UUID)).toBe(false);

            const service = await postGraph(request, `/4_0_0/CarePlan/${UNBLOCKED_UUID}/$graph`, forwardPatientGraph, getHeaders());
            expect(returns(service, 'patient1', PATIENT_UUID)).toBe(true);
        });

        test.each([
            ['$graph', (r) => postGraph(r, `/4_0_0/Patient/${PATIENT_UUID}/$graph`, reverseCarePlanGraph, userHeaders())],
            ['$summary', (r) => r.get(`/4_0_0/Patient/person.${PERSON_ID}/$summary`).set(userHeaders())]
        ])('a failed Consent lookup returns no data: %s', async (_name, send) => {
            await seed();
            const spy = jestObj.spyOn(PatientDataViewControlManager.prototype, 'getConsentAsync')
                .mockRejectedValue(new Error('consent store unavailable'));
            try {
                const resp = await send(request);
                expect(carePlanIds(resp)).toEqual([]);
                expect(String(resp.text)).not.toContain('consent store unavailable');
            } finally {
                spy.mockRestore();
            }
        });
    });

    describe('saving a Consent invalidates the cached $summary', () => {
        const CACHE_ENV = [
            'ENABLE_REDIS',
            'ENABLE_REDIS_CACHE_WRITE_FOR_SUMMARY_OPERATION',
            'ENABLE_REDIS_CACHE_READ_FOR_SUMMARY_OPERATION'
        ];
        let savedCacheEnv;
        beforeEach(() => {
            savedCacheEnv = CACHE_ENV.map((name) => process.env[name]);
            CACHE_ENV.forEach((name) => { process.env[name] = '1'; });
        });
        afterEach(() => {
            CACHE_ENV.forEach((name, i) => {
                if (savedCacheEnv[i] === undefined) {
                    delete process.env[name];
                } else {
                    process.env[name] = savedCacheEnv[i];
                }
            });
        });

        test('the next read is rebuilt under the new Consent', async () => {
            await seed();
            const summary = () => request.get(`/4_0_0/Patient/person.${PERSON_ID}/$summary`).set(userHeaders());
            const returns = (resp, ...ids) => ids.some((id) => allIdValues(resp.body).includes(id));

            const miss = await summary();
            expect(miss.headers).toHaveProperty('x-cache', 'Miss');
            expect(returns(miss, BLOCKED, BLOCKED_UUID)).toBe(false);
            expect(returns(miss, UNBLOCKED, UNBLOCKED_UUID)).toBe(true);
            expect((await summary()).headers).toHaveProperty('x-cache', 'Hit');

            // the Consent now hides the other CarePlan instead; a PUT replaces provision.data, where
            // $merge would add to it
            const changed = consentBlocking([`CarePlan/${UNBLOCKED_UUID}`]);
            const put = await request.put(`/4_0_0/Consent/${changed.id}`).send(changed).set(getHeaders());
            expect(put.status).toBeLessThan(300);

            // the invalidation runs after the response is sent: poll until the cache is rebuilt
            let rebuilt;
            for (let attempt = 0; attempt < 50; attempt++) {
                rebuilt = await summary();
                if (rebuilt.headers['x-cache'] === 'Miss') {
                    break;
                }
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            expect(rebuilt.headers).toHaveProperty('x-cache', 'Miss');
            expect(returns(rebuilt, BLOCKED, BLOCKED_UUID)).toBe(true);
            expect(returns(rebuilt, UNBLOCKED, UNBLOCKED_UUID)).toBe(false);
        });

        // e.g. the generation bump after a Consent save failed, so the stale entry is still served
        test('a cache hit drops resources the Consent now hides, even if they were cached', async () => {
            await seed();
            const summary = () => request.get(`/4_0_0/Patient/person.${PERSON_ID}/$summary`).set(userHeaders());
            const returns = (resp, ...ids) => ids.some((id) => allIdValues(resp.body).includes(id));

            // the entry is cached while the Consent hides nothing
            const spy = jestObj.spyOn(PatientDataViewControlManager.prototype, 'getConsentAsync')
                .mockResolvedValue({
                    viewControlResourceToExcludeMap: {}, viewControlConsentQueries: [], viewControlConsentQueryOptions: []
                });
            try {
                const miss = await summary();
                expect(miss.headers).toHaveProperty('x-cache', 'Miss');
                expect(returns(miss, BLOCKED, BLOCKED_UUID)).toBe(true);
            } finally {
                spy.mockRestore();
            }

            const hit = await summary();
            expect(hit.headers).toHaveProperty('x-cache', 'Hit');
            expect(returns(hit, BLOCKED, BLOCKED_UUID)).toBe(false);
            expect(returns(hit, UNBLOCKED, UNBLOCKED_UUID)).toBe(true);
        });
    });

    describe('mixed uuid / sourceId exclusion lists', () => {
        // Consent blocks CarePlan/care-plan-1 (by uuid) and the caller additionally excludes
        // care-plan-2 by its non-uuid source id: the merged _id:not list mixes both id forms.
        const v2Query = (notEqualsValues) => `query {
            carePlans(id: { notEquals: { values: ${JSON.stringify(notEqualsValues)} } }) { entry { resource { id } } }
        }`;
        const postV2 = (query) =>
            request.post('/4_0_0/$graphqlv2').send({ operationName: null, variables: {}, query }).set(userGraphqlHeaders());

        test('REST search: consent uuid + caller source-id _id:not are both excluded', async () => {
            await seed();
            const resp = await request.get(`/4_0_0/CarePlan?_id:not=${UNBLOCKED}`).set(userHeaders());
            expect(idsOf(resp.body)).toEqual([]);
        });

        test('GraphQL v1: consent uuid + caller source-id exclusion are both excluded', async () => {
            await seed();
            const resp = await gqlV1(`query {
                carePlan(_id: { notEquals: { value: "${UNBLOCKED}" } }) { entry { resource { id } } }
            }`);
            expect(gqlV1Ids(resp)).toEqual([]);
        });

        // Evaluation of the comment in src/mcp/mcpToolHandler.js ("v2 still uses '$and' -- the same
        // bug"): graphqlv2/dataSource.js really does build the merged list with operator '$and'
        // (verified by logging parsedArgs), but ReferenceQueryRewriter, which runs next, rebuilds every
        // _id value as a comma-joined string and QueryParameterValue's constructor forces '$or' for a
        // multi-value string. So through the real pipeline the exclusion works; the '$and' is latent
        // (it would bite only if the rewriter were skipped). This test pins the observable behavior.
        test('GraphQL v2: consent uuid + caller source-id exclusion are both excluded', async () => {
            await seed();
            const resp = await postV2(v2Query([UNBLOCKED]));
            expect(resp.body.errors).toBeUndefined();
            expect(gqlV1Ids(resp)).toEqual([]);
        });
    });


    // apply the caller's current Consent, and each user needs an entry of their own.
    describe('$everything Redis cache', () => {
        const REDIS_FLAGS = [
            'ENABLE_REDIS',
            'ENABLE_REDIS_CACHE_WRITE_FOR_EVERYTHING_OPERATION',
            'ENABLE_REDIS_CACHE_READ_FOR_EVERYTHING_OPERATION'
        ];
        // uuid of Person/person-with-common-patient, a second user linked to the same Patient as person1
        const OTHER_PERSON_ID = '65810a24-e90c-55b6-8b32-44bb9aa18c44';
        const otherUserHeaders = () => getHeadersWithCustomPayload({ ...USER_PAYLOAD, clientFhirPersonId: OTHER_PERSON_ID });
        const EVERYTHING = '/4_0_0/Patient/patient1/$everything';
        let savedRedisFlags;

        const showsBlocked = (body) => {
            const ids = allIdValues(body);
            return ids.includes(BLOCKED) || ids.includes(BLOCKED_UUID);
        };
        const showsUnblocked = (body) => {
            const ids = allIdValues(body);
            return ids.includes(UNBLOCKED) || ids.includes(UNBLOCKED_UUID);
        };
        const cacheKeysFor = (personId) =>
            Array.from(getTestContainer().redisClient.streams.keys()).filter((k) => k.endsWith(`:Person:${personId}`));

        beforeEach(async () => {
            savedRedisFlags = Object.fromEntries(REDIS_FLAGS.map((f) => [f, process.env[f]]));
            REDIS_FLAGS.forEach((f) => {
                process.env[f] = '1';
            });
            request = await createTestRequest();
            // the mock Redis outlives a test; start without entries from an earlier one
            getTestContainer().redisClient.streams.clear();
            for (const p of [...SEED, 'Person/personWithCommonPatient.json']) {
                await merge(p.split('/')[0], fx(p));
            }
        });

        afterEach(() => {
            for (const [flag, value] of Object.entries(savedRedisFlags)) {
                if (value === undefined) {
                    delete process.env[flag];
                } else {
                    process.env[flag] = value;
                }
            }
        });

        test('a replayed entry cached before the Consent existed no longer shows the blocked resource', async () => {
            const warm = await request.get(EVERYTHING).set(userHeaders());
            expect(warm.status).toBe(200);
            expect(warm.headers).toHaveProperty('x-cache', 'Miss');
            expect(showsBlocked(warm.body)).toBe(true);
            const [cacheKey] = cacheKeysFor(PERSON_ID);
            expect(cacheKeysFor(PERSON_ID)).toHaveLength(1);
            const staleEntries = deepcopy(getTestContainer().redisClient.streams.get(cacheKey));

            await merge('Consent', fx('Consent/consent1.json'));
            // The Consent write bumps the cache generation, which changes the key. Replay the old
            // entry as if that bump had not reached it (it failed, or the entry outlived it): find the key
            // the next request reads and put the old entry there.
            getTestContainer().redisClient.streams.clear();
            const rebuilt = await request.get(EVERYTHING).set(userHeaders());
            expect(rebuilt.headers).toHaveProperty('x-cache', 'Miss');
            const [currentKey] = cacheKeysFor(PERSON_ID);
            expect(cacheKeysFor(PERSON_ID)).toHaveLength(1);
            getTestContainer().redisClient.streams.set(currentKey, staleEntries);

            const replay = await request.get(EVERYTHING).set(userHeaders());
            expect(replay.status).toBe(200);
            expect(replay.headers).toHaveProperty('x-cache', 'Hit');
            expect(showsBlocked(replay.body)).toBe(false);
            expect(showsUnblocked(replay.body)).toBe(true);
        });

        test('two users linked to the same Patient get their own cache entry and their own Consent', async () => {
            await merge('Consent', fx('Consent/consent1.json'));

            // the user whose Consent blocks the CarePlan goes first, so a shared entry would hold the
            // filtered result and be replayed to the other user
            const blocked = await request.get(EVERYTHING).set(userHeaders());
            expect(blocked.headers).toHaveProperty('x-cache', 'Miss');
            expect(showsBlocked(blocked.body)).toBe(false);
            expect(showsUnblocked(blocked.body)).toBe(true);

            const other = await request.get(EVERYTHING).set(otherUserHeaders());
            expect(other.headers).toHaveProperty('x-cache', 'Miss');
            expect(showsBlocked(other.body)).toBe(true);

            expect(cacheKeysFor(PERSON_ID)).toHaveLength(1);
            expect(cacheKeysFor(OTHER_PERSON_ID)).toHaveLength(1);

            const blockedAgain = await request.get(EVERYTHING).set(userHeaders());
            expect(blockedAgain.headers).toHaveProperty('x-cache', 'Hit');
            expect(showsBlocked(blockedAgain.body)).toBe(false);
            const otherAgain = await request.get(EVERYTHING).set(otherUserHeaders());
            expect(otherAgain.headers).toHaveProperty('x-cache', 'Hit');
            expect(showsBlocked(otherAgain.body)).toBe(true);
        });
    });
});
