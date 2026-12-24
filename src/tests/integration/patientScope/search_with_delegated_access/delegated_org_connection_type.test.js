const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    createTestRequest,
    getHeadersWithCustomPayload,
    getCustomGraphQLHeaders,
    getTestContainer
} = require('../../common');
const { ConfigManager } = require('../../../../utils/configManager');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');

class MockConfigManager extends ConfigManager {
    get enableReturnBundle() {
        return true;
    }

    get enableDelegatedAccessDetection() {
        return true;
    }
}

const CLIENT_ORG_ID = '1f0e9d8c-7b6a-4954-8321-0fedcba98765';
const CONSENT_ID = '6c2f4a1e-3b5d-5e7f-9a1b-2c3d4e5f6a7b';
const CLIENT_PERSON_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const TREATMENT_PATIENT_ID = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const PROA_PATIENT_ID = '2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f';
const OTHER_PATIENT_ID = '3d4e5f6a-7b8c-4d9e-8f1a-2b3c4d5e6f70';
const OBS_TREATMENT_ID = '4e5f6a7b-8c9d-4e0f-9a1b-3c4d5e6f7081';
const OBS_PROA_ID = '5f6a7b8c-9d0e-4f1a-8b2c-4d5e6f708192';
const OBS_UNTAGGED_ID = '6a7b8c9d-0e1f-4a2b-9c3d-5e6f708192a3';
const OBS_OTHER_PERSON_ID = '7b8c9d0e-1f2a-4b3c-8d4e-6f708192a3b4';
const RELATED_PERSON_ID = '8c9d0e1f-2a3b-4c4d-9e5f-708192a3b4c5';
const RELATED_PERSON_CONSENT_ID = '9d0e1f2a-3b4c-4d5e-8f60-8192a3b4c5d6';

const connectionTypeSystem = 'https://www.icanbwell.com/connectionType';

const tags = (owner, connectionType) => [
    { system: 'https://www.icanbwell.com/owner', code: owner },
    { system: 'https://www.icanbwell.com/access', code: owner },
    ...(connectionType ? [{ system: connectionTypeSystem, code: connectionType }] : [])
];

const patient = (id, owner, connectionType) => ({
    resourceType: 'Patient',
    id,
    meta: { source: 'test', security: tags(owner, connectionType) },
    gender: 'female',
    birthDate: '1980-01-01'
});

const observation = (id, patientId, owner, connectionType) => ({
    resourceType: 'Observation',
    id,
    meta: { source: 'test', security: tags(owner, connectionType) },
    status: 'final',
    code: { text: 'synthetic' },
    subject: { reference: `Patient/${patientId}` }
});

const clientPerson = {
    resourceType: 'Person',
    id: CLIENT_PERSON_ID,
    meta: { source: 'test', security: tags('client') },
    link: [
        { target: { reference: `Patient/${TREATMENT_PATIENT_ID}`, type: 'Patient' }, assurance: 'level4' },
        { target: { reference: `Patient/${PROA_PATIENT_ID}`, type: 'Patient' }, assurance: 'level4' }
    ]
};

const clientConsent = (securityLabel) => ({
    resourceType: 'Consent',
    id: CONSENT_ID,
    meta: { source: 'test', security: tags('bwell') },
    identifier: [{ id: 'clientSlug', system: 'https://www.icanbwell.com/clientSlug', value: 'test-client' }],
    status: 'active',
    scope: {
        coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'treatment' }]
    },
    category: [{ coding: [{ system: 'http://www.icanbwell.com/consent-category', code: 'dataSharing' }] }],
    performer: [{ reference: `Organization/${CLIENT_ORG_ID}` }],
    provision: {
        type: 'permit',
        period: { start: '2025-01-01T00:00:00.000Z' },
        actor: [{
            role: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', code: 'IRCP' }] },
            reference: { reference: `Organization/${CLIENT_ORG_ID}` }
        }],
        purpose: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: 'TREAT' }],
        ...(securityLabel ? { securityLabel } : {})
    }
});

const delegatedOrgPayload = {
    scope: 'patient/*.read access/*.read',
    username: 'test',
    client_id: 'client',
    clientFhirPersonId: CLIENT_PERSON_ID,
    clientFhirPatientId: TREATMENT_PATIENT_ID,
    bwellFhirPersonId: 'master-person',
    bwellFhirPatientId: 'master-patient',
    token_use: 'access',
    act: { reference: `Organization/${CLIENT_ORG_ID}`, sub: 'client-org-sub' },
    entitlements: [`Consent/${CONSENT_ID}`]
};

