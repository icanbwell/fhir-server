const { expect } = require('@jest/globals');
const deepcopy = require('deepcopy');

const {
    getHeaders,
    getHeadersWithCustomPayload,
    getTestContainer,
    getRequestId
} = require('../../common');
const { ConfigManager } = require('../../../../utils/configManager');
const { SENSITIVE_CATEGORY } = require('../../../../constants');

const personA = require('./fixtures/Person/personA.json');
const personB = require('./fixtures/Person/personB.json');
const patientA = require('./fixtures/Patient/patientA.json');
const patientB = require('./fixtures/Patient/patientB.json');
const questionnaireResponseFixture = require('./fixtures/QuestionnaireResponse/questionnaireResponse.json');
const conditionFixture = require('./fixtures/Condition/condition.json');
const compositionFixture = require('./fixtures/Composition/composition.json');
const appointmentFixture = require('./fixtures/Appointment/appointment.json');

const CONSENTS = Object.freeze({
    write: require('./fixtures/Consent/consentWrite.json'),
    writeIncludingConsent: require('./fixtures/Consent/consentWriteIncludingConsent.json'),
    questionnaireResponseNoCreate: require('./fixtures/Consent/consentQuestionnaireResponseNoCreate.json'),
    questionnaireResponseNoUpdate: require('./fixtures/Consent/consentQuestionnaireResponseNoUpdate.json'),
    compositionReadOnly: require('./fixtures/Consent/consentCompositionReadOnly.json'),
    inactive: require('./fixtures/Consent/consentInactive.json'),
    expired: require('./fixtures/Consent/consentExpired.json'),
    wrongPatient: require('./fixtures/Consent/consentWrongPatient.json'),
    wrongActor: require('./fixtures/Consent/consentWrongActor.json')
});

const PERSON_A_ID = personA.id;
const PATIENT_A_ID = patientA.id;
const PATIENT_B_ID = patientB.id;
const ACTOR_REFERENCE = 'RelatedPerson/c1000000-0000-4000-8000-000000000003';
const ORGANIZATION_ACTOR_REFERENCE = 'Organization/f1000000-0000-4000-8000-000000000005';
const DELEGATED_SCOPE = 'patient/*.cruds access/*.cruds';
const SENSITIVITY_SYSTEM = SENSITIVE_CATEGORY.SYSTEM;
const UNCLASSIFIED = SENSITIVE_CATEGORY.UNCLASSIFIED_CODE;
const SUPPRESS_HEADER = SENSITIVE_CATEGORY.SUPPRESS_HEADER;
const CONSENT_FORBIDDEN_TEXT = 'User does not have valid permission for delegated access';

const LABEL = Object.freeze({
    HIVST: 'HL-SENS-HIVST',
    MHSM: 'HL-SENS-MHSM',
    MAMMO: 'BWELL-SENS-MAMMO',
    GD: 'HL-SENS-GD',
    STI: 'HL-SENS-STI',
    UNLISTED: 'HL-SENS-UNLISTED'
});

/**
 * Config for the delegated write suites: delegated access detection, the Consent permission
 * extraction, SMART v2 letter scopes and the v2-only restriction for delegates on, the return
 * bundle on, and QuestionnaireResponse, Condition and Composition tagged `unclassified` on write
 * (Appointment, which the write Consent also grants, is not). Each suite subclasses it to set
 * the writes flag.
 */
class DelegatedWritesConfigManager extends ConfigManager {
    get enableReturnBundle() {
        return true;
    }

    get enableDelegatedAccessDetection() {
        return true;
    }

    get enableDelegatedConsentResourcePermissions() {
        return true;
    }

    get enableSmartV2CrudsScopes() {
        return true;
    }

    get enableDelegatedV2ScopesOnly() {
        return true;
    }

    get resourceTypesForUnclassifiedTagging() {
        return new Set(['QuestionnaireResponse', 'Condition', 'Composition']);
    }
}

/**
 * Returns the payload of a delegated token: a RelatedPerson acting for grantor A with v2 letter
 * scopes. Any field can be overridden.
 * @param {Object} [overrides]
 * @returns {Object}
 */
