const { describe, test, expect } = require('@jest/globals');
const { enrichReference } = require('../../../utils/referenceEnricher');
const { generateUUIDv5 } = require('../../../utils/uid.util');
const { IdentifierSystem } = require('../../../utils/identifierSystem');
const { SecurityTagSystem } = require('../../../utils/securityTagSystem');

const AUTHORITY = 'authorityA';
const UUID = '5b8f2c9e-1d3a-4c6b-9f0e-7a2d4e6b8c10';

describe('enrichReference', () => {
    test.each([
        {
            name: 'a typed reference gets the resource authority',
            reference: { reference: 'Patient/123' },
            expected: {
                _uuid: `Patient/${generateUUIDv5(`123|${AUTHORITY}`)}`,
                _sourceId: 'Patient/123',
                _sourceAssigningAuthority: AUTHORITY
            }
        },
        {
            name: 'a bare id has no type prefix',
            reference: { reference: '123' },
            expected: {
                _uuid: generateUUIDv5(`123|${AUTHORITY}`),
                _sourceId: '123',
                _sourceAssigningAuthority: AUTHORITY
            }
        },
        {
            name: 'a uuid id is kept as the uuid',
            reference: { reference: `Patient/${UUID}` },
            expected: {
                _uuid: `Patient/${UUID}`,
                _sourceId: `Patient/${UUID}`,
                _sourceAssigningAuthority: AUTHORITY
            }
        },
        {
            name: 'id|authority overrides the resource authority',
            reference: { reference: 'Patient/123|authorityB' },
            expected: {
                _uuid: `Patient/${generateUUIDv5('123|authorityB')}`,
                _sourceId: 'Patient/123',
                _sourceAssigningAuthority: 'authorityB'
            }
        },
        {
            name: 'a reference with its own authority keeps it',
            reference: { reference: 'Patient/123', _sourceAssigningAuthority: 'authorityC' },
            expected: {
                _uuid: `Patient/${generateUUIDv5('123|authorityC')}`,
                _sourceId: 'Patient/123',
                _sourceAssigningAuthority: 'authorityC'
            }
        }
    ])('$name', ({ reference, expected }) => {
        const result = enrichReference({ reference, sourceAssigningAuthority: AUTHORITY });

        expect(result).toBe(reference);
        expect(result._uuid).toBe(expected._uuid);
        expect(result._sourceId).toBe(expected._sourceId);
        expect(result._sourceAssigningAuthority).toBe(expected._sourceAssigningAuthority);
    });

    test.each([
        {
            name: 'removes the extension when only enrichment extensions are present',
            extension: [
                { url: IdentifierSystem.uuid, valueString: 'x' },
                { url: IdentifierSystem.sourceId, valueString: 'y' },
                { url: SecurityTagSystem.sourceAssigningAuthority, valueString: 'z' }
            ],
            expected: undefined
        },
        {
            name: 'keeps an extension that is not an enrichment extension',
            extension: [
                { url: IdentifierSystem.uuid, valueString: 'x' },
                { url: 'https://example.org/other', valueString: 'keep' }
            ],
            expected: [{ url: 'https://example.org/other', valueString: 'keep' }]
        }
    ])('$name', ({ extension, expected }) => {
        const result = enrichReference({
            reference: { reference: 'Patient/123', extension },
            sourceAssigningAuthority: AUTHORITY
        });

        expect(result.extension).toEqual(expected);
    });

    test('a reference with no reference string is returned unchanged', () => {
        const reference = { display: 'Some display' };

        const result = enrichReference({ reference, sourceAssigningAuthority: AUTHORITY });

        expect(result).toEqual({ display: 'Some display' });
    });

    test('throws when the source assigning authority is missing', () => {
        expect(() => enrichReference({ reference: { reference: 'Patient/123' } })).toThrow(
            'sourceAssigningAuthority is null'
        );
    });
});
