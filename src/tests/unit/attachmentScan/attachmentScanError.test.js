const { describe, test, expect, jest } = require('@jest/globals');
const httpContext = require('express-http-context');
const { AttachmentScanError, ATTACHMENT_SCAN_CODES, responseHeadersForError } = require('../../../attachmentScan/attachmentScanError');

describe('AttachmentScanError', () => {
    test.each([
        ['infected', 422, 'invalid', 'MALWARE_DETECTED'],
        ['unsupported', 422, 'invalid', 'ATTACHMENT_UNSCANNABLE'],
        ['too_large', 413, 'too-long', 'ATTACHMENT_TOO_LARGE'],
        ['invalid', 400, 'invalid', 'ATTACHMENT_INVALID'],
        ['unavailable', 503, 'transient', 'SCANNER_UNAVAILABLE'],
        ['timeout', 504, 'timeout', 'SCAN_TIMEOUT']
    ])('fromOutcome(%s) gives status %i, issue type %s and code %s', (outcome, status, issueType, code) => {
        const error = AttachmentScanError.fromOutcome(outcome);

        expect(error.statusCode).toBe(status);
        expect(error.issue).toHaveLength(1);
        expect(error.issue[0].severity).toBe('error');
        expect(error.issue[0].code).toBe(issueType);
        expect(error.issue[0].details.coding).toEqual([
            { system: 'urn:bwell:attachment-scan', code }
        ]);
        expect(Object.values(ATTACHMENT_SCAN_CODES)).toContain(code);
    });

    test('fromOutcome carries Retry-After as a response header', () => {
        const error = AttachmentScanError.fromOutcome('unavailable', { retryAfterSeconds: 5 });

        expect(error.headers).toEqual({ 'Retry-After': '5' });
    });

    test('fromOutcome has no headers without a retry delay', () => {
        expect(AttachmentScanError.fromOutcome('unavailable').headers).toEqual({});
    });

    test('an unknown outcome is treated as scanner unavailable', () => {
        const error = AttachmentScanError.fromOutcome('something-new');

        expect(error.statusCode).toBe(503);
        expect(error.issue[0].details.coding[0].code).toBe('SCANNER_UNAVAILABLE');
    });

    test('the message is fixed text and never echoes input', () => {
        const error = AttachmentScanError.fromOutcome('infected');

        expect(error.message).toBe('The attachment was rejected because it contains malware');
        expect(JSON.stringify(error.issue)).not.toMatch(/base64|data:/i);
    });

    test('creating the error does not touch the request context', () => {
        const set = jest.spyOn(httpContext, 'set');

        AttachmentScanError.fromOutcome('infected');

        expect(set).not.toHaveBeenCalled();
        set.mockRestore();
    });
});

describe('responseHeadersForError', () => {
    test.each([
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
