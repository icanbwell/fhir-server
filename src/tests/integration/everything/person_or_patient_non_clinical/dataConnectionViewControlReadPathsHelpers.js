/**
 * Shared constants, fixtures and request helpers of the dataConnectionViewControl read-path
 * integration specs. All data is synthetic.
 */
const { expect } = require('@jest/globals');
const deepcopy = require('deepcopy');
const { ConfigManager } = require('../../../../utils/configManager');
const { createTestRequest, getHeaders, getTestContainer } = require('../../common');
const { PERSON_ID, userGraphqlHeaders } = require('./viewControlUserFixtures');

const fx = (p) => require(`./fixtures/${p}`);

/**
 * Enables delegated-access detection for the delegated actor tests.
 */
class DelegatedAccessConfigManager extends ConfigManager {
    get enableDelegatedAccessDetection() {
        return true;
    }
}
const SEED = [
    'Person/topLevelPerson.json',
    'Person/person1.json',
    'Patient/patient1.json',
    'Patient/patient3.json',
    'CarePlan/carePlan.json',
    'CarePlan/carePlan2.json',
    'Procedure/procedure.json',
    'Condition/condition.json'
];
// uuid of CarePlan/care-plan-1 (the resource consent1.json blocks)
const BLOCKED_UUID = 'f49c5e15-81b5-57a9-bade-77e9e744fb2e';
// resource.id as returned by search / GraphQL is the source id
const BLOCKED = 'care-plan-1';
const UNBLOCKED = 'care-plan-2';
// GraphQL v2 returns uuids as resource ids
const UNBLOCKED_UUID = '98edd83a-bb70-547b-8f36-7f243658152f';
const CONSENT_ID = '6c599219-4242-5cad-89bb-80f7c0b4aa3f';

/** consent blocking only the given references */
function consentBlocking(references) {
    const consent = deepcopy(fx('Consent/consent1.json'));
    consent.provision.data = references.map((reference, i) => ({
        id: `data-${i}`,
        meaning: 'instance',
        reference: { reference }
    }));
    return consent;
}

// REST search answers with a bare array of resources unless _bundle=1 is passed
const idsOf = (body) =>
    Array.isArray(body) ? body.map((r) => r.id) : (body.entry || []).map((e) => e.resource.id);

/** every value of an `id` key anywhere in a response body: the ids of the resources returned */
const allIdValues = (body) => {
    const ids = [];
    const walk = (node) => {
        if (Array.isArray(node)) {
            node.forEach(walk);
        } else if (node && typeof node === 'object') {
            if (typeof node.id === 'string') {
                ids.push(node.id);
            }
            Object.values(node).forEach(walk);
        }
    };
    walk(body);
    return ids;
};

const gqlV1Ids = (resp) => {
    expect(resp.body.errors).toBeUndefined();
    const field = Object.values(resp.body.data)[0];
    return (field.entry || []).map((e) => e.resource.id);
};

// Writes reject a resource without an owner tag, so this state only arises from data
// written around the API; strip the tag in Mongo to reproduce it.
const stripPersonOwnerTag = async () => {
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    const result = await db.collection('Person_4_0_0').updateOne(
        { _uuid: PERSON_ID },
        { $pull: { 'meta.security': { system: 'https://www.icanbwell.com/owner' } } }
    );
    expect(result.modifiedCount).toBe(1);
};

/**
 * Returns the request-bound helpers of a spec: `merge` saves a resource, `gqlV1` posts a GraphQL v1
 * query, and `seed` creates the test request and saves the fixtures and the Consent.
 * @param {function(): import('supertest').SuperTest<import('supertest').Test>} getRequest
 * @param {function(import('supertest').SuperTest<import('supertest').Test>): void} setRequest
 * @returns {{merge: Function, gqlV1: Function, seed: Function}}
 */
function createRequestHelpers(getRequest, setRequest) {
    const merge = async (type, resource) => {
        const resp = await getRequest().post(`/4_0_0/${type}/1/$merge`).send(resource).set(getHeaders());
        expect(resp.status).toBe(200);
    };
    const gqlV1 = (query, headers = userGraphqlHeaders()) =>
        getRequest().post('/$graphql').send({ operationName: null, variables: {}, query }).set(headers);

    async function seed(consent = fx('Consent/consent1.json')) {
        setRequest(await createTestRequest());
        for (const p of SEED) {
            await merge(p.split('/')[0], fx(p));
        }
        await merge('Consent', consent);
        const all = await getRequest().get('/4_0_0/CarePlan').set(getHeaders());
        expect(idsOf(all.body).sort()).toEqual([BLOCKED, UNBLOCKED]);
    }

    return { merge, gqlV1, seed };
}

module.exports = {
    fx,
    DelegatedAccessConfigManager,
    SEED,
    BLOCKED_UUID,
    BLOCKED,
    UNBLOCKED,
    UNBLOCKED_UUID,
    CONSENT_ID,
    consentBlocking,
    idsOf,
    allIdValues,
    gqlV1Ids,
    stripPersonOwnerTag,
    createRequestHelpers
};