function delegatedPayload(overrides = {}) {
    return {
        scope: DELEGATED_SCOPE,
        username: 'synthetic-delegate',
        client_id: 'client',
        clientFhirPersonId: PERSON_A_ID,
        clientFhirPatientId: PATIENT_A_ID,
        bwellFhirPersonId: PERSON_A_ID,
        bwellFhirPatientId: PATIENT_A_ID,
        token_use: 'access',
        act: { reference: ACTOR_REFERENCE, sub: 'synthetic-delegate-sub' },
        entitlements: consentEntitlements(CONSENTS.write),
        ...overrides
    };
}

/**
 * Returns the `entitlements` claim that names the given Consent. A RelatedPerson delegate's
 * requests are checked against that one Consent only.
 * @param {Object} consent
 * @returns {string[]}
 */
function consentEntitlements(consent) {
    return [`Consent/${consent.id}`];
}

/**
 * Returns the headers of a delegated token whose `entitlements` name the given Consent: JSON Patch
 * headers for `patch`, JSON headers otherwise.
 * @param {Object} consent
 * @param {string} operation
 * @returns {Object<string, string>}
 */
function consentHeaders(consent, operation) {
    const overrides = { entitlements: consentEntitlements(consent) };
    return operation === 'patch' ? delegatedPatchHeaders(overrides) : delegatedHeaders(overrides);
}

/**
 * Returns the JSON headers of a delegated token for grantor A.
 * @param {Object} [overrides] payload fields to override
 * @returns {Object<string, string>}
 */
function delegatedHeaders(overrides = {}) {
    return getHeadersWithCustomPayload(delegatedPayload(overrides));
}

/**
 * Returns the JSON Patch headers of a delegated token for grantor A.
 * @param {Object} [overrides]
 * @returns {Object<string, string>}
 */
function delegatedPatchHeaders(overrides = {}) {
    return { ...delegatedHeaders(overrides), 'Content-Type': 'application/json-patch+json' };
}

/**
 * Returns the JSON headers of a delegated token whose actor is an Organization.
 * @param {Object} [overrides] extra token claims, such as `entitlements`
 * @returns {Object<string, string>}
 */
function organizationActorHeaders(overrides = {}) {
    return delegatedHeaders({
        act: { reference: ORGANIZATION_ACTOR_REFERENCE, sub: 'synthetic-organization-sub' },
        entitlements: undefined,
        ...overrides
    });
}

/**
 * Returns the JSON headers of grantor A's own patient token (no act claim), with `access/*.*` in
 * its scopes unless asked otherwise.
 * @param {boolean} [withAccessScope]
 * @returns {Object<string, string>}
 */
function patientHeaders(withAccessScope = true) {
    const scope = withAccessScope ? 'patient/*.* user/*.* access/*.*' : 'patient/*.* user/*.*';
    return delegatedHeaders({ scope, act: undefined, entitlements: undefined });
}

/**
 * Returns the JSON headers of the full-access service token, with the suppress header when asked.
 * @param {boolean} [suppressUnclassifiedTag]
 * @returns {Object<string, string>}
 */
function serviceHeaders(suppressUnclassifiedTag = false) {
    const headers = getHeaders();
    return suppressUnclassifiedTag ? { ...headers, [SUPPRESS_HEADER]: 'true' } : headers;
}

/**
 * Returns a copy of a fixture with the given id and the given sensitivity labels added.
 * @param {Object} fixture
 * @param {Object} [params]
 * @param {string} [params.id]
 * @param {string[]} [params.labels]
 * @returns {Object}
 */
function withLabels(fixture, { id, labels = [] } = {}) {
    const resource = deepcopy(fixture);
    if (id) {
        resource.id = id;
    }
    resource.meta.security.push(...labels.map((code) => ({ system: SENSITIVITY_SYSTEM, code })));
    return resource;
}

/**
 * Returns a synthetic QuestionnaireResponse for grantor A carrying the given sensitivity labels.
 * @param {Object} [params]
 * @param {string} [params.id]
 * @param {string[]} [params.labels]
 * @returns {Object}
 */
