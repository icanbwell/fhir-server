const deepcopy = require('deepcopy');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const { DELEGATED_ACCESS } = require('../../../../constants');
const writeFilterParams = require('../../../../utils/delegatedWriteFilterParams.json');
const {
    CONSENTS,
    PERSON_A_ID,
    PATIENT_A_ID,
    CONSENT_FORBIDDEN_TEXT,
    DelegatedWritesConfigManager,
    consentHeaders,
    seedAsync,
    readStoredAsync,
    countStoredAsync,
    waitForRequestAsync
} = require('./delegatedWritesCommon');

const appointmentFixture = require('./fixtures/Appointment/appointment.json');
const careTeamFixture = require('./fixtures/CareTeam/careTeam.json');
const documentReferenceFixture = require('./fixtures/DocumentReference/documentReference.json');
const questionnaireResponseFixture = require('./fixtures/QuestionnaireResponse/questionnaireResponse.json');
const relatedPersonFixture = require('./fixtures/RelatedPerson/relatedPerson.json');
const taskFixture = require('./fixtures/Task/task.json');
const patientAFixture = require('./fixtures/Patient/patientA.json');
const personAFixture = require('./fixtures/Person/personA.json');

/**
 * The suite config with delegated writes on.
 */
class MockConfigManager extends DelegatedWritesConfigManager {
    get enableDelegatedAccessWrites () {
        return true;
    }
}

const { PERMISSION_SYSTEM, RESOURCE_TYPE_SYSTEM, FILTER_EXTENSION_URL, FILTER_EXPRESSION_LANGUAGE } =
    DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS;
const TYPES_CONSENT_ID = 'e1000000-0000-4000-8000-0000000000f2';
const PATIENT_A = `Patient/${PATIENT_A_ID}`;
const PROXY_A = `Patient/person.${PERSON_A_ID}`;
const OTHER_UUID = '00000000-0000-5000-8000-00000000000f';

/**
 * The types whose patient is a reference on a field, with the filter parameter each is checked
 * with and a resource of that type naming grantor A's patient.
 */
const REFERENCE_TYPES = Object.freeze([
    { resourceType: 'Appointment', parameter: 'actor', fixture: appointmentFixture },
    { resourceType: 'CareTeam', parameter: 'subject', fixture: careTeamFixture },
    { resourceType: 'DocumentReference', parameter: 'subject', fixture: documentReferenceFixture },
    { resourceType: 'QuestionnaireResponse', parameter: 'patient', fixture: questionnaireResponseFixture },
    { resourceType: 'RelatedPerson', parameter: 'patient', fixture: relatedPersonFixture },
    { resourceType: 'Task', parameter: 'subject', fixture: taskFixture }
]);

/**
 * The types matched on the resource's own id, with the id of the one the delegate may write.
 */
const ID_TYPES = Object.freeze([
    { resourceType: 'Patient', parameter: '_id', id: PATIENT_A_ID, fixture: patientAFixture },
    { resourceType: 'Person', parameter: 'id', id: PERSON_A_ID, fixture: personAFixture }
]);

/**
 * Returns a copy of the write Consent that grants every letter on one resource type, filtered by
 * the given expression when one is given, and nothing else on that type.
 * @param {Object} params
 * @param {string} params.resourceType
 * @param {string} [params.expression]
 * @returns {Object}
 */
function consentFor ({ resourceType, expression }) {
    const consent = deepcopy(CONSENTS.write);
    consent.id = TYPES_CONSENT_ID;
    consent.provision.provision = [
        ...consent.provision.provision.filter(
            (provision) =>
                !provision.class?.some((classCoding) => classCoding.code === resourceType)
        ),
        {
            type: 'permit',
            class: [{ system: RESOURCE_TYPE_SYSTEM, code: resourceType }],
            action: ['c', 'r', 'u', 's'].map((letter) => ({
                coding: [{ system: PERMISSION_SYSTEM, code: letter }],
                ...(expression && letter !== 'r' && letter !== 's'
                    ? {
                        extension: [
                            {
                                url: FILTER_EXTENSION_URL,
                                valueExpression: { language: FILTER_EXPRESSION_LANGUAGE, expression }
                            }
                        ]
                    }
                    : {})
            }))
        }
    ];
    return consent;
}

