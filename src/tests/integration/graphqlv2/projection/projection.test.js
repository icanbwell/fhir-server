const fs = require('fs');
const path = require('path');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');

const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getGraphQLHeaders,
    getGraphQLHeadersWithPerson,
    createTestRequest
} = require('../../common');

// test file
const observation1Resource = require('./fixtures/observation/observation1.json');
const patientBundleResource = require('./fixtures/patient/patient1.json');
const personBundleResource = require('./fixtures/person/person1.json');
const patientProjectionQuery = fs.readFileSync(
    path.resolve(__dirname, './fixtures/query.graphql'),
    'utf8'
);

// expected
const expectedResponse = require('./fixtures/expected/expected_response.json');
const expectedPatientScopeResponse = require('./fixtures/expected/expected_patient_scope_response.json');

describe('GraphQL Projections Tests', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('GraphQL Projection work for both patient and non patient scope', async () => {
        const request = await createTestRequest();
        // ARRANGE
        // add the resources to FHIR server
        let resp = await request
            .post('/4_0_0/Observation/1/$merge?validate=true')
            .send(observation1Resource)
            .set(getHeaders());
        // noinspection JSUnresolvedFunction
        expect(resp).toHaveMergeResponse({ created: true });

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patientBundleResource)
            .set(getHeaders());
        // noinspection JSUnresolvedFunction
        expect(resp).toHaveMergeResponse({ created: true });

        resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(personBundleResource)
            .set(getHeaders());
        // noinspection JSUnresolvedFunction
        expect(resp).toHaveMergeResponse({ created: true });

        const graphqlQueryText = patientProjectionQuery.replace(/\\n/g, '');
        // ACT & ASSERT

        resp = await request
            .post('/4_0_0/$graphqlv2')
            .send({
                operationName: null,
                variables: {
                    FHIR_DEFAULT_COUNT: 10
                },
                query: graphqlQueryText
            })
            .set(getGraphQLHeaders('user/*.read user/*.write access/*.* admin/*.read'));
        // noinspection JSUnresolvedFunction
        expect(resp).toHaveResponse(expectedResponse);

        resp = await request
            .post('/4_0_0/$graphqlv2')
            .send({
                operationName: null,
                variables: {
                    FHIR_DEFAULT_COUNT: 10
                },
                query: graphqlQueryText
            })
            .set(getGraphQLHeadersWithPerson('79e59046-ffc7-4c41-9819-c8ef83275454', 'patient/*.read user/*.* access/*.* admin/*.read'));
        // noinspection JSUnresolvedFunction
        expect(resp).toHaveResponse(expectedPatientScopeResponse);
    });

    test.each([
        [{ includeName: true, skipGender: false }, { name: [{ family: 'Hamill307' }, { family: 'Hettinger594' }], gender: 'female' }],
        [{ includeName: false, skipGender: true }, {}]
    ])('GraphQL Projection follows @include/@skip conditions given as variables %j', async (variables, expectedFields) => {
        const request = await createTestRequest();
        let resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patientBundleResource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });

        resp = await request
            .post('/4_0_0/$graphqlv2')
            .send({
                operationName: null,
                variables,
                query: `query ($includeName: Boolean!, $skipGender: Boolean!) {
                    patients {
                        entry {
                            resource {
                                id
                                name @include(if: $includeName) { family }
                                ...PatientGender
                            }
                        }
                    }
                }
                fragment PatientGender on Patient {
                    gender @skip(if: $skipGender)
                }`
            })
            .set(getGraphQLHeaders('user/*.read user/*.write access/*.* admin/*.read'));

        expect(resp.status).toBe(200);
        expect(resp.body.errors).toBeUndefined();
        expect(resp.body.data.patients.entry).toEqual([
            { resource: { id: '8ba1017f-0aad-1b91-ff9e-416a96e11f0b', ...expectedFields } }
        ]);
    });
});
