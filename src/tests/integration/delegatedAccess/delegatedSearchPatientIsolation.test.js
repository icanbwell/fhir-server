/**
 * A RelatedPerson delegated token searches patient-scoped resource types while a second patient,
 * who is not linked to the delegating person, has data of the same types. The search must return
 * only the delegating patient's resources. All data is synthetic.
 */
const { describe, beforeAll, afterAll, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const deepcopy = require('deepcopy');
const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getHeadersWithCustomPayload,
    createTestRequest
} = require('../common');
const { DatabaseCursor } = require('../../../dataLayer/databaseCursor');
const { USER_PAYLOAD } = require('../everything/person_or_patient_non_clinical/viewControlUserFixtures');

const fixture = (path) => require(`../everything/person_or_patient_non_clinical/fixtures/${path}`);

const ACTOR_REFERENCE = 'RelatedPerson/rp-actor-a';
const DELEGATED_CONSENT_ID = '3e7b9c41-5a2d-4f86-b0c3-9d1e6a4f2b78';
const LETTER_SCOPE = 'patient/*.rs access/*.rs';
const OTHER_PATIENT_ID = 'patient-not-linked-to-delegator';
const OWN_OBSERVATION = '2354-InAgeCohort';
const OTHER_OBSERVATION = 'observation-of-other-patient';
const OWN_CARE_PLAN_IDS = ['care-plan-1', 'care-plan-2'];
const OTHER_CARE_PLAN = 'care-plan-of-other-patient';

const ENV_FLAGS = {
    ENABLE_DELEGATED_ACCESS_DETECTION: 'true',
    ENABLE_SMART_V2_CRUDS_SCOPES: 'true',
    ENABLE_DELEGATED_V2_SCOPES_ONLY: 'true'
};

const SEED = [
    'Person/topLevelPerson.json',
    'Person/person1.json',
    'Patient/patient1.json',
    'Patient/patient3.json',
    'CarePlan/carePlan.json',
    'CarePlan/carePlan2.json',
    'Observation/observation1.json'
];

/**
 * @return {Object}
 */
const delegatedHeaders = () =>
    getHeadersWithCustomPayload({
        ...USER_PAYLOAD,
        scope: LETTER_SCOPE,
        act: { reference: ACTOR_REFERENCE, sub: 'actor-a-sub' },
        entitlements: [`Consent/${DELEGATED_CONSENT_ID}`, 'FAMRQT']
    });

/**
 * A Consent letting the actor read the grantor's data. The period is relative to now so the
 * fixture never expires.
 * @return {Object}
 */
const delegatedConsent = () => {
    const consent = deepcopy(fixture('Consent/consentDelegatedActor.json'));
    consent.id = DELEGATED_CONSENT_ID;
    consent.provision.period = {
        start: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
        end: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString()
    };
    consent.provision.provision = [];
    return consent;
};

/**
 * A copy of a seeded resource that belongs to the second patient, with the same owner and access
 * tags as the delegating patient's data so only the patient scope can tell them apart.
 * @param {string} path
 * @param {string} id
 * @return {Object}
 */
const forOtherPatient = (path, id) => {
    const resource = deepcopy(fixture(path));
    resource.id = id;
    resource.subject = { reference: `Patient/${OTHER_PATIENT_ID}` };
    return resource;
};

const idsOf = (body) =>
    (Array.isArray(body) ? body : (body.entry || []).map((e) => e.resource)).map((r) => r.id).sort();

describe('delegated search is limited to the delegating patient', () => {
    let savedEnv;
    let hintSpy;
    let request;

    const merge = async (type, resource) => {
        const resp = await request.post(`/4_0_0/${type}/1/$merge`).send(resource).set(getHeaders());
        expect(resp.status).toBe(200);
    };

    beforeAll(async () => {
        savedEnv = Object.fromEntries(Object.keys(ENV_FLAGS).map((key) => [key, process.env[key]]));
        Object.assign(process.env, ENV_FLAGS);
        await commonBeforeEach();
        request = await createTestRequest();
        for (const path of SEED) {
            await merge(path.split('/')[0], fixture(path));
        }
        const otherPatient = deepcopy(fixture('Patient/patient1.json'));
        otherPatient.id = OTHER_PATIENT_ID;
        await merge('Patient', otherPatient);
        await merge('Observation', forOtherPatient('Observation/observation1.json', OTHER_OBSERVATION));
        await merge('CarePlan', forOtherPatient('CarePlan/carePlan.json', OTHER_CARE_PLAN));
        await merge('Consent', delegatedConsent());
    });

    afterAll(async () => {
        for (const [key, value] of Object.entries(savedEnv)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        await commonAfterEach();
    });

    // test databases have no custom indexes, so the delegated-access Consent query's index hint fails
    beforeEach(() => {
        hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
    });

    afterEach(() => {
        hintSpy.mockRestore();
    });

    test.each([
        ['Observation', '/4_0_0/Observation', [OWN_OBSERVATION]],
        ['Observation as a bundle', '/4_0_0/Observation?_bundle=1', [OWN_OBSERVATION]],
        ['CarePlan', '/4_0_0/CarePlan', OWN_CARE_PLAN_IDS],
        ['CarePlan as a bundle', '/4_0_0/CarePlan?_bundle=1', OWN_CARE_PLAN_IDS],
        ['Observation including hidden', '/4_0_0/Observation?_includeHidden=true', [OWN_OBSERVATION]],
        ['CarePlan including hidden', '/4_0_0/CarePlan?_includeHidden=true', OWN_CARE_PLAN_IDS]
    ])('search returns only the delegating patient resources: %s', async (_name, url, expectedIds) => {
        const resp = await request.get(url).set(delegatedHeaders());

        expect(resp.status).toBe(200);
        expect(idsOf(resp.body)).toEqual(expectedIds);
    });

    test('searching by the other patient returns nothing', async () => {
        const resp = await request
            .get(`/4_0_0/Observation?patient=Patient/${OTHER_PATIENT_ID}`)
            .set(delegatedHeaders());

        expect(resp.status).toBe(200);
        expect(idsOf(resp.body)).toEqual([]);
    });
});
