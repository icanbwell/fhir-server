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
    questionnaireResponse,
    seedAsync,
    readStoredAsync,
    countStoredAsync,
    waitForRequestAsync,
    ALL_WRITES,
    writeOutcome
} = require('./delegatedWritesCommon');

const appointmentFixture = require('./fixtures/Appointment/appointment.json');
const patientAFixture = require('./fixtures/Patient/patientA.json');
const personAFixture = require('./fixtures/Person/personA.json');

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
const SOURCE_ID = 'synthetic-source-id-1';
const OPERATIONS = Object.freeze(['create', 'update', 'patch', 'merge']);
const REFERENCE_CHANGE_TEXT = 'did not match with patient reference';
const UPDATE_OPERATIONS = Object.freeze(['update', 'patch', 'merge']);
// A patch of a resource that is not stored is a 404, so it never creates one.
const CREATE_OPERATIONS = Object.freeze(['create', 'update', 'merge']);

/**
 * Returns a copy of the write Consent whose QuestionnaireResponse `action` entries for the given letters
 * carry a filter extension with the given expression, under the given id.
 * @param {Object} params
 * @param {string} params.expression
 * @param {string[]} [params.letters]
 * @param {string} [params.language]
 * @param {string} [params.url] the url of the filter extension
 * @returns {Object}
 */
function filteredConsent({
    expression,
    letters = ['c', 'u'],
    language = FILTER_EXPRESSION_LANGUAGE,
    url = FILTER_EXTENSION_URL
}) {
    return consentWithFilters({
        filters: Object.fromEntries(letters.map((letter) => [letter, expression])),
        language,
        url
    });
}

/**
 * Returns a copy of the write Consent whose QuestionnaireResponse `action` entries carry a filter
 * extension with the expression given for their own letter, under the given id. A letter the
 * filters do not name is left unfiltered.
 * @param {Object} params
 * @param {Object<string, string>} params.filters the filter expression of each letter
 * @param {string} [params.language]
 * @param {string} [params.resourceType]
 * @param {string} [params.url] the url of the filter extension
 * @returns {Object}
 */
function consentWithFilters({
    filters,
    language = FILTER_EXPRESSION_LANGUAGE,
    resourceType = 'QuestionnaireResponse',
    url = FILTER_EXTENSION_URL
}) {
    const consent = deepcopy(CONSENTS.write);
    consent.id = FILTERED_CONSENT_ID;
    const entry = consent.provision.provision.find((provision) =>
        provision.class?.some((classCoding) => classCoding.code === resourceType)
    );
    for (const action of entry.action) {
        const expression = filters[`${action.coding[0].code}`];
        if (expression) {
            action.extension = [{ url, valueExpression: { language, expression } }];
        }
    }
    return consent;
}

/**
 * Returns the filter expression for QuestionnaireResponse that lists the given patient references.
 * @param {string[]} references
 * @returns {string}
 */
function questionnaireResponseFilter(references) {
    return `QuestionnaireResponse?patient:exact=${references.join(',')}`;
}

/**
 * Returns an QuestionnaireResponse whose subject is the given reference.
 * @param {string} reference
 * @returns {Object}
 */
function questionnaireResponseFor(reference) {
    const resource = questionnaireResponse();
    resource.subject = { reference };
    return resource;
}

/**
 * The writes that move the subject of a stored QuestionnaireResponse to the given reference, by operation.
 */