describe('Delegated writes of every resource type the allow mapping lists', () => {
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

    test('every type of the allow mapping has a case here', () => {
        const covered = [...REFERENCE_TYPES, ...ID_TYPES].map(({ resourceType }) => resourceType);

        expect(covered.sort()).toEqual(Object.keys(writeFilterParams).sort());
    });

    describe('a type whose patient is a reference', () => {
        test.each(REFERENCE_TYPES)(
            'lets a delegate create $resourceType for a patient the filter lists',
            async ({ resourceType, parameter, fixture }) => {
                const consent = consentFor({
                    resourceType,
                    expression: `${resourceType}?${parameter}:exact=${PATIENT_A}`
                });
                await seedAsync(request, { consent });

                const resp = await request
                    .post(`/4_0_0/${resourceType}`)
                    .send(deepcopy(fixture))
                    .set(consentHeaders(consent, 'create'));
                await waitForRequestAsync(resp);

                expect(resp.status).toBe(201);
                expect(await countStoredAsync(resourceType)).toBe(1);
            }
        );

        test.each(REFERENCE_TYPES)(
            'refuses a delegate creating $resourceType for a patient the filter does not list',
            async ({ resourceType, parameter, fixture }) => {
                const consent = consentFor({
                    resourceType,
                    expression: `${resourceType}?${parameter}:exact=${PROXY_A}`
                });
                await seedAsync(request, { consent });

                const resp = await request
                    .post(`/4_0_0/${resourceType}`)
                    .send(deepcopy(fixture))
                    .set(consentHeaders(consent, 'create'));
                await waitForRequestAsync(resp);

                expect(resp.status).toBe(403);
                expect(resp.body?.issue?.[0]?.details?.text).toBe(CONSENT_FORBIDDEN_TEXT);
                expect(await countStoredAsync(resourceType)).toBe(0);
            }
        );
    });

    describe('a type matched on its own id', () => {
        test.each(ID_TYPES)(
            'lets a delegate update $resourceType when the filter lists its id',
            async ({ resourceType, parameter, id, fixture }) => {
                const consent = consentFor({
                    resourceType,
                    expression: `${resourceType}?${parameter}:exact=${id}`
                });
                await seedAsync(request, { consent });

                const resp = await request
                    .put(`/4_0_0/${resourceType}/${id}`)
                    .send({ ...deepcopy(fixture), gender: 'other' })
                    .set(consentHeaders(consent, 'update'));
                await waitForRequestAsync(resp);

                expect(resp.status).toBe(200);
                expect((await readStoredAsync(resourceType, id)).gender).toBe('other');
            }
        );

        test.each(ID_TYPES)(
            'refuses a delegate updating $resourceType when the filter lists another id',
            async ({ resourceType, parameter, id, fixture }) => {
                const consent = consentFor({
                    resourceType,
                    expression: `${resourceType}?${parameter}:exact=${OTHER_UUID}`
                });
                await seedAsync(request, { consent });

                const resp = await request
                    .put(`/4_0_0/${resourceType}/${id}`)
                    .send({ ...deepcopy(fixture), gender: 'other' })
                    .set(consentHeaders(consent, 'update'));
                await waitForRequestAsync(resp);

                expect(resp.status).toBe(403);
                expect(resp.body?.issue?.[0]?.details?.text).toBe(CONSENT_FORBIDDEN_TEXT);
                expect((await readStoredAsync(resourceType, id)).gender).toBe('unknown');
            }
        );
    });

    describe('without a filter', () => {
        test.each([...REFERENCE_TYPES, ...ID_TYPES])(
            'a write letter on $resourceType is not limited to any patient',
            async ({ resourceType, id, fixture }) => {
                const consent = consentFor({ resourceType });
                await seedAsync(request, { consent });

                const resp = id
                    ? await request
                        .put(`/4_0_0/${resourceType}/${id}`)
                        .send({ ...deepcopy(fixture), gender: 'other' })
                        .set(consentHeaders(consent, 'update'))
                    : await request
                        .post(`/4_0_0/${resourceType}`)
                        .send(deepcopy(fixture))
                        .set(consentHeaders(consent, 'create'));
                await waitForRequestAsync(resp);

                expect(resp.status).toBe(id ? 200 : 201);
            }
        );
    });

    describe('a type the allow mapping does not list', () => {
        test('refuses a delegate creating it although the Consent grants the create letter', async () => {
            const consent = consentFor({ resourceType: 'Condition' });
            await seedAsync(request, { consent });

            const resp = await request
                .post('/4_0_0/Condition')
                .send({
                    resourceType: 'Condition',
                    id: 'd9000000-0000-4000-8000-000000000001',
                    meta: deepcopy(questionnaireResponseFixture.meta),
                    subject: { reference: PATIENT_A }
                })
                .set(consentHeaders(consent, 'create'));
            await waitForRequestAsync(resp);

            expect(resp.status).toBe(403);
            expect(await countStoredAsync('Condition')).toBe(0);
        });
    });
});
