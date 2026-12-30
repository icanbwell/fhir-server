const { describe, test, expect } = require('@jest/globals');
const vm = require('vm');
const deepcopy = require('deepcopy');
const { ObjectId } = require('mongodb');
const { copyDocument } = require('../../../utils/copyDocument');

const observation = {
    resourceType: 'Observation',
    id: 'o1',
    _uuid: 'b1a0c1d2-0000-5000-8000-000000000001',
    _access: { client: 1 },
    meta: {
        versionId: '1',
        lastUpdated: new Date('2021-01-01T00:00:00.000Z'),
        security: [
            { system: 'https://www.icanbwell.com/owner', code: 'client' },
            { system: 'https://www.icanbwell.com/access', code: 'client' }
        ]
    },
    code: { coding: [{ system: 'http://loinc.org', code: 'c1' }] },
    subject: { reference: 'Patient/p1', _sourceId: 'Patient/p1' },
    component: [{ valueQuantity: { value: 0 } }, { valueBoolean: false }, { valueString: '' }]
};
const group = {
    resourceType: 'Group',
    actual: true,
    member: [{ entity: { reference: 'Patient/p1' }, inactive: false }, { entity: { reference: 'Patient/p2' } }]
};
const binary = {
    resourceType: 'Binary',
    contentType: 'text/plain',
    data: 'c3ludGhldGlj',
    _blobMeta: { hash: 'h', lastUpdated: new Date('2021-01-01T00:00:00.000Z') }
};

const objectsIn = (value) =>
    value !== null && typeof value === 'object'
        ? [value, ...Object.values(value).flatMap(objectsIn)]
        : [];

describe('copyDocument', () => {
    test.each([
        ['an Observation', observation],
        ['a Group', group],
        ['a Binary with a blob pointer', binary],
        ['an array of documents', [observation, group]],
        ['an undefined value', { a: undefined, b: null }],
        ['an array with null and undefined', [null, undefined, 1]],
        ['an empty object and an empty array', { a: {}, b: [] }]
    ])('gives the same result as deepcopy for %s, and shares no object with it', (_name, value) => {
        const copy = copyDocument(value);

        expect(copy).toStrictEqual(deepcopy(value));
        const originals = new Set(objectsIn(value));
        expect(objectsIn(copy).filter((object) => originals.has(object))).toEqual([]);
    });

    test.each([
        ['a string', 'a'],
        ['zero', 0],
        ['false', false],
        ['null', null],
        ['undefined', undefined]
    ])('returns %s as it is', (_name, value) => {
        expect(copyDocument(value)).toBe(value);
    });

    test('keeps the order of the keys', () => {
        expect(Object.keys(copyDocument({ b: 1, a: 2, c: 3 }))).toEqual(['b', 'a', 'c']);
    });

    test.each([
        ['a valid date', new Date('2021-01-01T00:00:00.000Z'), 1609459200000],
        ['an invalid date', new Date('x'), NaN],
        ['a date of another realm', vm.runInNewContext('new Date(5)'), 5]
    ])('copies %s to a new Date', (_name, value, time) => {
        const copy = copyDocument({ value }).value;

        expect(copy).toBeInstanceOf(Date);
        expect(copy).not.toBe(value);
        expect(copy.getTime()).toBe(time);
    });

    test('copies a plain object of another realm', () => {
        const value = vm.runInNewContext('({ a: [{ b: 1 }] })');

        const copy = copyDocument(value);
        copy.a[0].b = 2;

        expect(value.a[0].b).toBe(1);
        expect(copy).toEqual({ a: [{ b: 2 }] });
    });

    test('keeps an ObjectId', () => {
        const _id = new ObjectId();

        expect(copyDocument({ _id })._id).toBe(_id);
    });

    test('copies a plain object that has a _bsontype key', () => {
        const value = { a: { _bsontype: 'ObjectId', b: [1] } };

        const copy = copyDocument(value);

        expect(copy).toEqual(value);
        expect(copy.a).not.toBe(value.a);
        expect(copy.a.b).not.toBe(value.a.b);
    });

    test('gives an object that is used twice two separate copies', () => {
        const shared = { code: 'a' };

        const copy = copyDocument({ first: shared, second: shared });
        copy.first.code = 'b';

        expect(copy.second.code).toBe('a');
    });

    test('keeps a key named __proto__ as an ordinary key', () => {
        const copy = copyDocument(JSON.parse('{"__proto__":{"admin":true}}'));

        expect(Object.keys(copy)).toEqual(['__proto__']);
        expect(copy.admin).toBeUndefined();
        expect(JSON.stringify(copy)).toBe('{"__proto__":{"admin":true}}');
    });

    test('copies a Buffer', () => {
        const value = Buffer.from('a');

        const copy = copyDocument({ value }).value;

        expect(copy).not.toBe(value);
        expect(Buffer.compare(copy, value)).toBe(0);
    });
});
