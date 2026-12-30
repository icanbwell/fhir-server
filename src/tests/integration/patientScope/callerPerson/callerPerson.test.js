const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getHeadersWithCustomPayload,
    createTestRequest,
    getTestContainer,
    mockHttpContext
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const { DatabaseQueryManager } = require('../../../../dataLayer/databaseQueryManager');
const { AUTH_USER_TYPES } = require('../../../../constants');

const personId = '9a0e3c1e-3c63-4a53-9f0a-3f9a4d9b7a11';
const patientId = '1c7b4f7e-5d1a-4c1b-9a63-0d0f8e2a6b22';

const meta = {
    source: 'bwell',
    security: ['owner', 'access', 'sourceAssigningAuthority'].map((name) => ({
        system: `https://www.icanbwell.com/${name}`,
        code: 'bwell'
    }))
};
const patient = { resourceType: 'Patient', id: patientId, meta };
const person = {
    resourceType: 'Person',
    id: personId,
    meta,
    link: [{ target: { reference: `Patient/${patientId}` } }]
};

function patientHeaders ({ clientFhirPersonId = personId, ...claims } = {}) {
    return getHeadersWithCustomPayload({
        scope: 'patient/*.* user/*.* access/*.*',
        username: 'patient@example.com',
        clientFhirPersonId,
        clientFhirPatientId: 'clientFhirPatient',
        bwellFhirPersonId: 'bwellPerson',
        bwellFhirPatientId: 'bwellPatient',
        token_use: 'access',
        ...claims
    });
}

describe('patient token and its Person', () => {
    let requestId;
    let request;

    async function merge (resource) {
        const resp = await request
            .post(`/4_0_0/${resource.resourceType}/$merge`)
            .send(resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId });
    }

    beforeEach(async () => {
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createTestRequest();
        await merge(patient);
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        delete process.env.ENABLE_DELEGATED_ACCESS_DETECTION;
        await commonAfterEach();
    });

    test.each([
        ['a patient resource', `/4_0_0/Patient/${patientId}`],
        ['a non-patient resource', '/4_0_0/Practitioner']
    ])('without a Person gets 401 on %s', async (_name, url) => {
        const resp = await request.get(url).set(patientHeaders());

        expect(resp.status).toBe(401);
    });

    test('with a non-uuid person id gets 401', async () => {
        await merge(person);

        const resp = await request
            .get('/4_0_0/Practitioner')
            .set(patientHeaders({ clientFhirPersonId: 'clientFhirPerson' }));

        expect(resp.status).toBe(401);
    });

    test('with a Person reads its own data', async () => {
        await merge(person);

        const resp = await request.get(`/4_0_0/Patient/${patientId}`).set(patientHeaders());

        expect(resp.status).toBe(200);
        expect(resp.body.id).toBe(patientId);
    });

    test('gets 401 after its Person is deleted', async () => {
        await merge(person);
        await request.delete(`/4_0_0/Person/${personId}`).set(getHeaders()).expect(204);
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId });

        const resp = await request.get(`/4_0_0/Patient/${patientId}`).set(patientHeaders());

        expect(resp.status).toBe(401);
    });

    test('gets 503 when the Person lookup fails', async () => {
        jest.spyOn(getTestContainer().callerPersonLoader, 'loadAsync')
            .mockRejectedValue(new Error('lookup failed'));

        const resp = await request.get('/4_0_0/Practitioner').set(patientHeaders());

        expect(resp.status).toBe(503);
    });

    test.each([
        ['delegated', { act: { reference: 'RelatedPerson/abc', sub: 'delegate' } }],
        ['cms partner', { user_type: AUTH_USER_TYPES.cmsPartnerUser }]
    ])('of a %s user without a Person gets 401', async (_name, claims) => {
        process.env.ENABLE_DELEGATED_ACCESS_DETECTION = '1';

        const resp = await request.get('/4_0_0/Practitioner').set(patientHeaders(claims));

        expect(resp.status).toBe(401);
    });

    test('a service token is unaffected', async () => {
        const resp = await request.get('/4_0_0/Practitioner').set(getHeaders());

        expect(resp.status).toBe(200);
    });

    test('the Person is queried once for a patient resource search', async () => {
        await merge(person);
        const findAsync = DatabaseQueryManager.prototype.findAsync;
        const queried = [];
        jest.spyOn(DatabaseQueryManager.prototype, 'findAsync').mockImplementation(function (args) {
            queried.push(this._resourceType);
            return findAsync.call(this, args);
        });

        const resp = await request.get('/4_0_0/Patient').set(patientHeaders());

        expect(resp.status).toBe(200);
        expect(queried.filter((type) => type === 'Person')).toHaveLength(1);
    });

    test.each([
        ['PUT', (body, headers) => request.put(`/4_0_0/Person/${personId}`).send(body).set(headers)],
        ['$merge', (body, headers) => request.post('/4_0_0/Person/$merge').send(body).set(headers)]
    ])('cannot reach another tenant\'s patient by deleting its Person and writing it with %s', async (_name, write) => {
        const otherPatientId = '2d8c5a8f-6e2b-4d2c-8b74-1e1a9f3b7c33';
        const otherMeta = {
            source: 'other',
            security: ['owner', 'access', 'sourceAssigningAuthority'].map((name) => ({
                system: `https://www.icanbwell.com/${name}`,
                code: 'other'
            }))
        };
        await merge({ resourceType: 'Patient', id: otherPatientId, meta: otherMeta });
        await merge(person);
        await request.delete(`/4_0_0/Person/${personId}`).set(patientHeaders()).expect(204);
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId });

        const writeResp = await write(
            { ...person, link: [{ target: { reference: `Patient/${otherPatientId}` } }] },
            patientHeaders()
        );
        const readResp = await request.get(`/4_0_0/Patient/${otherPatientId}`).set(patientHeaders());

        expect(writeResp.status).toBe(401);
        expect(readResp.status).toBe(401);
    });
});
