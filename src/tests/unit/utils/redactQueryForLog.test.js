const { describe, test, expect } = require('@jest/globals');
const { redactQueryForLog } = require('../../../utils/redactQueryForLog');

describe('redactQueryForLog', () => {
    test.each([
        ['no query string', '/4_0_0/Patient/abc', '/4_0_0/Patient/abc'],
        ['empty query string', '/4_0_0/Patient?', '/4_0_0/Patient?'],
        [
            'allowlisted values are kept',
            '/4_0_0/Patient?_count=10&_sort=-_lastUpdated',
            '/4_0_0/Patient?_count=10&_sort=-_lastUpdated'
        ],
        [
            'other values are redacted, names kept',
            '/4_0_0/Patient?email=synthetic%40example.com&_count=5',
            '/4_0_0/Patient?email=[redacted]&_count=5'
        ],
        [
            'identifier search',
            '/4_0_0/Person?identifier=urn:synthetic|12345',
            '/4_0_0/Person?identifier=[redacted]'
        ],
        [
            'modifier on a sensitive name',
            '/4_0_0/Patient?name:exact=Synthetic',
            '/4_0_0/Patient?name:exact=[redacted]'
        ],
        [
            'modifier on an allowlisted name',
            '/4_0_0/Patient?_include:iterate=Observation:patient',
            '/4_0_0/Patient?_include:iterate=Observation:patient'
        ],
        [
            'repeated parameter',
            '/4_0_0/Patient?id=a&id=b',
            '/4_0_0/Patient?id=[redacted]&id=[redacted]'
        ],
        [
            'encoded allowlisted name',
            '/4_0_0/Patient?%5Fcount=10&email=x',
            '/4_0_0/Patient?%5Fcount=10&email=[redacted]'
        ],
        [
            'empty value on a sensitive name',
            '/4_0_0/Patient?email=',
            '/4_0_0/Patient?email=[redacted]'
        ],
        [
            'undecodable name',
            '/4_0_0/Patient?%E0%A4%A=x',
            '/4_0_0/Patient?[redacted-name]=[redacted]'
        ],
        [
            'mixed-case name is not the allowlisted one',
            '/4_0_0/Patient?_COUNT=5',
            '/4_0_0/Patient?_COUNT=[redacted]'
        ],
        [
            'date with a prefix and time',
            '/4_0_0/Patient?_lastUpdated=ge2020-01-01T10:00:00Z',
            '/4_0_0/Patient?_lastUpdated=ge2020-01-01T10:00:00Z'
        ],
        [
            'format with an encoded slash',
            '/4_0_0/Patient?_format=application%2Ffhir%2Bjson',
            '/4_0_0/Patient?_format=application%2Ffhir%2Bjson'
        ]
    ])('%s', (_name, input, expected) => {
        expect(redactQueryForLog(input)).toBe(expected);
    });

    // values that smuggle another parameter or free text through an allowlisted name
    test.each([
        ['semicolon separator', '/x?_count=1;email=a@b.c', '/x?_count=[redacted]'],
        ['encoded ampersand', '/x?_format=json%26email=a', '/x?_format=[redacted]'],
        ['encoded ampersand and equals', '/x?_include=x%26email%3Dfoo', '/x?_include=[redacted]'],
        ['email as sort value', '/x?_sort=jane.doe@example.com', '/x?_sort=[redacted]'],
        [
            'email in a date',
            '/x?_lastUpdated=ge2020-jane.doe@example.com',
            '/x?_lastUpdated=[redacted]'
        ],
        ['non-numeric count', '/x?_count=abc', '/x?_count=[redacted]'],
        ['unknown summary value', '/x?_summary=jane', '/x?_summary=[redacted]'],
        ['text in elements', '/x?_elements=jane doe', '/x?_elements=[redacted]']
    ])('redacts an allowlisted name with a bad value: %s', (_name, input, expected) => {
        const result = redactQueryForLog(input);
        expect(result).toBe(expected);
        expect(result).not.toContain('@');
    });

    // names and valueless pairs that carry PHI
    test.each([
        ['email as a valueless pair', '/x?jane.doe%40example.com', '/x?[redacted]'],
        [
            'email as a name with a value',
            '/x?jane.doe%40example.com=1',
            '/x?[redacted-name]=[redacted]'
        ],
        ['resource reference as a name', '/x?Patient%2Fabc123=y', '/x?[redacted-name]=[redacted]'],
        ['encoded equals hides a value', '/x?_count%3Dsecret', '/x?[redacted]'],
        ['encoded equals with an email', '/x?email%3Djane%40example.com', '/x?[redacted]'],
        ['overlong name', `/x?${'a'.repeat(200)}=secret`, '/x?[redacted-name]=[redacted]'],
        ['empty name', '/x?=abc', '/x?[redacted-name]=[redacted]']
    ])('redacts PHI-shaped names: %s', (_name, input, expected) => {
        const result = redactQueryForLog(input);
        expect(result).toBe(expected);
        expect(result).not.toMatch(/jane|secret|abc123|example\.com/);
    });

    test.each([
        [
            'a stray fragment of a split value',
            '/x?name=Smith&John',
            '/x?name=[redacted]&[redacted]'
        ],
        ['an unknown valueless flag', '/x?flag&email=x', '/x?[redacted]&email=[redacted]'],
        ['an allowlisted valueless name', '/x?_summary&email=x', '/x?_summary&email=[redacted]']
    ])('valueless pairs: %s', (_name, input, expected) => {
        expect(redactQueryForLog(input)).toBe(expected);
    });

    test.each([[undefined], [null]])('returns %s unchanged', (input) => {
        expect(redactQueryForLog(input)).toBe(input);
    });
});
