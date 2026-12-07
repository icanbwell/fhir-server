const { describe, test, expect } = require('@jest/globals');
const { getAuthTokenLogMetadata } = require('../../../utils/authTokenLogMetadata');

const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const makeToken = (header, payload) => `${b64(header)}.${b64(payload)}.synthetic-signature`;

describe('getAuthTokenLogMetadata', () => {
    test.each([
        ['undefined header', undefined],
        ['empty header', '']
    ])('returns undefined for %s', (_name, header) => {
        expect(getAuthTokenLogMetadata(header)).toBeUndefined();
    });

    test.each([
        ['cid', { cid: 'c1' }],
        ['client_id', { client_id: 'c1' }],
        ['azp', { azp: 'c1' }]
    ])('reads the client id from %s', (_name, claim) => {
        const result = getAuthTokenLogMetadata(`Bearer ${makeToken({ kid: 'k' }, { iss: 'i', ...claim })}`);
        expect(result.clientId).toBe('c1');
    });

    test('keeps array audiences and drops unlisted claims', () => {
        const result = getAuthTokenLogMetadata(
            `Bearer ${makeToken({ kid: 'k', alg: 'RS256' }, { iss: 'i', aud: ['a1', 'a2'], exp: 5, sub: 's', email: 'e' })}`
        );
        expect(result).toEqual({ scheme: 'Bearer', iss: 'i', aud: ['a1', 'a2'], exp: 5, kid: 'k' });
    });

    test.each([
        ['not a jwt', 'Bearer not-a-jwt'],
        ['scheme only', 'Bearer'],
        ['non-json segments', 'Bearer !!!.@@@.sig'],
        ['array payload', `Bearer ${b64({ kid: 'k' })}.${b64(['x'])}.sig`]
    ])('marks %s as malformed without echoing the value', (_name, header) => {
        const result = getAuthTokenLogMetadata(header);
        expect(result.malformed).toBe(true);
        expect(JSON.stringify(result)).not.toContain('not-a-jwt');
    });

    test('truncates oversized claim values', () => {
        const result = getAuthTokenLogMetadata(`Bearer ${makeToken({ kid: 'k' }, { iss: 'x'.repeat(5000) })}`);
        expect(result.iss).toHaveLength(256);
    });
});
