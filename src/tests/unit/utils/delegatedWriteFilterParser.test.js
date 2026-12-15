const { describe, test, expect } = require('@jest/globals');

const { DELEGATED_ACCESS } = require('../../../constants');
const { PatientFilterManager } = require('../../../fhir/patientFilterManager');
const { searchParameterQueries } = require('../../../searchParameters/searchParameters');
const writeFilterParams = require('../../../utils/delegatedWriteFilterParams.json');
const { generateUUIDv5 } = require('../../../utils/uid.util');
const {
    DELEGATED_WRITE_FILTER_STATUS: STATUS,
    DELEGATED_WRITE_FILTER_INVALID_REASON: REASON,
    parseWriteFilter,
    mergeWriteFilterParses
} = require('../../../utils/delegatedWriteFilterParser');

const { FILTER_EXTENSION_URL, FILTER_EXPRESSION_LANGUAGE } = DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS;
const UUID_1 = '00000000-0000-5000-8000-000000000001';
const UUID_2 = '00000000-0000-5000-8000-000000000002';

/**
 * Builds a Consent `action` with the filter extension for the given expression.
 */
const actionWith = (expression, language = FILTER_EXPRESSION_LANGUAGE) => ({
    coding: [{ code: 'c' }],
    extension: [{ url: FILTER_EXTENSION_URL, valueExpression: { language, expression } }]
});

