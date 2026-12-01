const { describe, test, expect, beforeEach, afterEach, jest } = require('@jest/globals');

jest.mock('../../../operations/common/logging', () => ({
    logInfo: jest.fn(),
    logWarn: jest.fn(),
    logError: jest.fn(),
    logDebug: jest.fn()
}));

const crypto = require('crypto');
const { DocumentScannerClient } = require('../../../attachmentScan/documentScannerClient');
const { FakeScannerServer } = require('./fakeScannerServer');
const logging = require('../../../operations/common/logging');

const BYTES = Buffer.from('synthetic attachment bytes');
const SHA256 = crypto.createHash('sha256').update(BYTES).digest('hex');
const TOKEN = 'caller-token-abc.def.ghi';

const outcomeBody = (overrides = {}) => ({
    scanId: 'scan-1', status: 'clean', sha256: SHA256, objectVersionId: 'v1', clean: true, ...overrides
});

describe('DocumentScannerClient', () => {
    let server;
    let baseUrl;
    let respond;

    const buildClient = (overrides = {}) => new DocumentScannerClient({
        config: { url: baseUrl, timeoutMs: 2000, ...overrides }
    });
    const scanAsync = (client) => client.scanAsync({
        bytes: BYTES, sha256: SHA256, requestId: 'req-1', traceparent: '00-abc-def-01', authorization: `Bearer ${TOKEN}`
    });

    beforeEach(async () => {
        respond = () => ({ status: 201, body: outcomeBody() });
        server = new FakeScannerServer((request) => respond(request));
        baseUrl = await server.startAsync();
    });
    afterEach(async () => {
        await server.stopAsync();
        jest.restoreAllMocks();
    });

    test('posts the raw bytes with the scanner headers and the caller token', async () => {
        const result = await scanAsync(buildClient());

        expect(server.requests).toHaveLength(1);
        const [request] = server.requests;
        expect(request.method).toBe('POST');
        expect(request.url).toBe('/v1/scans');
        expect(request.body.equals(BYTES)).toBe(true);
        expect(request.headers['content-type']).toBe('application/octet-stream');
        expect(request.headers['content-length']).toBe(String(BYTES.length));
        expect(request.headers['x-content-sha256']).toBe(SHA256);
        expect(request.headers.traceparent).toBe('00-abc-def-01');
        expect(request.headers.authorization).toBe(`Bearer ${TOKEN}`);
        expect(result).toMatchObject({ outcome: 'clean', status: 'clean', scanId: 'scan-1', signal: 'success' });
    });

    test.each([
        ['infected', { status: 'infected', clean: false }, 'infected', 'success'],
        ['unsupported', { status: 'unsupported', clean: false }, 'unsupported', 'success'],
        ['failed', { status: 'failed', clean: false }, 'unavailable', 'neutral'],
        ['access_denied', { status: 'access_denied', clean: false }, 'unavailable', 'neutral'],
        ['an unknown status', { status: 'quantum', clean: false }, 'unavailable', 'neutral'],
        ['clean true with status infected', { status: 'infected', clean: true }, 'unavailable', 'neutral'],
        ['status clean with clean false', { status: 'clean', clean: false }, 'unavailable', 'neutral'],
        ['a sha256 that differs from the one sent', { sha256: 'f'.repeat(64) }, 'unavailable', 'neutral']
    ])('a 201 with %s gives outcome %s and breaker signal %s', async (_name, overrides, expected, signal) => {
        respond = () => ({ status: 201, body: outcomeBody(overrides) });

        const result = await scanAsync(buildClient());

        expect(result.outcome).toBe(expected);
        expect(result.signal).toBe(signal);
    });

    test.each([
        ['an unparseable body', { status: 201, rawBody: 'not json' }],
        ['an empty body', { status: 201, rawBody: '' }],
        ['a body with no status', { status: 201, body: { clean: true } }],
        ['a non-201 2xx', { status: 200, body: outcomeBody() }]
    ])('%s gives unavailable', async (_name, reply) => {
        respond = () => reply;

        expect((await scanAsync(buildClient())).outcome).toBe('unavailable');
    });

    test.each([
        [413, 'too_large', 'neutral'],
        [400, 'unavailable', 'neutral'],
        [401, 'unavailable', 'neutral'],
        [403, 'unavailable', 'neutral'],
        [408, 'unavailable', 'failure'],
        [409, 'unavailable', 'neutral'],
        [411, 'unavailable', 'neutral'],
        [500, 'unavailable', 'failure'],
        [503, 'unavailable', 'failure'],
        [504, 'timeout', 'failure']
    ])('a scanner %i gives outcome %s with breaker signal %s', async (status, outcome, signal) => {
        respond = () => ({ status, body: { resourceType: 'OperationOutcome', issue: [] } });

        const result = await scanAsync(buildClient());

        expect(result.outcome).toBe(outcome);
        expect(result.signal).toBe(signal);
    });

    test.each([
        ['an unexpected status', () => ({ status: 503, body: {} }), 'unexpected_status'],
        ['a 504', () => ({ status: 504, body: {} }), 'timeout'],
        ['a 429', () => ({ status: 429, body: {} }), 'scanner_busy'],
        ['an unknown status in the body', () => ({ status: 201, body: { status: 'quantum', clean: false } }), 'unknown_verdict'],
        ['a body that is not JSON', () => ({ status: 201, body: 'not json' }), 'unusable_body']
    ])('%s carries the reason %s so an outage can be told from a bad verdict', async (_name, build, reason) => {
        respond = build;

        const result = await scanAsync(buildClient());

        expect(result.reason).toBe(reason);
    });

    test('a redirect is not followed, so the caller token goes nowhere else', async () => {
        respond = ({ headers }) => (headers.authorization
            ? { status: 302, headers: { Location: `${baseUrl}/elsewhere` }, body: {} }
            : { status: 201, body: outcomeBody() });

        const result = await scanAsync(buildClient());

        expect(result.outcome).toBe('unavailable');
        expect(server.requests).toHaveLength(1);
    });

    test('a 429 is unavailable with its Retry-After and does not count against the breaker', async () => {
        respond = () => ({ status: 429, headers: { 'Retry-After': '5' }, body: {} });

        const result = await scanAsync(buildClient());

        expect(result).toMatchObject({ outcome: 'unavailable', retryAfterSeconds: 5, signal: 'neutral' });
    });

    test('a slow scanner gives a timeout and counts against the breaker', async () => {
        respond = () => ({ status: 201, body: outcomeBody(), delayMs: 600 });

        const result = await scanAsync(buildClient({ timeoutMs: 100 }));

        expect(result).toMatchObject({ outcome: 'timeout', signal: 'failure' });
    });

    test('a refused connection gives unavailable and counts against the breaker', async () => {
        await server.stopAsync();
        server = new FakeScannerServer(() => ({}));

        const result = await scanAsync(buildClient());

        expect(result).toMatchObject({ outcome: 'unavailable', signal: 'failure' });
    });

    test('the caller token never appears in any log call', async () => {
        respond = () => ({ status: 403, body: {} });

        await scanAsync(buildClient());

        const calls = ['logInfo', 'logWarn', 'logError', 'logDebug'].flatMap((name) => logging[name].mock.calls);
        expect(calls.length).toBeGreaterThan(0); // the 403 is logged, so this proves the check can fail
        expect(JSON.stringify(calls)).not.toContain(TOKEN);
    });

    test.each([
        ['zero', 0],
        ['negative', -5],
        ['not a number', Number.NaN]
    ])('a timeout that is %s is a neutral timeout and makes no call', async (_name, timeoutMs) => {
        const client = buildClient();

        const result = await client.scanAsync({
            bytes: BYTES, sha256: SHA256, requestId: 'req-1', authorization: `Bearer ${TOKEN}`, timeoutMs
        });

        expect(result).toEqual({ outcome: 'timeout', signal: 'neutral', reason: 'budget_exhausted' });
        expect(server.requests ?? []).toHaveLength(0);
    });

    test.each([
        ['a huge value is capped', '999999', 3600],
        ['a negative value is dropped', '-4', undefined],
        ['text is dropped', 'soon', undefined]
    ])('Retry-After: %s', async (_name, header, expected) => {
        respond = () => ({ status: 429, headers: { 'Retry-After': header }, body: {} });

        const result = await scanAsync(buildClient());

        expect(result.retryAfterSeconds).toBe(expected);
    });
});