describe('Delegated Organization actor connection-type filtering', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    const seedData = async (request, consent) => {
        const fixtures = [
            ['Person', clientPerson],
            ['Patient', patient(TREATMENT_PATIENT_ID, 'client', 'treatment')],
            ['Patient', patient(PROA_PATIENT_ID, 'client', 'proa')],
            ['Patient', patient(OTHER_PATIENT_ID, 'other', 'treatment')],
            ['Observation', observation(OBS_TREATMENT_ID, TREATMENT_PATIENT_ID, 'client', 'treatment')],
            ['Observation', observation(OBS_PROA_ID, PROA_PATIENT_ID, 'client', 'proa')],
            ['Observation', observation(OBS_UNTAGGED_ID, TREATMENT_PATIENT_ID, 'client')],
            ['Observation', observation(OBS_OTHER_PERSON_ID, OTHER_PATIENT_ID, 'other', 'treatment')],
            ['Consent', consent]
        ];
        for (const [resourceType, body] of fixtures) {
            const resp = await request.post(`/4_0_0/${resourceType}/1/$merge?validate=true`).send(body).set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });
        }
    };

    test.each([
        [
            'a treatment connectionType label returns the client Person and only treatment-tagged data',
            [{ system: connectionTypeSystem, code: 'treatment' }],
            [`Person/${CLIENT_PERSON_ID}`, `Patient/${TREATMENT_PATIENT_ID}`, `Observation/${OBS_TREATMENT_ID}`]
        ],
        [
            'both connection types return both Patients and their tagged data, not untagged data',
            [{ system: connectionTypeSystem, code: 'treatment' }, { system: connectionTypeSystem, code: 'proa' }],
            [
                `Person/${CLIENT_PERSON_ID}`,
                `Patient/${TREATMENT_PATIENT_ID}`,
                `Patient/${PROA_PATIENT_ID}`,
                `Observation/${OBS_TREATMENT_ID}`,
                `Observation/${OBS_PROA_ID}`
            ]
        ],
        [
            'no connectionType label fails closed with an empty bundle',
            undefined,
            []
        ],
        [
            'only a non-connectionType label fails closed with an empty bundle',
            [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode', code: 'PSY' }],
            []
        ],
        [
            'a malformed connectionType label fails closed with an empty bundle',
            [{ system: connectionTypeSystem }],
            []
        ]
    ])('Person $everything: %s', async (_label, securityLabel, expectedResources) => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        await seedData(request, clientConsent(securityLabel));

        const resp = await request
            .get(`/4_0_0/Person/${CLIENT_PERSON_ID}/$everything`)
            .set(getHeadersWithCustomPayload(delegatedOrgPayload));

        expect(resp.status).toBe(200);
        const returned = (resp.body.entry || [])
            .map((e) => `${e.resource.resourceType}/${e.resource.id}`)
            .filter((ref) => !ref.startsWith('Consent/'));
        expect(returned.sort()).toEqual([...expectedResources].sort());
        // another Person's treatment-tagged data never leaks through the connection-type branch
        expect(returned).not.toContain(`Observation/${OBS_OTHER_PERSON_ID}`);
        expect(returned).not.toContain(`Patient/${OTHER_PATIENT_ID}`);
    });

    test.each([
        ['Observation search', 'get', '/4_0_0/Observation/'],
        ['Observation read', 'get', `/4_0_0/Observation/${OBS_TREATMENT_ID}`],
        ['Person read', 'get', `/4_0_0/Person/${CLIENT_PERSON_ID}`],
        ['Patient $everything', 'get', `/4_0_0/Patient/${TREATMENT_PATIENT_ID}/$everything`],
        ['proxy-patient $everything', 'get', `/4_0_0/Patient/person.${CLIENT_PERSON_ID}/$everything`],
        ['Person $graph', 'post', `/4_0_0/Person/$graph?id=${CLIENT_PERSON_ID}`]
    ])('rejects %s with 403', async (_label, method, url) => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        await seedData(request, clientConsent([{ system: connectionTypeSystem, code: 'treatment' }]));

        const resp = await request[`${method}`](url).send({}).set(getHeadersWithCustomPayload(delegatedOrgPayload));

        expect(resp.status).toBe(403);
        expect(resp.body.resourceType).toBe('OperationOutcome');
    });

    test('an operation allowed by DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS still applies connection-type filtering', async () => {
        const originalValue = process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS;
        process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS = 'Person:everything,Observation:search';
        try {
            const request = await createTestRequest((c) => {
                c.register('configManager', () => new MockConfigManager());
                return c;
            });
            await seedData(request, clientConsent([{ system: connectionTypeSystem, code: 'treatment' }]));

            const searchResp = await request.get('/4_0_0/Observation/').set(getHeadersWithCustomPayload(delegatedOrgPayload));
            const readResp = await request
                .get(`/4_0_0/Observation/${OBS_TREATMENT_ID}`)
                .set(getHeadersWithCustomPayload(delegatedOrgPayload));

            expect(searchResp.status).toBe(200);
            expect(searchResp.body.entry.map((e) => e.resource.id)).toEqual([OBS_TREATMENT_ID]);
            expect(readResp.status).toBe(403);
        } finally {
            if (originalValue === undefined) {
                delete process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS;
            } else {
                process.env.DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS = originalValue;
            }
        }
    });

    test.each([
        ['GraphQL v1', '/$graphql'],
        ['GraphQL v2', '/4_0_0/$graphqlv2']
    ])('rejects %s with 403', async (_label, url) => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        await seedData(request, clientConsent([{ system: connectionTypeSystem, code: 'treatment' }]));

        const resp = await request
            .post(url)
            .send({ query: '{ patients { entry { resource { id } } } }' })
            .set(getHeadersWithCustomPayload(delegatedOrgPayload));

        expect(resp.status).toBe(403);
    });

    test('rejects MCP with 403', async () => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        await seedData(request, clientConsent([{ system: connectionTypeSystem, code: 'treatment' }]));

        const resp = await request
            .post('/mcp')
            .set({
                ...getHeadersWithCustomPayload(delegatedOrgPayload),
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream'
            })
            .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_patient', arguments: {} } });

        expect(resp.status).toBe(403);
        expect(resp.body.issue[0].details.text).toBe('delegatedOrganizationActor does not have access to this endpoint');
    });

    const missingOrgConsentId = '0e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b';
    const missingOrgConsentPayload = {
        ...delegatedOrgPayload,
        sub: 'grantor-sub-456',
        entitlements: [`Consent/${missingOrgConsentId}`]
    };
    const graphqlObservationQuery = (field) => ({
        operationName: null,
        variables: {},
        query: `query { ${field} { entry { resource { id status } } } }`
    });
    test.each([
        [
            'REST search',
            (request) => request.get('/4_0_0/Observation/').set(getHeadersWithCustomPayload(missingOrgConsentPayload))
        ],
        [
            'GraphQL v1',
            (request) => request
                .post('/$graphql')
                .send(graphqlObservationQuery('observation'))
                .set(getCustomGraphQLHeaders(missingOrgConsentPayload))
        ],
        [
            'GraphQL v2',
            (request) => request
                .post('/4_0_0/$graphqlv2')
                .send(graphqlObservationQuery('observations'))
                .set(getCustomGraphQLHeaders(missingOrgConsentPayload))
        ]
    ])('an Organization token naming a Consent that does not exist is refused with 401 and audited with both agents on %s', async (_label, send) => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        await seedData(request, clientConsent([{ system: connectionTypeSystem, code: 'treatment' }]));
        const errorAuditSpy = jest.spyOn(getTestContainer().auditLogger, 'logErrorAuditEntryAsync');

        const resp = await send(request);
        for (let i = 0; i < 50 && errorAuditSpy.mock.calls.length === 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }

        expect(resp).toHaveStatusCode(401);
        expect(errorAuditSpy).toHaveBeenCalledTimes(1);
        expect(errorAuditSpy).toHaveBeenCalledWith(expect.objectContaining({
            errorCode: 401,
            errorMessage: 'Invalid Token: delegated_actor_consent_not_found'
        }));
        const [{ requestInfo }] = errorAuditSpy.mock.calls[0];
        expect(getTestContainer().auditLogger.buildAgents(requestInfo)).toEqual([
            {
                who: { reference: `Patient/person.${CLIENT_PERSON_ID}` },
                altId: 'grantor-sub-456',
                requestor: false,
                network: { type: '2' }
            },
            {
                who: { reference: `Organization/${CLIENT_ORG_ID}` },
                policy: [`Consent/${missingOrgConsentId}`],
                altId: 'client-org-sub',
                requestor: true,
                network: { address: expect.any(String), type: '2' }
            }
        ]);
        const body = JSON.stringify(resp.body);
        expect(body).not.toContain(missingOrgConsentId);
        expect(body).not.toContain(`Organization/${CLIENT_ORG_ID}`);
        errorAuditSpy.mockRestore();
    });

    test('an Organization token naming a found Consent and then a missing one is audited with the missing Consent as the policy', async () => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        await seedData(request, clientConsent([{ system: connectionTypeSystem, code: 'treatment' }]));
        const errorAuditSpy = jest.spyOn(getTestContainer().auditLogger, 'logErrorAuditEntryAsync');

        const resp = await request
            .get('/4_0_0/Observation/')
            .set(getHeadersWithCustomPayload({
                ...missingOrgConsentPayload,
                entitlements: [`Consent/${CONSENT_ID}`, `Consent/${missingOrgConsentId}`]
            }));
        for (let i = 0; i < 50 && errorAuditSpy.mock.calls.length === 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }

        expect(resp).toHaveStatusCode(401);
        expect(errorAuditSpy).toHaveBeenCalledTimes(1);
        const [{ requestInfo }] = errorAuditSpy.mock.calls[0];
        const [, actorAgent] = getTestContainer().auditLogger.buildAgents(requestInfo);
        expect(actorAgent.policy).toEqual([`Consent/${missingOrgConsentId}`]);
        errorAuditSpy.mockRestore();
    });
});

