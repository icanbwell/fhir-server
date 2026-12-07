const { describe, test, expect } = require('@jest/globals');
const { redactQueryForLog } = require('../../../utils/redactQueryForLog');

describe('redactQueryForLog', () => {
    test.each([
        ['no query string', '/4_0_0/Patient/abc', '/4_0_0/Patient/abc'],
        ['empty query string', '/4_0_0/Patient?', '/4_0_0/Patient?'],
        ['allowlisted values are kept', '/4_0_0/Patient?_count=10&_sort=-_lastUpdated', '/4_0_0/Patient?_count=10&_sort=-_lastUpdated'],
        ['other values are redacted, names kept', '/4_0_0/Patient?email=synthetic%40example.com&_count=5', '/4_0_0/Patient?email=[redacted]&_count=5'],
        ['identifier search', '/4_0_0/Person?identifier=urn:synthetic|12345', '/4_0_0/Person?identifier=[redacted]'],
        ['modifier on a sensitive name', '/4_0_0/Patient?name:exact=Synthetic', '/4_0_0/Patient?name:exact=[redacted]'],
        ['modifier on an allowlisted name', '/4_0_0/Patient?_include:iterate=x', '/4_0_0/Patient?_include:iterate=x'],
        ['repeated parameter', '/4_0_0/Patient?id=a&id=b', '/4_0_0/Patient?id=[redacted]&id=[redacted]'],
        ['encoded parameter name', '/4_0_0/Patient?%5Fcount=10&email=x', '/4_0_0/Patient?%5Fcount=10&email=[redacted]'],
        ['parameter without a value', '/4_0_0/Patient?flag&email=x', '/4_0_0/Patient?flag&email=[redacted]'],
        ['empty value on a sensitive name', '/4_0_0/Patient?email=', '/4_0_0/Patient?email=[redacted]'],
        ['undecodable name is not allowlisted', '/4_0_0/Patient?%E0%A4%A=x', '/4_0_0/Patient?%E0%A4%A=[redacted]']
    ])('%s', (_name, input, expected) => {
        expect(redactQueryForLog(input)).toBe(expected);
    });

    test('truncates a very long parameter name', () => {
        const result = redactQueryForLog(`/x?${'a'.repeat(500)}=secret`);
        expect(result).toBe(`/x?${'a'.repeat(100)}=[redacted]`);
        expect(result).not.toContain('secret');
    });

    test.each([[undefined], [null]])('returns %s unchanged', (input) => {
        expect(redactQueryForLog(input)).toBe(input);
    });
});