describe('parseWriteFilter', () => {
    test.each([
        { name: 'an action with no extension', action: { coding: [{ code: 'c' }] } },
        { name: 'an action with another extension', action: { extension: [{ url: 'urn:other', valueString: 'x' }] } },
        { name: 'no action', action: undefined }
    ])('returns none for $name', ({ action }) => {
        expect(parseWriteFilter({ resourceType: 'QuestionnaireResponse', action })).toEqual({ status: STATUS.NONE });
    });

    test.each([
        { name: 'Composition, a projection a delegate never writes', resourceType: 'Composition' },
        { name: 'Observation, a clinical type a delegate does not write', resourceType: 'Observation' },
        { name: 'Condition, likewise', resourceType: 'Condition' },
        { name: 'Binary, which has no search parameter on its patient field', resourceType: 'Binary' },
        { name: 'Subscription, whose person link is a query', resourceType: 'Subscription' },
        { name: 'Organization, which is linked to no patient', resourceType: 'Organization' }
    ])('rejects $name even with no filter extension', ({ resourceType }) => {
        expect(parseWriteFilter({ resourceType, action: { coding: [{ code: 'c' }] } })).toEqual({
            status: STATUS.INVALID,
            reason: REASON.RESOURCE_TYPE_NOT_SUPPORTED
        });
    });

    test('rejects a well formed filter on a type a delegate never writes', () => {
        const result = parseWriteFilter({
            resourceType: 'Composition',
            action: actionWith(`Composition?patient:exact=Patient/${UUID_1}`)
        });

        expect(result).toEqual({ status: STATUS.INVALID, reason: REASON.RESOURCE_TYPE_NOT_SUPPORTED });
    });

    test.each([
        {
            name: 'a patient and a proxy patient on a reference field',
            resourceType: 'QuestionnaireResponse',
            expression: `QuestionnaireResponse?patient:exact=Patient/${UUID_1},Patient/person.${UUID_2}`,
            values: [UUID_1, `person.${UUID_2}`],
            field: 'subject.reference'
        },
        {
            name: 'the other parameter name of the type',
            resourceType: 'QuestionnaireResponse',
            expression: `QuestionnaireResponse?subject:exact=Patient/${UUID_1}`,
            values: [UUID_1],
            field: 'subject.reference'
        },
        {
            name: 'DocumentReference, on the same field as QuestionnaireResponse',
            resourceType: 'DocumentReference',
            expression: `DocumentReference?patient:exact=Patient/${UUID_1}`,
            values: [UUID_1],
            field: 'subject.reference'
        },
        {
            name: 'Patient, matched on its own id',
            resourceType: 'Patient',
            expression: `Patient?_id:exact=${UUID_1}`,
            values: [UUID_1],
            field: 'id'
        },
        {
            name: 'RelatedPerson, on its own patient field',
            resourceType: 'RelatedPerson',
            expression: `RelatedPerson?patient:exact=Patient/${UUID_1}`,
            values: [UUID_1],
            field: 'patient.reference'
        },
        {
            name: 'Task, whose patient field is `for`',
            resourceType: 'Task',
            expression: `Task?patient:exact=Patient/${UUID_1}`,
            values: [UUID_1],
            field: 'for.reference'
        },
        {
            name: 'Appointment, whose patients are an array field',
            resourceType: 'Appointment',
            expression: `Appointment?patient:exact=Patient/${UUID_1},Patient/${UUID_2}`,
            values: [UUID_1, UUID_2],
            field: 'participant.actor.reference'
        },
        {
            name: 'Appointment with its actor parameter',
            resourceType: 'Appointment',
            expression: `Appointment?actor:exact=Patient/${UUID_1}`,
            values: [UUID_1],
            field: 'participant.actor.reference'
        },
        {
            name: 'an encoded value',
            resourceType: 'QuestionnaireResponse',
            expression: `QuestionnaireResponse?patient:exact=Patient%2F${UUID_1}`,
            values: [UUID_1],
            field: 'subject.reference'
        },
        {
            name: 'Person with the _id parameter and a plain uuid',
            resourceType: 'Person',
            expression: `Person?_id:exact=${UUID_1}`,
            values: [UUID_1],
            field: 'id'
        },
        {
            name: 'Person with the id parameter',
            resourceType: 'Person',
            expression: `Person?id:exact=${UUID_1},${UUID_2}`,
            values: [UUID_1, UUID_2],
            field: 'id'
        },
        {
            name: 'a patient with a source assigning authority, which the stored reference drops',
            resourceType: 'QuestionnaireResponse',
            expression: `QuestionnaireResponse?patient:exact=Patient/${UUID_1}|client`,
            values: [UUID_1],
            field: 'subject.reference'
        },
        {
            name: 'a proxy patient with a source assigning authority',
            resourceType: 'QuestionnaireResponse',
            expression: `QuestionnaireResponse?patient:exact=Patient/person.${UUID_1}|client`,
            values: [`person.${UUID_1}`],
            field: 'subject.reference'
        },
        {
            name: 'a source id with its authority, as the uuid the server derives from it',
            resourceType: 'QuestionnaireResponse',
            expression: 'QuestionnaireResponse?patient:exact=Patient/12345|client',
            values: [generateUUIDv5('12345|client')],
            field: 'subject.reference'
        },
        {
            name: 'a source id and a uuid in one list',
            resourceType: 'Appointment',
            expression: `Appointment?patient:exact=Patient/12345|client,Patient/${UUID_1}`,
            values: [generateUUIDv5('12345|client'), UUID_1],
            field: 'participant.actor.reference'
        },
        {
            name: 'Person with a uuid and an authority',
            resourceType: 'Person',
            expression: `Person?_id:exact=${UUID_1}|client`,
            values: [UUID_1],
            field: 'id'
        },
        {
            name: 'Person with a source id and its authority',
            resourceType: 'Person',
            expression: 'Person?_id:exact=12345|client',
            values: [generateUUIDv5('12345|client')],
            field: 'id'
        },
        {
            name: 'a prefixed uuid, which this server reads as a uuid of its own',
            resourceType: 'QuestionnaireResponse',
            expression: `QuestionnaireResponse?patient:exact=Patient/abc.${UUID_1}`,
            values: [`abc.${UUID_1}`],
            field: 'subject.reference'
        },
        {
            name: 'a prefixed uuid with an authority, which the stored reference drops',
            resourceType: 'QuestionnaireResponse',
            expression: `QuestionnaireResponse?patient:exact=Patient/abc.${UUID_1}|client`,
            values: [`abc.${UUID_1}`],
            field: 'subject.reference'
        },
        {
            name: 'an upper case uuid, which compares as the resource stores it',
            resourceType: 'QuestionnaireResponse',
            expression: 'QuestionnaireResponse?patient:exact=Patient/ABCDEF00-0000-5000-8000-000000000001',
            values: ['ABCDEF00-0000-5000-8000-000000000001'],
            field: 'subject.reference'
        },
        {
            name: 'Person with a prefixed uuid',
            resourceType: 'Person',
            expression: `Person?_id:exact=abc.${UUID_1}`,
            values: [`abc.${UUID_1}`],
            field: 'id'
        },
        {
            name: 'Person with a proxy on the id parameter, compared as written',
            resourceType: 'Person',
            expression: `Person?_id:exact=person.${UUID_1}`,
            values: [`person.${UUID_1}`],
            field: 'id'
        }
    ])('accepts $name', ({ resourceType, expression, values, field }) => {
        const result = parseWriteFilter({ resourceType, action: actionWith(expression) });

        expect(result.status).toBe(STATUS.VALID);
        expect(result.filter.field).toBe(field);
        expect([...result.filter.values].sort()).toEqual([...values].sort());
    });

    test.each([
        {
            name: 'a language other than a FHIR query',
            expression: `QuestionnaireResponse?patient:exact=Patient/${UUID_1}`,
            language: 'text/fhirpath',
            reason: REASON.NOT_A_QUERY_EXPRESSION
        },
        { name: 'an expression with no query', expression: 'QuestionnaireResponse', reason: REASON.MALFORMED_EXPRESSION },
        { name: 'an expression with no parameter', expression: 'QuestionnaireResponse?', reason: REASON.MALFORMED_EXPRESSION },
        {
            name: 'an expression with a second question mark',
            expression: `QuestionnaireResponse?patient:exact=Patient/${UUID_1}?x`,
            reason: REASON.MALFORMED_EXPRESSION
        },
        {
            name: 'another resource type',
            expression: `Condition?patient:exact=Patient/${UUID_1}`,
            reason: REASON.RESOURCE_TYPE_MISMATCH
        },
        {
            name: 'two parameters',
            expression: `QuestionnaireResponse?patient:exact=Patient/${UUID_1}&subject:exact=Patient/${UUID_1}`,
            reason: REASON.PARAMETER_COUNT
        },
        {
            name: 'a parameter the type does not support',
            expression: `QuestionnaireResponse?code:exact=Patient/${UUID_1}`,
            reason: REASON.PARAMETER_NOT_SUPPORTED
        },
        {
            name: 'a parameter that is not a patient reference on the type',
            expression: `Appointment?practitioner:exact=Patient/${UUID_1}`,
            resourceType: 'Appointment',
            reason: REASON.PARAMETER_NOT_SUPPORTED
        },
        {
            name: 'no modifier',
            expression: `QuestionnaireResponse?patient=Patient/${UUID_1}`,
            reason: REASON.MODIFIER_NOT_SUPPORTED
        },
        {
            name: 'another modifier',
            expression: `QuestionnaireResponse?patient:contains=Patient/${UUID_1}`,
            reason: REASON.MODIFIER_NOT_SUPPORTED
        },
        {
            name: 'a patient related type the allow mapping does not list',
            expression: `DiagnosticReport?patient:exact=Patient/${UUID_1}`,
            resourceType: 'DiagnosticReport',
            reason: REASON.RESOURCE_TYPE_NOT_SUPPORTED
        },
        {
            name: 'a type whose person link is a query and not a field of the resource',
            expression: `Subscription?patient:exact=Patient/${UUID_1}`,
            resourceType: 'Subscription',
            reason: REASON.RESOURCE_TYPE_NOT_SUPPORTED
        },
        {
            name: 'a type that is not linked to a patient or a person at all',
            expression: `Organization?patient:exact=Patient/${UUID_1}`,
            resourceType: 'Organization',
            reason: REASON.RESOURCE_TYPE_NOT_SUPPORTED
        },
        {
            name: 'a parameter with no value',
            expression: 'QuestionnaireResponse?patient:exact',
            reason: REASON.VALUE_NOT_SUPPORTED
        },
        {
            name: 'a value that is not a uuid',
            expression: 'QuestionnaireResponse?patient:exact=Patient/not-a-uuid',
            reason: REASON.VALUE_NOT_SUPPORTED
        },
        {
            name: 'a source id with no authority, which could name another tenant\'s patient',
            expression: 'QuestionnaireResponse?patient:exact=Patient/12345',
            reason: REASON.VALUE_NOT_SUPPORTED
        },
        {
            name: 'an authority with no id',
            expression: 'QuestionnaireResponse?patient:exact=Patient/|client',
            reason: REASON.VALUE_NOT_SUPPORTED
        },
        {
            name: 'a value without the Patient prefix',
            expression: `QuestionnaireResponse?patient:exact=${UUID_1}`,
            reason: REASON.VALUE_NOT_SUPPORTED
        },
        {
            name: 'a value of another resource type',
            expression: `QuestionnaireResponse?patient:exact=Group/${UUID_1}`,
            reason: REASON.VALUE_NOT_SUPPORTED
        },
        {
            name: 'an empty value in the list',
            expression: `QuestionnaireResponse?patient:exact=Patient/${UUID_1},`,
            reason: REASON.VALUE_NOT_SUPPORTED
        },
        {
            name: 'a malformed percent escape',
            expression: 'QuestionnaireResponse?patient:exact=Patient%2',
            reason: REASON.VALUE_NOT_SUPPORTED
        },
        {
            name: 'a Person reference on the id parameter',
            expression: `Person?_id:exact=Person/${UUID_1}`,
            resourceType: 'Person',
            reason: REASON.VALUE_NOT_SUPPORTED
        },
        {
            name: 'a source id with no authority on the id parameter',
            expression: 'Person?_id:exact=12345',
            resourceType: 'Person',
            reason: REASON.VALUE_NOT_SUPPORTED
        },
        {
            name: 'Observation, which the allow mapping does not list',
            expression: `Observation?patient:exact=Patient/${UUID_1}`,
            resourceType: 'Observation',
            reason: REASON.RESOURCE_TYPE_NOT_SUPPORTED
        }
    ])('rejects $name', ({ expression, language, resourceType = 'QuestionnaireResponse', reason }) => {
        expect(parseWriteFilter({ resourceType, action: actionWith(expression, language) })).toEqual({
            status: STATUS.INVALID,
            reason
        });
    });

    describe('the allow mapping', () => {
        const ID_PARAMETER_ALIAS = 'id';
        const patientFilterManager = new PatientFilterManager();
        const entries = Object.entries(writeFilterParams);
        const fieldOf = (resourceType) =>
            patientFilterManager.getPatientPropertyForResource({ resourceType }) ??
            patientFilterManager.getPersonPropertyForResource({ resourceType });

        test.each(entries)('%s is a type the patient scope checks know a field for', (resourceType) => {
            expect(fieldOf(resourceType)).toBeTruthy();
        });

        test.each(entries.flatMap(([resourceType, params]) => params.map((param) => [resourceType, param])))(
            '%s.%s is a search parameter defined on that field and able to carry a patient',
            (resourceType, param) => {
                const field = fieldOf(resourceType).replace(/\.reference$/, '');
                if (field === 'id' && param === ID_PARAMETER_ALIAS) {
                    return;
                }
                const definition = {
                    ...searchParameterQueries.Resource,
                    ...searchParameterQueries[`${resourceType}`]
                }[`${param}`];

                expect(definition).toBeDefined();
                const fields = [definition.field, ...(definition.fields ?? [])];
                expect(fields.map((one) => one.replace(/\.reference$/, ''))).toContain(field);
                if (field !== 'id') {
                    expect(definition.type).toBe('reference');
                    expect(definition.target).toContain('Patient');
                }
            }
        );
    });

    test('rejects an action with more than one filter extension', () => {
        const extension = actionWith(`QuestionnaireResponse?patient:exact=Patient/${UUID_1}`).extension[0];

        const result = parseWriteFilter({
            resourceType: 'QuestionnaireResponse',
            action: { extension: [extension, extension] }
        });

        expect(result).toEqual({ status: STATUS.INVALID, reason: REASON.MULTIPLE_EXTENSIONS });
    });
});