function questionnaireResponse(params) {
    return withLabels(questionnaireResponseFixture, params);
}

/**
 * Returns a synthetic Composition for grantor A.
 * @returns {Object}
 */
function composition() {
    return withLabels(compositionFixture);
}

/**
 * Returns a synthetic Appointment for grantor A, a type that is not tagged `unclassified` on
 * write, carrying the given sensitivity labels. Its patient is an entry of the `participant` array,
 * so it is also the write type whose patient field holds several references.
 * @param {Object} [params]
 * @param {string} [params.id]
 * @param {string[]} [params.labels]
 * @returns {Object}
 */
function appointment(params) {
    return withLabels(appointmentFixture, params);
}

/**
 * Returns a synthetic Condition for grantor A.
 * @returns {Object}
 */
function condition() {
    return withLabels(conditionFixture);
}

/**
 * Waits until the post-request tasks of the request that produced the response are done.
 * @param {import('supertest').Response} resp
 * @returns {Promise<void>}
 */
async function waitForRequestAsync(resp) {
    await getTestContainer().postRequestProcessor.waitTillDoneAsync({
        requestId: getRequestId(resp)
    });
}

/**
 * Saves a resource with the service token and the suppress header, so it is stored with exactly
 * the sensitivity labels it carries.
 * @param {import('supertest').SuperTest<import('supertest').Test>} request
 * @param {Object} resource
 * @returns {Promise<void>}
 */
async function storeAsync(request, resource) {
    const resp = await request
        .post(`/4_0_0/${resource.resourceType}/1/$merge`)
        .send(resource)
        .set(serviceHeaders(true));
    expect(resp.status).toBe(200);
    expect(resp.body.issue).toBeUndefined();
}

/**
 * Seeds the Persons and Patients of grantors A and B, the given Consent (none when null) and the
 * given resources, all with the service token and the suppress header.
 * @param {import('supertest').SuperTest<import('supertest').Test>} request
 * @param {Object} [params]
 * @param {Object|null} [params.consent]
 * @param {Object[]} [params.resources]
 * @returns {Promise<void>}
 */
async function seedAsync(request, { consent = CONSENTS.write, resources = [] } = {}) {
    const fixtures = [personA, personB, patientA, patientB];
    if (consent) {
        fixtures.push(consent);
    }
    for (const resource of [...fixtures, ...resources]) {
        await storeAsync(request, deepcopy(resource));
    }
}

/**
 * Reads a resource straight from the database, without the Mongo `_id`.
 * @param {string} resourceType
 * @param {string} id
 * @returns {Promise<Object|null>}
 */
async function readStoredAsync(resourceType, id) {
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    return await db
        .collection(`${resourceType}_4_0_0`)
        .findOne({ _uuid: id }, { projection: { _id: 0 } });
}

/**
 * Counts the resources of a type in the database.
 * @param {string} resourceType
 * @returns {Promise<number>}
 */
async function countStoredAsync(resourceType) {
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    return await db.collection(`${resourceType}_4_0_0`).countDocuments();
}

/**
 * Returns the codes of the sensitivity labels of a resource, sorted.
 * @param {Object|null} resource
 * @returns {string[]}
 */
function sensitivityCodes(resource) {
    return (resource?.meta?.security ?? [])
        .filter((entry) => entry.system === SENSITIVITY_SYSTEM)
        .map((entry) => entry.code)
        .sort();
}

/**
 * Asserts the response is a 403 OperationOutcome with the forbidden code and the given text.
 * @param {import('supertest').Response} resp
 * @param {string} text
 */
function expectForbidden(resp, text) {
    expect(resp.status).toBe(403);
    expect(resp.body.resourceType).toBe('OperationOutcome');
    expect(resp.body.issue[0].code).toBe('forbidden');
    expect(resp.body.issue[0].details.text).toBe(text);
}

/**
 * Returns the single `$merge` result entry of the response, whether the body is the entry or a
 * one-element array.
 * @param {import('supertest').Response} resp
 * @returns {Object}
 */
function singleMergeEntry(resp) {
    return Array.isArray(resp.body) ? resp.body[0] : resp.body;
}

