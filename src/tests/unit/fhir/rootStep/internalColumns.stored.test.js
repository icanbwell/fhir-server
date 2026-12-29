const { describe, test, expect } = require('@jest/globals');
const {
    withStoredAuthority,
    withStoredUuid,
    assertHasStoredAuthority
} = require('../../../../fhir/rootStep/internalColumns');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { SecurityTagSystem } = require('../../../../utils/securityTagSystem');

const access = (code) => ({ system: SecurityTagSystem.access, code });
const owner = (code) => ({ system: SecurityTagSystem.owner, code });
const authority = (code) => ({ system: SecurityTagSystem.sourceAssigningAuthority, code });

describe('withStoredAuthority', () => {
    test.each([
        ['only an access tag', [access('client-a')], [access('client-a'), owner('client-a'), authority('client-a')], 'client-a'],
        ['an owner tag', [access('client-b'), owner('client-a')], [access('client-b'), owner('client-a'), authority('client-a')], 'client-a'],
        ['every tag', [owner('client-a'), authority('client-c')], [owner('client-a'), authority('client-c')], 'client-c']
    ])('gives a copy of a document stored with %s its authority and leaves the document alone', (_name, security, expected, code) => {
        const stored = { resourceType: 'Observation', id: 'synthetic-1', meta: { versionId: '1', security } };
        const before = structuredClone(stored);

        const copy = withStoredAuthority({ stored });

        expect(copy.meta.security).toEqual(expected);
        expect(copy._sourceAssigningAuthority).toBe(code);
        expect(copy.meta.versionId).toBe('1');
        expect(stored).toEqual(before);
    });

    test.each([[undefined], [{}], [{ security: null }]])('returns a document whose meta is %j as it is', (meta) => {
        const stored = { resourceType: 'Observation', id: 'synthetic-1', meta };

        expect(withStoredAuthority({ stored })).toBe(stored);
    });
});

describe('withStoredUuid', () => {
    test('returns a document that has a _uuid as it is', () => {
        const stored = { resourceType: 'Observation', id: 'synthetic-1', _uuid: 'uuid-1' };

        expect(withStoredUuid(stored)).toBe(stored);
    });

    test('gives a copy the _uuid of its id and tags and leaves the document alone', () => {
        const stored = { resourceType: 'Observation', id: 'synthetic-1', meta: { security: [access('client-a')] } };
        const before = structuredClone(stored);

        expect(withStoredUuid(stored)._uuid).toBe(generateUUIDv5('synthetic-1|client-a'));
        expect(stored).toEqual(before);
    });

    test('throws when no _uuid can be made', () => {
        expect(() => withStoredUuid({ resourceType: 'Observation', id: 'synthetic-1' })).toThrow(
            'sourceAssigningAuthority is null for Observation/synthetic-1'
        );
    });
});

describe('assertHasStoredAuthority', () => {
    const UUID = '5f0b725c-18da-5340-9f67-0da4193211bc';

    test.each([
        ['an access tag', { id: 'synthetic-1', meta: { security: [access('client-a')] } }],
        ['the column only', { id: 'synthetic-1', meta: { security: [] }, _sourceAssigningAuthority: 'client-a' }],
        ['a uuid id and no tags', { id: UUID, meta: { security: [] } }],
        ['no id', { meta: { security: [] } }]
    ])('accepts a document with %s and leaves it alone', (_name, fields) => {
        const stored = { resourceType: 'Observation', ...fields };
        const before = structuredClone(stored);

        expect(() => assertHasStoredAuthority(stored)).not.toThrow();
        expect(stored).toEqual(before);
    });

    test.each([
        ['no tags', { security: [] }],
        ['no meta.security', {}]
    ])('throws for a source id and %s', (_name, meta) => {
        expect(() =>
            assertHasStoredAuthority({ resourceType: 'Observation', id: 'synthetic-1', _uuid: UUID, meta })
        ).toThrow('sourceAssigningAuthority is null for Observation/synthetic-1');
    });
});
