const deepcopy = require('deepcopy');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const { DELEGATED_ACCESS } = require('../../../../constants');
const metrics = require('../../../../utils/metrics');
const {
    CONSENTS,
    PERSON_A_ID,
    PATIENT_A_ID,
    PATIENT_B_ID,
    CONSENT_FORBIDDEN_TEXT,
    DelegatedWritesConfigManager,
    consentHeaders,
    observation,
    seedAsync,
    readStoredAsync,
    countStoredAsync,
    waitForRequestAsync,
    ALL_WRITES,
    writeOutcome
} = require('./delegatedWritesCommon');

/**
 * The suite config with delegated writes on.
 */
class MockConfigManager extends DelegatedWritesConfigManager {
    get enableDelegatedAccessWrites() {
        return true;
    }
}

const { FILTER_EXTENSION_URL, FILTER_EXPRESSION_LANGUAGE } = DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS;
const PATIENT_A = `Patient/${PATIENT_A_ID}`;
const PATIENT_B = `Patient/${PATIENT_B_ID}`;
const PROXY_A = `Patient/person.${PERSON_A_ID}`;
const AUTHORITY = 'client';
const FILTERED_CONSENT_ID = 'e1000000-0000-4000-8000-0000000000f1';
const OPERATIONS = Object.freeze(['create', 'update', 'patch', 'merge']);
const REFERENCE_CHANGE_TEXT = 'did not match with patient reference';
const UPDATE_OPERATIONS = Object.freeze(['update', 'patch', 'merge']);

/**
 * Returns a copy of the write Consent whose Observation `action` entries for the given letters
 * carry a filter extension with the given expression, under the given id.
 * @param {Object} params
 * @param {string} params.expression
 * @param {string[]} [params.letters]
 * @param {string} [params.language]
 * @returns {Object}
 */
function filteredConsent({
    expression,
    letters = ['c', 'u'],
    language = FILTER_EXPRESSION_LANGUAGE
}) {
    const consent = deepcopy(CONSENTS.write);
    consent.id = FILTERED_CONSENT_ID;
    const entry = consent.provision.provision.find((provision) =>
        provision.class?.some((classCoding) => classCoding.code === 'Observation')
    );
    for (const action of entry.action) {
        if (letters.includes(action.coding[0].code)) {
            action.extension = [{ url: FILTER_EXTENSION_URL, valueExpression: { language, expression } }];
        }
    }
    return consent;
}

/**
 * Returns the filter expression for Observation that lists the given patient references.
 * @param {string[]} references
 * @returns {string}
 */
function observationFilter(references) {
    return `Observation?patient:exact=${references.join(',')}`;
}

/**
 * Returns an Observation whose subject is the given reference.
 * @param {string} reference
 * @returns {Object}
 */
function observationFor(reference) {
    const resource = observation();
    resource.subject = { reference };
    return resource;
}

/**
 * The writes that move the subject of a stored Observation to the given reference, by operation.
 */
const SUBJECT_WRITES = Object.freeze({
    update: (request, stored, reference, headers) =>
        request
            .put(`/4_0_0/Observation/${stored.id}`)
            .send({ ...stored, subject: { reference } })
            .set(headers),
    patch: (request, stored, reference, headers) =>
        request
            .patch(`/4_0_0/Observation/${stored.id}`)
            .send([{ op: 'replace', path: '/subject/reference', value: reference }])
            .set(headers),
    merge: (request, stored, reference, headers) =>
        request
            .post('/4_0_0/Observation/$merge')
            .send({ ...stored, subject: { reference } })
            .set(headers)
});