/**
 * The write requests a delegate can make on a stored resource, by operation, so one test can
 * run over update, patch and `$merge`. Each takes the request and the resource as stored and
 * changes its status.
 */
/**
 * The `status` a fixture is stored with and the one a write sets, by resource type. Appointment has
 * neither `final` nor `amended` among its status codes, so it carries its own pair.
 */
const WRITE_STATUS = Object.freeze({
    Appointment: Object.freeze({ stored: 'booked', written: 'cancelled' }),
    QuestionnaireResponse: Object.freeze({ stored: 'completed', written: 'amended' }),
    default: Object.freeze({ stored: 'final', written: 'amended' })
});

/**
 * Returns the stored and written `status` values of a resource type, so a test can write one and
 * assert on it without naming a code the type does not have.
 * @param {string} resourceType
 * @returns {{stored: string, written: string}}
 */
function writeStatusOf(resourceType) {
    return WRITE_STATUS[`${resourceType}`] ?? WRITE_STATUS.default;
}

const UPDATE_WRITES = Object.freeze({
    update: (request, resource, headers = delegatedHeaders()) =>
        request
            .put(`/4_0_0/${resource.resourceType}/${resource.id}`)
            .send({ ...resource, status: writeStatusOf(resource.resourceType).written })
            .set(headers),
    patch: (request, resource, headers = delegatedPatchHeaders()) =>
        request
            .patch(`/4_0_0/${resource.resourceType}/${resource.id}`)
            .send([
                {
                    op: 'replace',
                    path: '/status',
                    value: writeStatusOf(resource.resourceType).written
                }
            ])
            .set(headers),
    merge: (request, resource, headers = delegatedHeaders()) =>
        request
            .post(`/4_0_0/${resource.resourceType}/$merge`)
            .send({ ...resource, status: writeStatusOf(resource.resourceType).written })
            .set(headers)
});

/**
 * The write requests a delegate can make, by operation: a create of the resource, then the
 * update, patch and `$merge` of UPDATE_WRITES.
 */
const ALL_WRITES = Object.freeze({
    create: (request, resource, headers = delegatedHeaders()) =>
        request.post(`/4_0_0/${resource.resourceType}`).send(resource).set(headers),
    ...UPDATE_WRITES
});

/**
 * Returns the HTTP-level outcome of a write: for `$merge` the 403 OperationOutcome of a refused
 * entry is folded into the same `{ status, text }` shape as the single-resource operations.
 * @param {string} operation
 * @param {import('supertest').Response} resp
 * @returns {{status: number, text: string|undefined}}
 */
function writeOutcome(operation, resp) {
    if (operation !== 'merge') {
        return { status: resp.status, text: resp.body?.issue?.[0]?.details?.text };
    }
    expect(resp.status).toBe(200);
    const entry = singleMergeEntry(resp);
    if (entry.operationOutcome) {
        const issue = entry.operationOutcome.issue[0];
        return { status: issue.code === 'forbidden' ? 403 : 400, text: issue.details?.text };
    }
    return { status: 200, text: undefined };
}

module.exports = {
    CONSENTS,
    PERSON_A_ID,
    PATIENT_A_ID,
    PATIENT_B_ID,
    ACTOR_REFERENCE,
    ORGANIZATION_ACTOR_REFERENCE,
    DELEGATED_SCOPE,
    SENSITIVITY_SYSTEM,
    UNCLASSIFIED,
    SUPPRESS_HEADER,
    CONSENT_FORBIDDEN_TEXT,
    LABEL,
    DelegatedWritesConfigManager,
    delegatedPayload,
    consentEntitlements,
    consentHeaders,
    delegatedHeaders,
    delegatedPatchHeaders,
    organizationActorHeaders,
    patientHeaders,
    serviceHeaders,
    questionnaireResponse,
    composition,
    condition,
    appointment,
    writeStatusOf,
    withLabels,
    waitForRequestAsync,
    storeAsync,
    seedAsync,
    readStoredAsync,
    countStoredAsync,
    sensitivityCodes,
    expectForbidden,
    singleMergeEntry,
    UPDATE_WRITES,
    ALL_WRITES,
    writeOutcome
};