const SUBJECT_WRITES = Object.freeze({
    update: (request, stored, reference, headers) =>
        request
            .put(`/4_0_0/QuestionnaireResponse/${stored.id}`)
            .send({ ...stored, subject: { reference } })
            .set(headers),
    patch: (request, stored, reference, headers) =>
        request
            .patch(`/4_0_0/QuestionnaireResponse/${stored.id}`)
            .send([{ op: 'replace', path: '/subject/reference', value: reference }])
            .set(headers),
    merge: (request, stored, reference, headers) =>
        request
            .post('/4_0_0/QuestionnaireResponse/$merge')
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
            const consent = filteredConsent({ expression: questionnaireResponseFilter([PATIENT_A]) });
            const stored = questionnaireResponse();
            await seedAsync(request, {
                consent,
                resources: operation === 'create' ? [] : [stored]
            });

            const resp = await writeAsync(operation, consent, questionnaireResponse());

            expect(writeOutcome(operation, resp).status).toBe(operation === 'create' ? 201 : 200);
            // A create is stored under an id the server assigns, not the one the body carries.
            expect(
                operation === 'create'
                    ? await countStoredAsync('QuestionnaireResponse')
                    : await readStoredAsync('QuestionnaireResponse', questionnaireResponse().id)
            ).not.toBeNull();
        });

        test.each(OPERATIONS)('refuses %s of a resource for a patient it does not list', async (operation) => {
            const consent = filteredConsent({ expression: questionnaireResponseFilter([PATIENT_B]) });
            const stored = questionnaireResponse();
            await seedAsync(request, {
                consent,
                resources: operation === 'create' ? [] : [stored]
            });

            const resp = await writeAsync(operation, consent, questionnaireResponse());

            expect(writeOutcome(operation, resp)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
            if (operation === 'create') {
                expect(await countStoredAsync('QuestionnaireResponse')).toBe(0);
            } else {
                expect((await readStoredAsync('QuestionnaireResponse', stored.id)).status).toBe('completed');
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
            const consent = filteredConsent({ expression: questionnaireResponseFilter(listed) });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, questionnaireResponseFor(subject));

            expect(resp.status).toBe(status);
            expect(await countStoredAsync('QuestionnaireResponse')).toBe(status === 201 ? 1 : 0);
        });
    });

    describe('a reference of another resource type', () => {
        test.each([
            { name: 'a misspelled Patient type', reference: `Patients/${PATIENT_A_ID}` },
            { name: 'another type carrying a listed patient id', reference: `Group/${PATIENT_A_ID}` },
            { name: 'an id with no resource type', reference: PATIENT_A_ID }
        ])('refuses a create whose subject is $name', async ({ reference }) => {
            const consent = filteredConsent({ expression: questionnaireResponseFilter([PATIENT_A]) });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, questionnaireResponseFor(reference));

            expect(resp.status).toBe(403);
            expect(await countStoredAsync('QuestionnaireResponse')).toBe(0);
        });
    });

    describe('a value with a source assigning authority', () => {
        test.each([
            { name: 'the patient listed with its authority', listed: [`${PATIENT_A}|${AUTHORITY}`], subject: PATIENT_A, status: 201 },
            { name: 'the proxy listed with its authority', listed: [`${PROXY_A}|${AUTHORITY}`], subject: PROXY_A, status: 201 },
            { name: 'another patient listed with its authority', listed: [`${PATIENT_B}|${AUTHORITY}`], subject: PATIENT_A, status: 403 }
        ])('on a create for $name returns $status', async ({ listed, subject, status }) => {
            const consent = filteredConsent({ expression: questionnaireResponseFilter(listed) });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, questionnaireResponseFor(subject));

            expect(resp.status).toBe(status);
            expect(await countStoredAsync('QuestionnaireResponse')).toBe(status === 201 ? 1 : 0);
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
            const consent = filteredConsent({ expression: questionnaireResponseFilter([PATIENT_A]) });
            const stored = questionnaireResponseFor(PATIENT_A);
            await seedAsync(request, { consent, resources: [stored] });

            const resp = await SUBJECT_WRITES[operation](request, stored, PROXY_A, consentHeaders(consent, operation));
            await waitForRequestAsync(resp);

            const outcome = writeOutcome(operation, resp);
            expect(outcome.status).toBe(status);
            expect(outcome.text).toContain(text);
            expect((await readStoredAsync('QuestionnaireResponse', stored.id)).subject.reference).toBe(PATIENT_A);
        });

        test.each(UPDATE_OPERATIONS)('refuses %s of a stored resource that is outside the filter', async (operation) => {
            const consent = filteredConsent({ expression: questionnaireResponseFilter([PATIENT_A]) });
            const stored = questionnaireResponseFor(PROXY_A);
            await seedAsync(request, { consent, resources: [stored] });

            const resp = await SUBJECT_WRITES[operation](request, stored, PATIENT_A, consentHeaders(consent, operation));
            await waitForRequestAsync(resp);

            expect(writeOutcome(operation, resp)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
            expect((await readStoredAsync('QuestionnaireResponse', stored.id)).subject.reference).toBe(PROXY_A);
        });
    });

    describe('the filter is in addition to the patient checks', () => {
        test('a Consent that lists a patient the token is not linked to does not allow writing for it', async () => {
            const consent = filteredConsent({ expression: questionnaireResponseFilter([PATIENT_A, PATIENT_B]) });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, questionnaireResponseFor(PATIENT_B));

            expect(resp.status).toBe(403);
            expect(await countStoredAsync('QuestionnaireResponse')).toBe(0);
        });
    });

    describe('a filter that cannot be used', () => {
        test.each([
            ['a resource type other than the entry', `Condition?patient:exact=${PATIENT_A}`, FILTER_EXPRESSION_LANGUAGE],
            ['a parameter a filter cannot use', `QuestionnaireResponse?code:exact=${PATIENT_A}`, FILTER_EXPRESSION_LANGUAGE],
            ['no modifier', `QuestionnaireResponse?patient=${PATIENT_A}`, FILTER_EXPRESSION_LANGUAGE],
            ['another modifier', `QuestionnaireResponse?patient:contains=${PATIENT_A}`, FILTER_EXPRESSION_LANGUAGE],
            ['two parameters', `QuestionnaireResponse?patient:exact=${PATIENT_A}&subject:exact=${PATIENT_A}`, FILTER_EXPRESSION_LANGUAGE],
            ['a value that is not a uuid', 'QuestionnaireResponse?patient:exact=Patient/not-a-uuid', FILTER_EXPRESSION_LANGUAGE],
            ['a value without the Patient prefix', `QuestionnaireResponse?patient:exact=${PATIENT_A_ID}`, FILTER_EXPRESSION_LANGUAGE],
            ['a value of another resource type', `QuestionnaireResponse?patient:exact=Group/${PATIENT_A_ID}`, FILTER_EXPRESSION_LANGUAGE],
            ['an empty value', `QuestionnaireResponse?patient:exact=${PATIENT_A},`, FILTER_EXPRESSION_LANGUAGE],
            ['another expression language', questionnaireResponseFilter([PATIENT_A]), 'text/fhirpath']
        ])('with %s refuses the create and the update letters', async (_name, expression, language) => {
            const consent = filteredConsent({ expression, language });
            const stored = questionnaireResponse();
            await seedAsync(request, { consent, resources: [stored] });

            const created = await writeAsync('create', consent, questionnaireResponse({ id: 'd1000000-0000-4000-8000-0000000000d1' }));
            const updated = await writeAsync('update', consent, stored);

            expect(writeOutcome('create', created)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
            expect(writeOutcome('update', updated)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
            expect((await readStoredAsync('QuestionnaireResponse', stored.id)).status).toBe('completed');
        });
    });

    describe('the canonical url of the filter extension', () => {
        // Spelled out rather than read from the constant, so a constant that drifts from the
        // canonical url is caught here instead of leaving the letter silently unfiltered.
        const CANONICAL_FILTER_EXTENSION_URL =
            'https://www.icanbwell.com/4_0_0/StructureDefinition/resource-access-permission-filter';

        test('limits a create written under the canonical url', async () => {
            const consent = filteredConsent({
                expression: questionnaireResponseFilter([PATIENT_B]),
                url: CANONICAL_FILTER_EXTENSION_URL
            });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, questionnaireResponseFor(PATIENT_A));

            expect(writeOutcome('create', resp)).toEqual({
                status: 403,
                text: CONSENT_FORBIDDEN_TEXT
            });
            expect(await countStoredAsync('QuestionnaireResponse')).toBe(0);
        });
    });

    describe('letters the filter does not cover', () => {
        test('a filter on the read letters does not limit a create', async () => {
            const consent = filteredConsent({
                expression: questionnaireResponseFilter([PATIENT_B]),
                letters: ['r', 's']
            });
            await seedAsync(request, { consent });

            const resp = await writeAsync('create', consent, questionnaireResponseFor(PATIENT_A));

            expect(resp.status).toBe(201);
        });
    });

    describe('a create letter and an update letter filtered differently', () => {
        const splitConsent = () =>
            consentWithFilters({
                filters: {
                    c: questionnaireResponseFilter([PATIENT_A]),
                    u: questionnaireResponseFilter([PATIENT_A, PROXY_A])
                }
            });

        test.each(UPDATE_OPERATIONS)(
            'allows %s of a stored resource only the update filter lists',
            async (operation) => {
                const consent = splitConsent();
                const stored = questionnaireResponseFor(PROXY_A);
                await seedAsync(request, { consent, resources: [stored] });

                const resp = await writeAsync(operation, consent, stored);

                expect(writeOutcome(operation, resp).status).toBe(200);
                expect((await readStoredAsync('QuestionnaireResponse', stored.id)).status).toBe('amended');
            }
        );

        // A write with no stored resource creates one whichever operation makes it, so an
        // operation that asks only for the update letter still has to satisfy the create filter.
        test.each(CREATE_OPERATIONS)(
            'refuses the create of %s for a patient only the update filter lists',
            async (operation) => {
                const consent = splitConsent();
                await seedAsync(request, { consent });

                const resp = await writeAsync(operation, consent, questionnaireResponseFor(PROXY_A));

                expect(writeOutcome(operation, resp)).toEqual({ status: 403, text: CONSENT_FORBIDDEN_TEXT });
                expect(await countStoredAsync('QuestionnaireResponse')).toBe(0);
            }
        );

        test.each(CREATE_OPERATIONS)(
            'allows the create of %s for the patient both filters list',
            async (operation) => {
                const consent = splitConsent();
                await seedAsync(request, { consent });

                const resp = await writeAsync(operation, consent, questionnaireResponseFor(PATIENT_A));

                expect(writeOutcome(operation, resp).status).toBe(operation === 'merge' ? 200 : 201);
                expect(await countStoredAsync('QuestionnaireResponse')).toBe(1);
            }
        );
    });

    describe('a patient reference that is not a uuid', () => {
        const appointmentWith = (references) => ({
            ...deepcopy(appointmentFixture),
            participant: references.map((reference) => ({
                actor: { reference },
                status: 'accepted'
            }))
        });

        const appointmentConsent = (listed) =>
            consentWithFilters({
                resourceType: 'Appointment',
                filters: { c: `Appointment?actor:exact=${listed}` }
            });

        test.each([
            ['a source id of its own', [`Patient/${SOURCE_ID}`]],
            ['a source id next to the listed patient', [PATIENT_A, `Patient/${SOURCE_ID}`]]
        ])('refuses a create naming %s', async (_name, references) => {
            const consent = appointmentConsent(PATIENT_A);
            await seedAsync(request, { consent });

            const resp = await request
                .post('/4_0_0/Appointment')
                .send(appointmentWith(references))
                .set(consentHeaders(consent, 'create'));
            await waitForRequestAsync(resp);

            expect(resp.status).toBe(403);
            expect(await countStoredAsync('Appointment')).toBe(0);
        });

        test('allows a create whose source id resolves to a listed patient the grantor is linked to', async () => {
            const consent = appointmentConsent(`Patient/${SOURCE_ID}|${AUTHORITY}`);
            const sourceIdPatient = { ...deepcopy(patientAFixture), id: SOURCE_ID };
            const linkedPerson = deepcopy(personAFixture);
            linkedPerson.link.push({
                target: { reference: `Patient/${SOURCE_ID}`, type: 'Patient' },
                assurance: 'level4'
            });
            await seedAsync(request, { consent, resources: [sourceIdPatient, linkedPerson] });

            const resp = await request
                .post('/4_0_0/Appointment')
                .send(appointmentWith([`Patient/${SOURCE_ID}`]))
                .set(consentHeaders(consent, 'create'));
            await waitForRequestAsync(resp);

            expect(resp.status).toBe(201);
            expect(await countStoredAsync('Appointment')).toBe(1);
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
            const consent = filteredConsent({ expression: questionnaireResponseFilter([PATIENT_B]) });
            await seedAsync(request, { consent });
            addSpy.mockClear();

            const resp = await writeAsync('create', consent, questionnaireResponse());

            expect(resp.status).toBe(403);
            expect(addSpy.mock.calls.filter(([, labels]) => labels.decision === 'refuse')).toEqual([
                [
                    1,
                    {
                        decision: 'refuse',
                        reason: 'write_filter_not_satisfied',
                        resource_type: 'QuestionnaireResponse',
                        operation: 'write'
                    }
                ]
            ]);
        });
    });
});
