'use strict';

const { describe, test, expect } = require('@jest/globals');
const { DATE_FORM } = require('../../../../fhir/dates/dateForm');
const { toDateForm, stringifyDate } = require('../../../../fhir/dates/instantValue');

const sameDate = new Date('2020-01-01T00:00:00.000Z');

describe('toDateForm', () => {
    test.each([
        ['2020-01-01T00:00:00Z', DATE_FORM.STRING, '2020-01-01T00:00:00.000Z'],
        ['2020-01-01T05:30:00+05:30', DATE_FORM.STRING, '2020-01-01T00:00:00.000Z'],
        [new Date('2020-01-01T00:00:00.000Z'), DATE_FORM.STRING, '2020-01-01T00:00:00.000Z'],
        ['bad date', DATE_FORM.STRING, 'bad date'],
        ['bad date', DATE_FORM.DATE, 'bad date'],
        ['2020-01-01T00:00:00.000Z', DATE_FORM.DATE, new Date('2020-01-01T00:00:00.000Z')],
        [sameDate, DATE_FORM.DATE, sameDate],
        [
            ['2020-01-01T00:00:00Z', 'bad date'],
            DATE_FORM.STRING,
            ['2020-01-01T00:00:00.000Z', 'bad date']
        ],
        ['', DATE_FORM.STRING, ''],
        ['', DATE_FORM.DATE, ''],
        [null, DATE_FORM.STRING, null],
        [undefined, DATE_FORM.DATE, undefined]
    ])('toDateForm(%p, %s) returns %p', (input, dateForm, expected) => {
        expect(toDateForm(input, dateForm)).toEqual(expected);
    });

    test('returns the same Date instance in the date form', () => {
        expect(toDateForm(sameDate, DATE_FORM.DATE)).toBe(sameDate);
    });
});

describe('stringifyDate', () => {
    const date = new Date('2020-01-01T00:00:00.000Z');
    const iso = '2020-01-01T00:00:00.000Z';

    test.each([
        ['a Date', date, iso],
        ['every Date in an array of scalars', ['urn:uuid:synthetic', date], ['urn:uuid:synthetic', iso]],
        ['a string as it is', '2021-05', '2021-05'],
        ['an array of objects as it is', [{ issued: date }], [{ issued: date }]]
    ])('returns %s', (name, value, expected) => {
        expect(stringifyDate(value)).toEqual(expected);
    });
});
