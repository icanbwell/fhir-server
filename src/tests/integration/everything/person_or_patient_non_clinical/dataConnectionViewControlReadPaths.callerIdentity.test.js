/**
 * Read-path specs for mutations, non-enrolled clients, Consent status and callers without an owner tag, a Person record or a direct token. All data is synthetic.
 */
const { describe, beforeEach, afterEach, test, expect, jest: jestObj } = require('@jest/globals');
const { PatientDataViewControlManager } = require('../../../../utils/patientDataViewController');
const deepcopy = require('deepcopy');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    createTestRequest,
    getHeadersWithCustomPayload,
    getCustomGraphQLHeaders
} = require('../../common');
const { callMcpTool, parseMcpRpcResponse } = require('../../mcp/mcpTestHelpers');
const { PERSON_ID, USER_PAYLOAD, userHeaders, userGraphqlHeaders } = require('./viewControlUserFixtures');
const {
    fx,
    DelegatedAccessConfigManager,
    SEED,
    BLOCKED_UUID,
    BLOCKED,
    UNBLOCKED,
    UNBLOCKED_UUID,
    consentBlocking,
    idsOf,
    allIdValues,
    gqlV1Ids,
    stripPersonOwnerTag,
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


    // GraphQL v1 mutations look up the resource they change; that lookup must not find what the
    // user's Consent hides, or the mutation would change it and return it.
    describe('GraphQL v1 mutation on a resource the Consent hides', () => {
        const UPDATE_GP = `mutation {
            updateGeneralPractitioner(patientId: "patient1", practitionerId: "1679033641", remove: false) {
                id
                generalPractitioner { ... on Practitioner { id } }
            }
        }`;

        test('updateGeneralPractitioner does not find, change or return the hidden Patient', async () => {
            await seed(consentBlocking(['Patient/patient1']));
            await merge('Practitioner', fx('Practitioner/practitioner.json'));

            const resp = await gqlV1(UPDATE_GP);

            expect(resp.body.errors?.[0]?.message).toBe('Patient not found patient1');
            expect(resp.body.data?.updateGeneralPractitioner ?? null).toBeNull();
            const patient = await request.get('/4_0_0/Patient/patient1').set(getHeaders());
            expect(patient.status).toBe(200);
            expect(patient.body.generalPractitioner).toBeUndefined();
        });

        test('updateGeneralPractitioner still changes a Patient the Consent does not hide', async () => {
            await seed(consentBlocking([`CarePlan/${BLOCKED_UUID}`]));
            await merge('Practitioner', fx('Practitioner/practitioner.json'));

            const resp = await gqlV1(UPDATE_GP);

            expect(resp.body.errors).toBeUndefined();
            expect(resp.body.data.updateGeneralPractitioner.generalPractitioner).toEqual([{ id: '1679033641' }]);
        });
    });

    describe('non-enrolled client', () => {
        test('user token of a client that is not enrolled still sees the blocked resource', async () => {
            process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL = 'some-other-client';
            await seed();
            const search = await request.get('/4_0_0/CarePlan').set(userHeaders());
            expect(idsOf(search.body)).toContain(BLOCKED);
            const read = await request.get(`/4_0_0/CarePlan/${BLOCKED_UUID}`).set(userHeaders());
            expect(read.status).toBe(200);
            const gql = await gqlV1('query { carePlan { entry { resource { id } } } }');
            expect(gqlV1Ids(gql)).toContain(BLOCKED);
        });

        test('feature switched off entirely (no enrolled clients) changes nothing', async () => {
            delete process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL;
            await seed();
            const search = await request.get('/4_0_0/CarePlan').set(userHeaders());
            expect(idsOf(search.body)).toContain(BLOCKED);
        });
    });

    describe('Consent status', () => {
        // only an active view-control Consent hides data, as with the other Consent lookups; the
        // lookup filters on status so it can use the {status, patient._uuid} index
        test.each(['inactive', 'draft', 'rejected', 'entered-in-error'])(
            'a view-control Consent with status %s hides nothing', async (status) => {
                const consent = deepcopy(fx('Consent/consent1.json'));
                consent.status = status;
                await seed(consent);
                const search = await request.get('/4_0_0/CarePlan').set(userHeaders());
                expect(idsOf(search.body).sort()).toEqual([BLOCKED, UNBLOCKED]);
                const everything = await request.get(`/4_0_0/Patient/person.${PERSON_ID}/$everything`).set(userHeaders());
                expect(allIdValues(everything.body)).toContain(BLOCKED_UUID);
            }
        );
    });

    describe('caller Person has no owner tag', () => {
        const userToken = () => userHeaders().Authorization.replace(/^Bearer /, '');

        // A Person without an owner tag (bad data) can't be shown to be outside the enrolled clients,
        // so it is treated as enrolled: the user's Consent is applied and the read still succeeds.
        // by default the blocked CarePlan must not appear anywhere in the raw text. Two paths differ: a
        // 404 names the id that was asked for, and $everything returns the user's own Consent, which
        // names the blocked resource, so those two check the returned resources' ids instead.
        const noBlockedText = (resp) => {
            expect(String(resp.text)).not.toContain(BLOCKED);
            expect(String(resp.text)).not.toContain(BLOCKED_UUID);
        };
        test.each([
            ['REST search', (r) => r.get('/4_0_0/CarePlan').set(userHeaders()), noBlockedText],
            ['REST streaming search', (r) => r.get('/4_0_0/CarePlan?_streamResponse=1').set(userHeaders()), noBlockedText],
            ['REST read-by-id of a blocked resource',
                (r) => r.get(`/4_0_0/CarePlan/${BLOCKED_UUID}`).set(userHeaders()),
                (resp) => expect(resp.status).toBe(404)],
            ['GraphQL v1', () => gqlV1('query { carePlan { entry { resource { id } } } }'), noBlockedText],
            ['GraphQL v2', (r) => r.post('/4_0_0/$graphqlv2')
                .send({ operationName: null, variables: {}, query: 'query { carePlans { entry { resource { id } } } }' })
                .set(userGraphqlHeaders()), noBlockedText],
            ['$everything', (r) => r.get(`/4_0_0/Patient/person.${PERSON_ID}/$everything`).set(userHeaders()),
                (resp) => {
                    expect(allIdValues(resp.body)).not.toContain(BLOCKED_UUID);
                    expect(allIdValues(resp.body)).toContain(UNBLOCKED_UUID);
                }],
            ['/mcp', async (r) => (await callMcpTool(r, userToken(), 'search_care_plan', {})).resp, noBlockedText]
        ])('a user token of an enrolled deployment is filtered, not failed: %s', async (_name, send, assertFiltered) => {
            await seed();
            await stripPersonOwnerTag();
            const resp = await send(request);
            // raw text, not resp.body: /mcp answers with text/event-stream, which supertest leaves
            // out of resp.body, so a body-only check would pass without looking at anything
            expect(String(resp.text).length).toBeGreaterThan(0);
            expect(resp.status).toBeLessThan(500);
            assertFiltered(resp);
        });

        test('REST search still returns the unblocked CarePlan', async () => {
            await seed();
            await stripPersonOwnerTag();
            const resp = await request.get('/4_0_0/CarePlan').set(userHeaders());
            expect(resp.status).toBe(200);
            expect(idsOf(resp.body)).toContain(UNBLOCKED);
            expect(idsOf(resp.body)).not.toContain(BLOCKED);
        });

        test('a service token is unaffected', async () => {
            await seed();
            await stripPersonOwnerTag();
            const resp = await request.get('/4_0_0/CarePlan').set(getHeaders());
            expect(resp.status).toBe(200);
            expect(idsOf(resp.body).sort()).toEqual([BLOCKED, UNBLOCKED]);
        });

        test('a user token is unaffected when no client is enrolled', async () => {
            delete process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL;
            await seed();
            await stripPersonOwnerTag();
            const resp = await request.get('/4_0_0/CarePlan').set(userHeaders());
            expect(resp.status).toBe(200);
            expect(idsOf(resp.body)).toContain(BLOCKED);
        });
    });

    // A user whose Person does not exist yet (e.g. a newly provisioned token) has no owner to decide
    // enrollment by and nothing for a Consent to hide, so reads behave as with view control off.
    describe('caller has no Person record', () => {
        const MISSING_PERSON_PAYLOAD = {
            ...USER_PAYLOAD,
            clientFhirPersonId: '0d6b1c1e-0000-5000-8000-000000000000',
            clientFhirPatientId: '0d6b1c1e-0000-5000-8000-000000000001'
        };
        const headers = () => getHeadersWithCustomPayload(MISSING_PERSON_PAYLOAD);
        const graphqlHeaders = () => getCustomGraphQLHeaders(MISSING_PERSON_PAYLOAD);
        const httpOk = (resp) => expect(resp.status).toBe(200);
        const graphqlOk = (resp) => {
            expect(resp.status).toBe(200);
            expect(resp.body.errors).toBeUndefined();
        };
        // a successful tool call leaves isError unset
        const mcpOk = (resp) => {
            const { result } = parseMcpRpcResponse(resp);
            expect(result).toBeDefined();
            expect(result.isError).not.toBe(true);
        };

        test.each([
            ['REST search', (r) => r.get('/4_0_0/CarePlan').set(headers()), httpOk],
            ['REST streaming search', (r) => r.get('/4_0_0/CarePlan?_streamResponse=1').set(headers()), httpOk],
            ['GraphQL v1', () => gqlV1('query { carePlan { entry { resource { id } } } }', graphqlHeaders()), graphqlOk],
            ['GraphQL v2', (r) => r.post('/4_0_0/$graphqlv2')
                .send({ operationName: null, variables: {}, query: 'query { carePlans { entry { resource { id } } } }' })
                .set(graphqlHeaders()), graphqlOk],
            ['/mcp', async (r) => (await callMcpTool(
                r, headers().Authorization.replace(/^Bearer /, ''), 'search_care_plan', {}
            )).resp, mcpOk]
        ])('a user token of an enrolled deployment gets an empty result, not an error: %s', async (_name, send, assertOk) => {
            await seed();
            const resp = await send(request);
            assertOk(resp);
            // the user is linked to no Patient, so no CarePlan is theirs to see
            const body = String(resp.text);
            expect(body).not.toContain(BLOCKED);
            expect(body).not.toContain(UNBLOCKED);
            expect(body).not.toContain(UNBLOCKED_UUID);
        });
    });

    describe('caller has no Person record but an active Consent names that Person', () => {
        const MISSING_PERSON_ID = '0d6b1c1e-0000-5000-8000-000000000000';
        const headers = () => getHeadersWithCustomPayload({
            ...USER_PAYLOAD,
            clientFhirPersonId: MISSING_PERSON_ID,
            clientFhirPatientId: '0d6b1c1e-0000-5000-8000-000000000001'
        });

        // Pins today's behavior: the lookup does not search the Consent for a Person it cannot find, and
        // with default config the user's patient scope holds only the proxy id, so nothing is returned.
        test('REST search returns nothing and runs no Consent search', async () => {
            const consent = consentBlocking([`CarePlan/${BLOCKED_UUID}`]);
            consent.patient = { reference: `Patient/person.${MISSING_PERSON_ID}` };
            consent.id = '0d6b1c1e-0000-5000-8000-000000000002';
            await seed();
            await merge('Consent', consent);
            const spy = jestObj.spyOn(PatientDataViewControlManager.prototype, 'getConsentAsync');
            try {
                const resp = await request.get('/4_0_0/CarePlan').set(headers());
                expect(resp.status).toBe(200);
                expect(idsOf(resp.body)).toEqual([]);
                expect(spy).not.toHaveBeenCalled();
            } finally {
                spy.mockRestore();
            }
        });
    });

    describe('delegated actor reading for an enrolled owner', () => {
        // test databases have no custom indexes, so the delegated-access Consent query's index hint fails
        let hintSpy;
        beforeEach(() => {
            hintSpy = jestObj.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
        });
        afterEach(() => {
            hintSpy.mockRestore();
        });
        const delegatedHeaders = () => getHeadersWithCustomPayload({
            ...USER_PAYLOAD,
            scope: 'patient/*.read access/*.read',
            act: { reference: 'RelatedPerson/rp-actor-a', sub: 'actor-a-sub' },
            // names the delegated-actor Consent fixture by its uuid
            entitlements: [`Consent/${generateUUIDv5('consent-delegated-actor|bwell')}`]
        });

        // The Consent lookup runs as a system read: it must not apply the delegated-access filter, which
        // would narrow what the lookup can find.
        test.each([
            ['default (array) response', '/4_0_0/CarePlan'],
            ['bundle response', '/4_0_0/CarePlan?_bundle=1'],
            ['streaming response', '/4_0_0/CarePlan?_streamResponse=1']
        ])('REST search hides the blocked resource and keeps the unblocked one: %s', async (_name, url) => {
            request = await createTestRequest((c) => {
                c.register('configManager', () => new DelegatedAccessConfigManager());
                return c;
            });
            for (const p of SEED) {
                await merge(p.split('/')[0], fx(p));
            }
            await merge('Consent', fx('Consent/consent1.json'));
            await merge('Consent', fx('Consent/consentDelegatedActor.json'));

            const resp = await request.get(url).set(delegatedHeaders());

            expect(resp.status).toBe(200);
            expect(idsOf(resp.body)).toEqual([UNBLOCKED]);
        });
    });

    describe('delegated Organization actor reading for an enrolled owner', () => {
        const CONNECTION_TYPE_SYSTEM = 'https://www.icanbwell.com/connectionType';
        const CONNECTION_TYPE = 'treatment';
        const ORG_ID = '1f0e9d8c-7b6a-4954-8321-0fedcba98765';
        const ENTITLEMENT_CONSENT_ID = '6c2f4a1e-3b5d-5e7f-9a1b-2c3d4e5f6a7b';
        let savedAllowedOperations;

        // Org-level grant named in the token's entitlements: it has no `patient`, and its connectionType
        // label is what narrows an Organization actor to resources tagged with that connection type.
        const entitlementConsent = () => ({
            resourceType: 'Consent',
            id: ENTITLEMENT_CONSENT_ID,
            meta: {
                source: 'test',
                security: [
                    { system: 'https://www.icanbwell.com/owner', code: 'bwell' },
                    { system: 'https://www.icanbwell.com/access', code: 'bwell' }
                ]
            },
            status: 'active',
            scope: {
                coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'treatment' }]
            },
            category: [
                { coding: [{ system: 'http://www.icanbwell.com/consent-category', code: 'dataSharing' }] }
            ],
            performer: [{ reference: `Organization/${ORG_ID}` }],
            provision: {
                type: 'permit',
                period: { start: '2025-01-01T00:00:00.000Z' },
                actor: [
                    {
                        role: {
                            coding: [
                                {
                                    system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType',
                                    code: 'IRCP'
                                }
                            ]
                        },
                        reference: { reference: `Organization/${ORG_ID}` }
                    }
                ],
                purpose: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: 'TREAT' }],
                securityLabel: [{ system: CONNECTION_TYPE_SYSTEM, code: CONNECTION_TYPE }]
            }
        });
        const orgActorHeaders = () =>
            getHeadersWithCustomPayload({
                ...USER_PAYLOAD,
                scope: 'patient/*.read access/*.read',
                act: { reference: `Organization/${ORG_ID}`, sub: 'org-actor-sub' },
                entitlements: [`Consent/${ENTITLEMENT_CONSENT_ID}`]
            });
        // the care plans carry the connection type, so only the view-control Consent can hide one
        const withConnectionType = (carePlan) => {
            const tagged = deepcopy(carePlan);
            tagged.meta.security.push({ system: CONNECTION_TYPE_SYSTEM, code: CONNECTION_TYPE });
            return tagged;
        };

        beforeEach(() => {
            savedAllowedOperations = process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS;
            process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS = 'CarePlan:search';
        });
        afterEach(() => {
            if (savedAllowedOperations === undefined) {
                delete process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS;
            } else {
                process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS = savedAllowedOperations;
            }
        });

        // The view-control Consent has no connectionType tag. If the lookup ran under the Organization
        // actor's connection-type narrowing it would not find that Consent, and the blocked resource
        // would be returned. The non-enrolled row shows the care plans do pass the narrowing, so the
        // enrolled row hides the blocked one only because the Consent was found.
        test.each([
            ['enrolled client hides the blocked resource', 'healthsystem1', [UNBLOCKED]],
            ['non-enrolled client sees both resources', 'some-other-client', [BLOCKED, UNBLOCKED].sort()]
        ])('REST search: %s', async (_name, enrolledClients, expectedIds) => {
            process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL = enrolledClients;
            request = await createTestRequest((c) => {
                c.register('configManager', () => new DelegatedAccessConfigManager());
                return c;
            });
            for (const p of SEED) {
                const resource = p.startsWith('CarePlan/') ? withConnectionType(fx(p)) : fx(p);
                await merge(p.split('/')[0], resource);
            }
            await merge('Consent', fx('Consent/consent1.json'));
            await merge('Consent', entitlementConsent());

            const resp = await request.get('/4_0_0/CarePlan?_bundle=1').set(orgActorHeaders());

            expect(resp.status).toBe(200);
            expect(idsOf(resp.body).sort()).toEqual(expectedIds);
        });

        // The Consent hides DocumentReference doc-ref-1 (attachment Binary/binary1) and Binary binary2. The
        // DocumentReference has no connectionType tag, so if the read that finds it ran under the
        // Organization actor's connection-type narrowing it would not be found, and binary1 would be
        // returned. The Binaries carry the connection type, so the non-enrolled row shows they pass the
        // narrowing, and the enrolled row hides them only because the hidden DocumentReference was found.
        test.each([
            ['enrolled client hides the Binary of the hidden DocumentReference', 'healthsystem1', []],
            ['non-enrolled client sees both Binaries', 'some-other-client', ['binary1', 'binary2']]
        ])('REST Binary search: %s', async (_name, enrolledClients, expectedIds) => {
            process.env.CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL = enrolledClients;
            process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS = 'Binary:search';
            request = await createTestRequest((c) => {
                c.register('configManager', () => new DelegatedAccessConfigManager());
                return c;
            });
            for (const p of [
                'Person/topLevelPerson.json',
                'Person/person1.json',
                'Patient/patient1.json',
                'DocumentReference/documentReference1.json'
            ]) {
                await merge(p.split('/')[0], fx(p));
            }
            for (const p of ['Binary/binary1.json', 'Binary/binary2.json']) {
                await merge('Binary', withConnectionType(fx(p)));
            }
            await merge('Consent', fx('Consent/consent1.json'));
            await merge('Consent', entitlementConsent());

            const resp = await request.get('/4_0_0/Binary?_bundle=1').set(orgActorHeaders());

            expect(resp.status).toBe(200);
            expect(idsOf(resp.body).sort()).toEqual(expectedIds);
        });
    });
});
