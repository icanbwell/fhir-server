// provider file
const patient1Resource = require('./fixtures/patient/patient1.json');
const person1Resource = require('./fixtures/person/person1.json');

// expected
const expectedSinglePatientResource = require('./fixtures/expected/expected_single_patient.json');

const {
    commonBeforeEach,
    createCallerPersonsAsync,
    commonAfterEach,
    createTestRequest,
    getUnAuthenticatedHeaders,
    getTokenWithCustomPayload, getHeaders
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');

describe('PatientReturnIdWithCustomBearerTokenTests', () => {
    beforeEach(async () => {
        await commonBeforeEach();
        await createCallerPersonsAsync('10');
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    describe('Patient Search By Id Tests With access Bearer Token only in cookie', () => {
        test('search by single id works', async () => {
            const request = await createTestRequest();
            const payload = {
                sub: 'f559569d-a6c8-4f70-8447-489b42f48b07',
                token_use: 'access',
                scope: 'launch/patient patient/Patient.read patient/*.read phone openid profile email',
                username: 'bwell-demo-provider',
                clientFhirPersonId: '10',
                clientFhirPatientId: '00100000000',
                bwellFhirPersonId: '10',
                bwellFhirPatientId: '00100000000'
            };
            const token = getTokenWithCustomPayload(payload);
            let resp = await request
                .get('/4_0_0/Patient')
                .set(getUnAuthenticatedHeaders())
                .set('Cookie', [`jwt=${token}`]);
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResourceCount(0);

            resp = await request
                .post('/4_0_0/Patient/00100000000/$merge?validate=true')
                .send(patient1Resource)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            resp = await request
                .post('/4_0_0/Person/10/$merge?validate=true')
                .send(person1Resource)
                .set(getHeaders());
            // noinspection JSUnresolvedFunction
            expect(resp).toHaveMergeResponse({ created: true });

            // Patient-scoped self-lookup (personToPatientIdsExpander.js) now resolves a caller's
            // own Person strictly by _uuid, not by the plain source id the JWT's
            // clientFhirPersonId/bwellFhirPersonId claims carry above -- rebuild the token with
            // the real _uuid Mongo assigned to the merged person1 fixture, mirroring a real
            // client-issued identity token.
            const patientToken = getTokenWithCustomPayload({
                ...payload,
                clientFhirPersonId: resp.body.uuid,
                bwellFhirPersonId: resp.body.uuid
            });

            resp = await request
                .get('/4_0_0/Patient')
                .set(getUnAuthenticatedHeaders())
                .set('Cookie', [`jwt=${patientToken}`]);

            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResourceCount(1);

            resp = await request
                .get('/4_0_0/Patient/00100000000')
                .set(getUnAuthenticatedHeaders())
                .set('Cookie', [`jwt=${patientToken}`]);

            // noinspection JSUnresolvedFunction
            expect(resp).toHaveResponse(expectedSinglePatientResource);
        });
    });
});
