const { describe, test, expect } = require('@jest/globals');
const { responseHeadersForError } = require('../../../utils/responseHeadersForError');
const { AttachmentScanError } = require('../../../attachmentScan/attachmentScanError');

describe('responseHeadersForError', () => {
    test.each([
        ['an attachment scan error', AttachmentScanError.fromOutcome('unavailable', { retryAfterSeconds: 3 }), { 'Retry-After': '3' }],
        ['a 503 with retry seconds', Object.assign(new Error('x'), { statusCode: 503, retryAfterSeconds: 5 }), { 'Retry-After': '5' }],
        ['a 503 without retry seconds', Object.assign(new Error('x'), { statusCode: 503 }), {}],
        ['a 503 with negative retry seconds', Object.assign(new Error('x'), { statusCode: 503, retryAfterSeconds: -1 }), {}],
        ['a 503 with fractional retry seconds', Object.assign(new Error('x'), { statusCode: 503, retryAfterSeconds: 1.5 }), {}],
        ['a 500 with retry seconds', Object.assign(new Error('x'), { statusCode: 500, retryAfterSeconds: 5 }), {}],
        ['a plain error', new Error('x'), {}]
    ])('%s', (_name, error, expected) => {
        expect(responseHeadersForError(error)).toStrictEqual(expected);
    });
});
