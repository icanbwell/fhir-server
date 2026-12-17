const { describe, beforeEach, afterEach, afterAll, test, expect, jest } = require('@jest/globals');

const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    createTestRequest,
    getHeadersWithCustomPayload,
    resetTimerAfterEach,
    fakeTimerBeforeEach
} = require('../../common');
const { ConfigManager } = require('../../../../utils/configManager');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const {
    OBSERVATION_ID,
    DELEGATED_ACCESS_FORBIDDEN_TEXT,
    delegatedPayload,
    seedDelegatedResourcePermissionsData
} = require('./delegatedResourcePermissionsCommon');

class MockConfigManager extends ConfigManager {
    get enableReturnBundle() {
        return true;
    }

    get enableDelegatedAccessDetection() {
        return true;
    }

    get enableSmartV2CrudsScopes() {
        return true;
    }

    get enableDelegatedConsentResourcePermissions() {
        return true;
    }

    get enableDelegatedReadConsentResourcePermissions() {
        return true;
    }
}

const CLIENT_ORG_ID = '1f0e9d8c-7b6a-4954-8321-0fedcba98765';
const ORG_CONSENT_ID = '6c2f4a1e-3b5d-5e7f-9a1b-2c3d4e5f6a7b';
const ORG_PERSON_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const ORG_PATIENT_ID = '1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const ORG_OBSERVATION_ID = '4e5f6a7b-8c9d-4e0f-9a1b-3c4d5e6f7081';

const orgTags = [
    { system: 'https://www.icanbwell.com/owner', code: 'client' },
    { system: 'https://www.icanbwell.com/access', code: 'client' },
    { system: 'https://www.icanbwell.com/connectionType', code: 'treatment' }
];

const organizationFixtures = [
    ['Person', {
        resourceType: 'Person',
        id: ORG_PERSON_ID,
        meta: { source: 'test', security: orgTags.slice(0, 2) },
        link: [{ target: { reference: `Patient/${ORG_PATIENT_ID}`, type: 'Patient' }, assurance: 'level4' }]
    }],
    ['Patient', {
        resourceType: 'Patient',
        id: ORG_PATIENT_ID,
        meta: { source: 'test', security: orgTags },
        gender: 'female',
        birthDate: '1980-01-01'
    }],
    ['Observation', {
        resourceType: 'Observation',
        id: ORG_OBSERVATION_ID,
        meta: { source: 'test', security: orgTags },
        status: 'final',
        code: { text: 'synthetic' },
        subject: { reference: `Patient/${ORG_PATIENT_ID}` }
    }],
    ['Consent', {
        resourceType: 'Consent',
        id: ORG_CONSENT_ID,
        meta: { source: 'test', security: orgTags.slice(0, 2).map((tag) => ({ ...tag, code: 'bwell' })) },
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
            securityLabel: [{ system: 'https://www.icanbwell.com/connectionType', code: 'treatment' }]
        }
    }]
];

const organizationPayload = {
    scope: 'patient/*.read access/*.read',
    username: 'test',
    client_id: 'client',
    clientFhirPersonId: ORG_PERSON_ID,
    clientFhirPatientId: ORG_PATIENT_ID,
    bwellFhirPersonId: 'master-person',
    bwellFhirPatientId: 'master-patient',
    token_use: 'access',
    act: { reference: `Organization/${CLIENT_ORG_ID}`, sub: 'client-org-sub' },
    entitlements: [`Consent/${ORG_CONSENT_ID}`]
};

describe('Delegated read restricted to the resource types of the Consent, flag on', () => {
    const MOCK_DATE = new Date('2025-12-24T20:00:00.000Z');
    const cursorSpy = jest.spyOn(DatabaseCursor.prototype, 'hint');

    afterAll(() => {
        cursorSpy.mockRestore();
    });

    beforeEach(async () => {
        await fakeTimerBeforeEach();
        jest.setSystemTime(MOCK_DATE);
        cursorSpy.mockReturnThis();
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
        await resetTimerAfterEach();
    });

    const createRequestWithFlagOn = () =>
        createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });

    test('search on a type the Consent lists with r and s returns 200', async () => {
        const request = await createRequestWithFlagOn();
        await seedDelegatedResourcePermissionsData(request);

        const resp = await request.get('/4_0_0/Observation/').set(getHeadersWithCustomPayload(delegatedPayload));

        expect(resp.status).toBe(200);
        expect(resp.body.entry.map((e) => e.resource.id)).toContain(OBSERVATION_ID);
    });

    test('search by id on a type the Consent lists with r and s returns 200', async () => {
        const request = await createRequestWithFlagOn();
        await seedDelegatedResourcePermissionsData(request);

        const resp = await request
            .get(`/4_0_0/Observation/${OBSERVATION_ID}`)
            .set(getHeadersWithCustomPayload(delegatedPayload));

        expect(resp.status).toBe(200);
        expect(resp.body.id).toBe(OBSERVATION_ID);
    });

    test.each([
        ['search', '/4_0_0/Condition/'],
        ['search by id', '/4_0_0/Condition/synthetic-condition-1']
    ])('%s on a type the Consent does not list returns 403', async (_label, url) => {
        const request = await createRequestWithFlagOn();
        await seedDelegatedResourcePermissionsData(request);

        const resp = await request.get(url).set(getHeadersWithCustomPayload(delegatedPayload));

        expect(resp.status).toBe(403);
        expect(resp.body.resourceType).toBe('OperationOutcome');
        expect(resp.body.issue[0].code).toBe('forbidden');
        expect(resp.body.issue[0].details.text).toBe(DELEGATED_ACCESS_FORBIDDEN_TEXT);
    });

    test('an Organization actor is not held to the Consent letters', async () => {
        const request = await createRequestWithFlagOn();
        for (const [resourceType, body] of organizationFixtures) {
            const resp = await request
                .post(`/4_0_0/${resourceType}/1/$merge?validate=true`)
                .send(body)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });
        }

        const resp = await request
            .get(`/4_0_0/Person/${ORG_PERSON_ID}/$everything`)
            .set(getHeadersWithCustomPayload(organizationPayload));

        expect(resp.status).toBe(200);
        const returned = (resp.body.entry || []).map((e) => `${e.resource.resourceType}/${e.resource.id}`);
        expect(returned).toEqual(
            expect.arrayContaining([
                `Person/${ORG_PERSON_ID}`,
                `Patient/${ORG_PATIENT_ID}`,
                `Observation/${ORG_OBSERVATION_ID}`
            ])
        );
    });
});
