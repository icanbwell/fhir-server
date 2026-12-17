const { expect } = require('@jest/globals');

const { getHeaders } = require('../../common');

const topLevelPersonResource = require('../search_with_delegated_access/fixtures/Person/topLevelPerson.json');
const person1Resource = require('../search_with_delegated_access/fixtures/Person/person1.json');
const person2Resource = require('../search_with_delegated_access/fixtures/Person/person2.json');
const patient1Resource = require('../search_with_delegated_access/fixtures/Patient/patient1.json');
const patient2Resource = require('../search_with_delegated_access/fixtures/Patient/patient2.json');
const patient3Resource = require('../search_with_delegated_access/fixtures/Patient/patient3.json');
const observation1Resource = require('../search_with_delegated_access/fixtures/Observation/observation1.json');
const observation4Resource = require('../search_with_delegated_access/fixtures/Observation/observation4.json');
const condition1Resource = require('./fixtures/Condition/condition1.json');
const observationReadSearchOnlyConsent = require('./fixtures/Consent/consentObservationReadSearchOnly.json');

const OBSERVATION_ID = '2354-InAgeCohort';
const CONDITION_ID = 'synthetic-condition-1';
const DELEGATED_ACCESS_FORBIDDEN_TEXT = 'User does not have valid permission for delegated access';

const delegatedPayload = {
    scope: 'patient/Observation.rs patient/Condition.rs access/*.rs',
    username: 'test',
    client_id: 'client',
    clientFhirPersonId: '7b99904f-2f85-51a3-9398-e2eed6854639',
    clientFhirPatientId: '24a5930e-11b4-5525-b482-669174917044',
    bwellFhirPersonId: 'master-person',
    bwellFhirPatientId: 'master-patient',
    token_use: 'access',
    act: {
        reference: 'RelatedPerson/fc2b3779-1db9-4780-bea1-73dc941b02a7',
        sub: 'delegated-sub-123'
    },
    // The delegate's requests are checked against the one Consent named here.
    entitlements: [`Consent/${observationReadSearchOnlyConsent.id}`]
};

/**
 * Seeds the Persons, Patients, an Observation, a Condition and a Consent that permits only reading
 * and searching Observation, through $merge with the admin test token.
 * @param {import('supertest').SuperTest<import('supertest').Test>} request
 * @returns {Promise<void>}
 */
async function seedDelegatedResourcePermissionsData(request) {
    const fixtures = [
        { url: '/4_0_0/Person/1/$merge?validate=true', body: topLevelPersonResource },
        { url: '/4_0_0/Person/1/$merge?validate=true', body: person1Resource },
        { url: '/4_0_0/Person/1/$merge?validate=true', body: person2Resource },
        { url: '/4_0_0/Patient/1/$merge?validate=true', body: patient1Resource },
        { url: '/4_0_0/Patient/1/$merge?validate=true', body: patient2Resource },
        { url: '/4_0_0/Patient/1/$merge?validate=true', body: patient3Resource },
        { url: '/4_0_0/Observation/1/$merge?validate=true', body: observation1Resource },
        { url: '/4_0_0/Observation/1/$merge?validate=true', body: observation4Resource },
        { url: '/4_0_0/Condition/1/$merge?validate=true', body: condition1Resource },
        { url: '/4_0_0/Consent/$merge?validate=true', body: observationReadSearchOnlyConsent }
    ];
    for (const { url, body } of fixtures) {
        const resp = await request.post(url).send(body).set(getHeaders());
        // noinspection JSUnresolvedFunction
        expect(resp).toHaveMergeResponse({ created: true });
    }
}

module.exports = {
    OBSERVATION_ID,
    CONDITION_ID,
    DELEGATED_ACCESS_FORBIDDEN_TEXT,
    delegatedPayload,
    seedDelegatedResourcePermissionsData
};
