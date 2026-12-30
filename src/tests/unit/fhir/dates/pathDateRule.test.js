'use strict';

const { describe, test, expect } = require('@jest/globals');
const { DATE_FORM } = require('../../../../fhir/dates/dateForm');
const { convertListedDates, convertInstantNamed } = require('../../../../fhir/dates/pathDateRule');

const ISO = '2020-01-01T00:00:00Z';
const CANONICAL_ISO = '2020-01-01T00:00:00.000Z';
const AS_DATE = new Date(ISO);

/**
 * Builds a resource holding the value at every listed path of the type
 * @param {string} resourceType
 * @param {function(*): Object} fieldsWith
 * @param {*} value
 * @returns {Object}
 */
const resourceWith = (resourceType, fieldsWith, value) => ({ resourceType, ...fieldsWith(value) });

const LISTED_FIELDS = [
    ['Appointment', (v) => ({ start: v, end: v })],
    ['AppointmentResponse', (v) => ({ start: v, end: v })],
    ['AuditEvent', (v) => ({ recorded: v })],
    [
        'Bundle',
        (v) => ({
            timestamp: v,
            signature: { when: v },
            entry: [{ request: { ifModifiedSince: v } }, { response: { lastModified: v } }]
        })
    ],
    ['DeviceMetric', (v) => ({ calibration: [{ time: v }, { time: v }] })],
    ['DiagnosticReport', (v) => ({ issued: v })],
    ['DocumentReference', (v) => ({ date: v })],
    ['Media', (v) => ({ issued: v })],
    ['Observation', (v) => ({ issued: v })],
    ['Provenance', (v) => ({ recorded: v, signature: [{ when: v }] })],
    ['Slot', (v) => ({ start: v, end: v })],
    ['Subscription', (v) => ({ end: v })],
    ['SubscriptionStatus', (v) => ({ notificationEvent: [{ timestamp: v }] })],
    ['Substance', (v) => ({ instance: [{ expiry: v }] })],
    ['Patient', (v) => ({ meta: { lastUpdated: v } })]
];

describe('convertListedDates', () => {
    test.each(LISTED_FIELDS)('turns the listed fields of %s into Dates', (type, fieldsWith) => {
        const resource = resourceWith(type, fieldsWith, ISO);

        convertListedDates({ resource, dateForm: DATE_FORM.DATE });

        expect(resource).toEqual(resourceWith(type, fieldsWith, AS_DATE));
    });

    test.each(LISTED_FIELDS)('turns the listed fields of %s into ISO strings', (type, fieldsWith) => {
        const resource = resourceWith(type, fieldsWith, ISO);

        convertListedDates({ resource, dateForm: DATE_FORM.STRING });

        expect(resource).toEqual(resourceWith(type, fieldsWith, CANONICAL_ISO));
    });

    test('keeps a root meta.lastUpdated Date in the string form', () => {
        const resource = { resourceType: 'Observation', issued: AS_DATE, meta: { lastUpdated: AS_DATE } };

        convertListedDates({ resource, dateForm: DATE_FORM.STRING });

        expect(resource.issued).toBe(CANONICAL_ISO);
        expect(resource.meta.lastUpdated).toBe(AS_DATE);
    });

    test.each([
        ['a field of a type with no list', { resourceType: 'Patient', birthDate: '2020-01-01' }],
        ['a contained resource', { resourceType: 'Patient', contained: [{ resourceType: 'Observation', issued: ISO }] }],
        ['a listed field that is absent', { resourceType: 'Substance', instance: [{}] }],
        ['a null on the way to a listed field', { resourceType: 'Bundle', entry: [null, { request: null }] }],
        ['an array in a listed scalar field', { resourceType: 'Slot', start: [ISO] }],
        ['an unparseable value', { resourceType: 'Observation', issued: 'bad date' }]
    ])('leaves %s as it is', (name, resource) => {
        const expected = structuredClone(resource);

        convertListedDates({ resource, dateForm: DATE_FORM.DATE });

        expect(resource).toEqual(expected);
    });
});

describe('convertInstantNamed', () => {
    test.each([
        ['effectiveInstant', ISO, AS_DATE],
        ['valueInstant', 'bad date', 'bad date'],
        ['instantiates', ['PlanDefinition/1'], ['PlanDefinition/1']],
        ['instantiatesUri', 'urn:oid:1.2.3', 'urn:oid:1.2.3'],
        ['instantiatesCanonical', { reference: 'PlanDefinition/1' }, { reference: 'PlanDefinition/1' }],
        ['issued', ISO, ISO]
    ])('gives the value of %s in the date form when it is an instant', (propertyName, value, expected) => {
        expect(convertInstantNamed(propertyName, value, DATE_FORM.DATE)).toEqual(expected);
    });
});