describe('Delegated Organization actor attestation is checked on each request', () => {
    const OTHER_ORG_ID = '2a1f0e9d-8c7b-4a65-9432-10fedcba9876';

    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
        jest.restoreAllMocks();
    });

    // PUT replaces the Consent; $merge would merge provision.actor instead of replacing it.
    const putConsent = async (request, consent) => {
        const resp = await request.put(`/4_0_0/Consent/${CONSENT_ID}`).send(consent).set(getHeaders());
        expect([200, 201]).toContain(resp.status);
    };

    const getEverything = (request) => request
        .get(`/4_0_0/Person/${CLIENT_PERSON_ID}/$everything`)
        .set(getHeadersWithCustomPayload(delegatedOrgPayload));

    test.each([
        ['revoked', (c) => { c.status = 'inactive'; }, 'consent_not_active'],
        ['expired', (c) => { c.provision.period.end = '2025-06-01T00:00:00.000Z'; }, 'period_ended'],
        ['not yet started', (c) => { c.provision.period.start = '2099-01-01T00:00:00.000Z'; }, 'period_not_started'],
        ['changed to deny', (c) => { c.provision.type = 'deny'; }, 'provision_not_permit'],
        [
            'moved to another Organization',
            (c) => { c.provision.actor[0].reference.reference = `Organization/${OTHER_ORG_ID}`; },
            'actor_mismatch'
        ]
    ])('a token served while the attestation was valid is refused with 403 once it is %s', async (_label, mutate, reason) => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        const consent = clientConsent([{ system: connectionTypeSystem, code: 'treatment' }]);
        const fixtures = [
            ['Person', clientPerson],
            ['Patient', patient(TREATMENT_PATIENT_ID, 'client', 'treatment')],
            ['Observation', observation(OBS_TREATMENT_ID, TREATMENT_PATIENT_ID, 'client', 'treatment')]
        ];
        for (const [resourceType, body] of fixtures) {
            const resp = await request.post(`/4_0_0/${resourceType}/1/$merge?validate=true`).send(body).set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });
        }
        await putConsent(request, consent);

        const servedResp = await getEverything(request);
        expect(servedResp.status).toBe(200);
        expect(servedResp.body.entry.map((e) => e.resource.id)).toContain(OBS_TREATMENT_ID);

        mutate(consent);
        await putConsent(request, consent);
        const errorAuditSpy = jest.spyOn(getTestContainer().auditLogger, 'logErrorAuditEntryAsync');

        const refusedResp = await getEverything(request);
        // The app-level audit runs when the response finishes, which can be after it is received.
        for (let i = 0; i < 50 && errorAuditSpy.mock.calls.length === 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }

        expect(refusedResp.status).toBe(403);
        expect(refusedResp.body.resourceType).toBe('OperationOutcome');
        expect(JSON.stringify(refusedResp.body)).not.toContain(reason);
        expect(errorAuditSpy).toHaveBeenCalledTimes(1);
        expect(errorAuditSpy).toHaveBeenCalledWith(expect.objectContaining({
            errorCode: 403,
            errorMessage: `Forbidden: ${reason}`
        }));
    });

    test('an attestation with no provision.period is served, as the identity gateway accepts it', async () => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        const consent = clientConsent([{ system: connectionTypeSystem, code: 'treatment' }]);
        delete consent.provision.period;
        for (const [resourceType, body] of [
            ['Person', clientPerson],
            ['Patient', patient(TREATMENT_PATIENT_ID, 'client', 'treatment')],
            ['Consent', consent]
        ]) {
            const resp = await request.post(`/4_0_0/${resourceType}/1/$merge?validate=true`).send(body).set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });
        }

        const resp = await getEverything(request);

        expect(resp.status).toBe(200);
    });
});

