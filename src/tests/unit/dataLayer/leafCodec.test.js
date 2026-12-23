const { describe, test, expect } = require('@jest/globals');
const { canonicalStringify, codecFor, JSON_LEAF_CODEC, STRING_LEAF_CODEC } = require('../../../dataLayer/leafCodec');
const { computeContentHashAsync } = require('../../../utils/contentHash');

describe('leafCodec', () => {
    test.each([
        ['a nested section', [{ title: 'a', entry: [{ reference: 'Condition/1' }], text: { status: 'generated', div: '<p>é</p>' } }]],
        ['unicode', [{ title: 'données 🩺' }]],
        ['an empty array', []]
    ])('JSON codec round-trips %s', (_name, value) => {
        expect(JSON_LEAF_CODEC.deserialize(JSON_LEAF_CODEC.serialize(value))).toStrictEqual(value);
    });

    test('the same content hashes the same whatever the key order', async () => {
        const a = [{ title: 't', code: { text: 'x', coding: [{ code: '1', system: 's' }] } }];
        const b = [{ code: { coding: [{ system: 's', code: '1' }], text: 'x' }, title: 't' }];
        expect(canonicalStringify(a)).toBe(canonicalStringify(b));
        expect(await computeContentHashAsync(canonicalStringify(a))).toBe(await computeContentHashAsync(canonicalStringify(b)));
    });

    test('null leaves and an own __proto__ key are kept as data and hash by content', () => {
        const withProto = JSON.parse('[{"__proto__":{"x":1},"a":null}]');
        const text = canonicalStringify(withProto);
        expect(text).toBe('[{"__proto__":{"x":1},"a":null}]');
        expect(JSON_LEAF_CODEC.deserialize(text)).toStrictEqual(withProto);
    });

    test('a large section round-trips', () => {
        const large = Array.from({ length: 5000 }, (_, i) => ({ title: `t${i}`, text: { div: 'x'.repeat(100) } }));
        expect(JSON_LEAF_CODEC.deserialize(JSON_LEAF_CODEC.serialize(large))).toStrictEqual(large);
    });

    test('array order is kept', () => {
        expect(canonicalStringify([{ b: 1 }, { a: 2 }])).toBe('[{"b":1},{"a":2}]');
    });

    test.each([
        ['Composition', '/section', 'json', true],
        ['Binary', '/data', 'string', false],
        ['DocumentReference', '/content/[]/attachment/data', 'string', false]
    ])('%s %s uses the %s codec', (resourceType, dataPath, kind, sticky) => {
        const codec = codecFor(resourceType, dataPath);
        expect(codec.kind).toBe(kind);
        expect(codec.sticky).toBe(sticky);
        expect(codec === STRING_LEAF_CODEC || codec === JSON_LEAF_CODEC).toBe(true);
    });
});