describe('mergeWriteFilterParses', () => {
    const none = { status: STATUS.NONE };
    const filtered = (...uuids) => ({
        status: STATUS.VALID,
        filter: { field: 'subject.reference', values: new Set(uuids) }
    });

    test.each([
        { name: 'nothing filtered', parses: [none, none], expected: none },
        { name: 'one filter', parses: [filtered(UUID_1)], expected: filtered(UUID_1) },
        { name: 'the same filter twice', parses: [filtered(UUID_1, UUID_2), filtered(UUID_2, UUID_1)], expected: filtered(UUID_1, UUID_2) },
        {
            name: 'an unusable filter and a usable one',
            parses: [filtered(UUID_1), { status: STATUS.INVALID, reason: REASON.MODIFIER_NOT_SUPPORTED }],
            expected: { status: STATUS.INVALID, reason: REASON.MODIFIER_NOT_SUPPORTED }
        },
        {
            name: 'a usable filter after an unusable one',
            parses: [{ status: STATUS.INVALID, reason: REASON.MODIFIER_NOT_SUPPORTED }, filtered(UUID_1)],
            expected: { status: STATUS.INVALID, reason: REASON.MODIFIER_NOT_SUPPORTED }
        },
        {
            name: 'a filtered and an unfiltered letter',
            parses: [filtered(UUID_1), none],
            expected: { status: STATUS.INVALID, reason: REASON.MIXED_FILTERED_AND_UNFILTERED }
        },
        {
            name: 'an unfiltered and a filtered letter',
            parses: [none, filtered(UUID_1)],
            expected: { status: STATUS.INVALID, reason: REASON.MIXED_FILTERED_AND_UNFILTERED }
        },
        {
            name: 'two different filters',
            parses: [filtered(UUID_1), filtered(UUID_2)],
            expected: { status: STATUS.INVALID, reason: REASON.CONFLICTING_FILTERS }
        }
    ])('merges $name', ({ parses, expected }) => {
        expect(parses.reduce((soFar, parse) => mergeWriteFilterParses(soFar, parse), undefined)).toEqual(expected);
    });
});