describe('Delegated RelatedPerson actor is not connection-type filtered', () => {
    // The per-person Consent lookup hints an index the in-memory test database doesn't have.
    let hintSpy;

    beforeEach(async () => {
        hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
        hintSpy.mockRestore();
    });

    // A per-person grant that is also named in the token's entitlements as Consent/<id>.
    const relatedPersonConsent = (securityLabel) => ({
        resourceType: 'Consent',
        id: RELATED_PERSON_CONSENT_ID,
        meta: { source: 'test', security: tags('bwell') },
        status: 'active',
        scope: {
            coding: [{ system: 'http://terminology.hl7.org/CodeSystem/consentscope', code: 'patient-privacy' }]
        },
        category: [{ coding: [{ system: 'http://www.icanbwell.com/consent-category', code: 'dataSharingAccess' }] }],
        patient: { reference: `Patient/person.${CLIENT_PERSON_ID}` },
        provision: {
            type: 'permit',
            period: { start: '2025-01-01T00:00:00.000Z' },
            actor: [{
                role: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ParticipationType', code: 'IRCP' }] },
                reference: { reference: `RelatedPerson/${RELATED_PERSON_ID}` }
            }],
            purpose: [{ system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: 'FAMRQT' }],
            ...(securityLabel ? { securityLabel } : {})
        }
    });

    const relatedPersonPayload = {
        ...delegatedOrgPayload,
        act: { reference: `RelatedPerson/${RELATED_PERSON_ID}`, sub: 'related-person-sub' },
        entitlements: [`Consent/${RELATED_PERSON_CONSENT_ID}`]
    };

    const seedRelatedPersonData = async (request, consent) => {
        const fixtures = [
            ['Person', clientPerson],
            ['Patient', patient(TREATMENT_PATIENT_ID, 'client', 'treatment')],
            ['Patient', patient(PROA_PATIENT_ID, 'client', 'proa')],
            ['Patient', patient(OTHER_PATIENT_ID, 'other', 'treatment')],
            ['Observation', observation(OBS_TREATMENT_ID, TREATMENT_PATIENT_ID, 'client', 'treatment')],
            ['Observation', observation(OBS_PROA_ID, PROA_PATIENT_ID, 'client', 'proa')],
            ['Observation', observation(OBS_UNTAGGED_ID, TREATMENT_PATIENT_ID, 'client')],
            ['Observation', observation(OBS_OTHER_PERSON_ID, OTHER_PATIENT_ID, 'other', 'treatment')],
            ['Consent', consent]
        ];
        for (const [resourceType, body] of fixtures) {
            const resp = await request.post(`/4_0_0/${resourceType}/1/$merge?validate=true`).send(body).set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });
        }
    };

    test.each([
        ['no connectionType label', undefined],
        ['a treatment connectionType label', [{ system: connectionTypeSystem, code: 'treatment' }]]
    ])('Person $everything returns all of the Person\'s data when the entitlement Consent has %s', async (_label, securityLabel) => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        await seedRelatedPersonData(request, relatedPersonConsent(securityLabel));

        const resp = await request
            .get(`/4_0_0/Person/${CLIENT_PERSON_ID}/$everything`)
            .set(getHeadersWithCustomPayload(relatedPersonPayload));

        expect(resp.status).toBe(200);
        const returned = (resp.body.entry || [])
            .map((e) => `${e.resource.resourceType}/${e.resource.id}`)
            .filter((ref) => !ref.startsWith('Consent/'));
        expect(returned.sort()).toEqual([
            `Observation/${OBS_PROA_ID}`,
            `Observation/${OBS_TREATMENT_ID}`,
            `Observation/${OBS_UNTAGGED_ID}`,
            `Patient/${PROA_PATIENT_ID}`,
            `Patient/${TREATMENT_PATIENT_ID}`,
            `Person/${CLIENT_PERSON_ID}`
        ].sort());
    });

    test('Observation search is allowed and not connection-type filtered', async () => {
        const request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
        await seedRelatedPersonData(request, relatedPersonConsent());

        const resp = await request.get('/4_0_0/Observation/').set(getHeadersWithCustomPayload(relatedPersonPayload));

        expect(resp.status).toBe(200);
        expect(resp.body.entry.map((e) => e.resource.id).sort())
            .toEqual([OBS_TREATMENT_ID, OBS_PROA_ID, OBS_UNTAGGED_ID].sort());
    });
});