describe('Delegated writes filtered by patient on the Consent', () => {
    let request;
    let hintSpy;

    beforeEach(async () => {
        hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
        await commonBeforeEach();
        request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
    });

    afterEach(async () => {
        await commonAfterEach();
        hintSpy.mockRestore();
    });

    /**
     * Runs a write of the given operation as the delegate of the given Consent.
     * @param {string} operation
     * @param {Object} consent
     * @param {Object} resource
     * @returns {Promise<import('supertest').Response>}
     */
    async function writeAsync(operation, consent, resource) {
        const resp = await ALL_WRITES[operation](request, resource, consentHeaders(consent, operation));
        await waitForRequestAsync(resp);
        return resp;
    }

    describe('a filter that lists the patient', () => {
        test.each(OPERATIONS)('allows %s', async (operation) => {
            const consent = filteredConsent({ expression: observationFilter([PATIENT_A]) });
            const stored = observation();
            await seedAsync(request, {
                consent,
                resources: operation === 'create' ? [] : [stored]
            });

            const resp = await writeAsync(operation, consent, observation());

            expect(writeOutcome(operation, resp).status).toBe(operation === 'create' ? 201 : 200);
            // A create is stored under an id the server assigns, not the one the body carries.
            expect(
                operation === 'create'
                    ? await countStoredAsync('Observation')
                    : await readStoredAsync('Observation', observation().id)
            ).not.toBeNull();
        });

        test.each(OPERATIONS)('refuses %s of a resource for a patient it does not list', async (operation) => {
            const consent = filteredConsent({ expression: observationFilter([PATIENT_B]) });
            const stored = observation();
            await seedAsync(request, {
                consent,
                resources: operation === 'create' ? [] : [stored]
            });

            const resp = await writeAsync(operation, consent, observation());

            expect(writeOutcome(operation, resp)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
            if (operation === 'create') {
                expect(await countStoredAsync('Observation')).toBe(0);
            } else {
                expect((await readStoredAsync('Observation', stored.id)).status).toBe('final');
            }
        });
    });

    describe('a proxy patient', () => {
        test.each([
            { name: 'the listed proxy', listed: [PROXY_A], subject: PROXY_A, status: 201 },
            { name: 'a plain patient when only its proxy is listed', listed: [PROXY_A], subject: PATIENT_A, status: 403 },
            { name: 'the proxy when only the plain patient is listed', listed: [PATIENT_A], subject: PROXY_A, status: 403 },
            { name: 'the proxy when both are listed', listed: [PATIENT_A, PROXY_A], subject: PROXY_A, status: 201 },
            { name: 'the plain patient when both are listed', listed: [PATIENT_A, PROXY_A], subject: PATIENT_A, status: 201 }
        ])('on a create for $name returns $status', async ({ listed, subject, status }) => {
            const consent = filteredConsent({ expression: observationFilter(listed) });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, observationFor(subject));

            expect(resp.status).toBe(status);
            expect(await countStoredAsync('Observation')).toBe(status === 201 ? 1 : 0);
        });
    });

    describe('a reference of another resource type', () => {
        test.each([
            { name: 'a misspelled Patient type', reference: `Patients/${PATIENT_A_ID}` },
            { name: 'another type carrying a listed patient id', reference: `Group/${PATIENT_A_ID}` },
            { name: 'an id with no resource type', reference: PATIENT_A_ID }
        ])('refuses a create whose subject is $name', async ({ reference }) => {
            const consent = filteredConsent({ expression: observationFilter([PATIENT_A]) });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, observationFor(reference));

            expect(resp.status).toBe(403);
            expect(await countStoredAsync('Observation')).toBe(0);
        });
    });

    describe('a value with a source assigning authority', () => {
        test.each([
            { name: 'the patient listed with its authority', listed: [`${PATIENT_A}|${AUTHORITY}`], subject: PATIENT_A, status: 201 },
            { name: 'the proxy listed with its authority', listed: [`${PROXY_A}|${AUTHORITY}`], subject: PROXY_A, status: 201 },
            { name: 'another patient listed with its authority', listed: [`${PATIENT_B}|${AUTHORITY}`], subject: PATIENT_A, status: 403 }
        ])('on a create for $name returns $status', async ({ listed, subject, status }) => {
            const consent = filteredConsent({ expression: observationFilter(listed) });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, observationFor(subject));

            expect(resp.status).toBe(status);
            expect(await countStoredAsync('Observation')).toBe(status === 201 ? 1 : 0);
        });
    });

    describe('an update that changes the patient', () => {
        // A write that moves a resource the filter does list is refused either way, but not always by
        // the filter: an update carries the whole resource, so the step sees the new patient and
        // refuses it, while a patch and a `$merge` are stopped first by the older rule that the
        // patient reference of a stored resource cannot change at all.
        test.each([
            ['update', 403, CONSENT_FORBIDDEN_TEXT],
            ['patch', 400, REFERENCE_CHANGE_TEXT],
            ['merge', 400, REFERENCE_CHANGE_TEXT]
        ])('refuses %s that moves a resource out of the filter', async (operation, status, text) => {
            const consent = filteredConsent({ expression: observationFilter([PATIENT_A]) });
            const stored = observationFor(PATIENT_A);
            await seedAsync(request, { consent, resources: [stored] });

            const resp = await SUBJECT_WRITES[operation](request, stored, PROXY_A, consentHeaders(consent, operation));
            await waitForRequestAsync(resp);

            const outcome = writeOutcome(operation, resp);
            expect(outcome.status).toBe(status);
            expect(outcome.text).toContain(text);
            expect((await readStoredAsync('Observation', stored.id)).subject.reference).toBe(PATIENT_A);
        });

        test.each(UPDATE_OPERATIONS)('refuses %s of a stored resource that is outside the filter', async (operation) => {
            const consent = filteredConsent({ expression: observationFilter([PATIENT_A]) });
            const stored = observationFor(PROXY_A);
            await seedAsync(request, { consent, resources: [stored] });

            const resp = await SUBJECT_WRITES[operation](request, stored, PATIENT_A, consentHeaders(consent, operation));
            await waitForRequestAsync(resp);

            expect(writeOutcome(operation, resp)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
            expect((await readStoredAsync('Observation', stored.id)).subject.reference).toBe(PROXY_A);
        });
    });

    describe('the filter is in addition to the patient checks', () => {
        test('a Consent that lists a patient the token is not linked to does not allow writing for it', async () => {
            const consent = filteredConsent({ expression: observationFilter([PATIENT_A, PATIENT_B]) });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, observationFor(PATIENT_B));

            expect(resp.status).toBe(403);
            expect(await countStoredAsync('Observation')).toBe(0);
        });
    });

    describe('a filter that cannot be used', () => {
        test.each([
            ['a resource type other than the entry', `Condition?patient:exact=${PATIENT_A}`, FILTER_EXPRESSION_LANGUAGE],
            ['a parameter a filter cannot use', `Observation?code:exact=${PATIENT_A}`, FILTER_EXPRESSION_LANGUAGE],
            ['no modifier', `Observation?patient=${PATIENT_A}`, FILTER_EXPRESSION_LANGUAGE],
            ['another modifier', `Observation?patient:contains=${PATIENT_A}`, FILTER_EXPRESSION_LANGUAGE],
            ['two parameters', `Observation?patient:exact=${PATIENT_A}&subject:exact=${PATIENT_A}`, FILTER_EXPRESSION_LANGUAGE],
            ['a value that is not a uuid', 'Observation?patient:exact=Patient/not-a-uuid', FILTER_EXPRESSION_LANGUAGE],
            ['a value without the Patient prefix', `Observation?patient:exact=${PATIENT_A_ID}`, FILTER_EXPRESSION_LANGUAGE],
            ['a value of another resource type', `Observation?patient:exact=Group/${PATIENT_A_ID}`, FILTER_EXPRESSION_LANGUAGE],
            ['an empty value', `Observation?patient:exact=${PATIENT_A},`, FILTER_EXPRESSION_LANGUAGE],
            ['another expression language', observationFilter([PATIENT_A]), 'text/fhirpath']
        ])('with %s refuses the create and the update letters', async (_name, expression, language) => {
            const consent = filteredConsent({ expression, language });
            const stored = observation();
            await seedAsync(request, { consent, resources: [stored] });

            const created = await writeAsync('create', consent, observation({ id: 'd1000000-0000-4000-8000-0000000000d1' }));
            const updated = await writeAsync('update', consent, stored);

            expect(writeOutcome('create', created)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
            expect(writeOutcome('update', updated)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
            expect((await readStoredAsync('Observation', stored.id)).status).toBe('final');
        });
    });

    describe('letters the filter does not cover', () => {
        test('a filter on the read letters does not limit a create', async () => {
            const consent = filteredConsent({
                expression: observationFilter([PATIENT_B]),
                letters: ['r', 's']
            });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, observationFor(PATIENT_A));

            expect(resp.status).toBe(201);
        });
    });

    describe('Decision metric', () => {
        let addSpy;

        beforeEach(() => {
            addSpy = jest.spyOn(metrics.delegatedAccessDecisionCounter, 'add');
        });

        afterEach(() => {
            addSpy.mockRestore();
        });

        test('a create outside the filter is counted once as a refusal for the filter', async () => {
            const consent = filteredConsent({ expression: observationFilter([PATIENT_B]) });
            await seedAsync(request, { consent });
            addSpy.mockClear();

            const resp = await writeAsync('create', consent, observation());

            expect(resp.status).toBe(403);
            expect(addSpy.mock.calls.filter(([, labels]) => labels.decision === 'refuse')).toEqual([
                [
                    1,
                    {
                        decision: 'refuse',
                        reason: 'write_filter_not_satisfied',
                        resource_type: 'Observation',
                        operation: 'write'
                    }
                ]
            ]);
        });
    });
});
