const { describe, test, expect, beforeEach, afterEach, jest } = require('@jest/globals');

jest.mock('../../../operations/common/logging', () => ({
    logInfo: jest.fn(),
    logWarn: jest.fn(),
    logError: jest.fn(),
    logDebug: jest.fn()
}));

const crypto = require('crypto');
const httpContext = require('express-http-context');
const { ConfigManager } = require('../../../utils/configManager');
const { AttachmentScanManager } = require('../../../attachmentScan/attachmentScanManager');
const { AttachmentScanError } = require('../../../attachmentScan/attachmentScanError');
const { FakeAttachmentScanner } = require('../../integration/fakeAttachmentScanner');
const metrics = require('../../../utils/metrics');
const logging = require('../../../operations/common/logging');

const ENV_KEYS = [
    'ATTACHMENT_SCAN_MODE', 'ATTACHMENT_SCAN_SCOPE', 'ATTACHMENT_SCAN_URL', 'ATTACHMENT_SCAN_TIMEOUT_MS',
    'ATTACHMENT_SCAN_MAX_BYTES', 'ATTACHMENT_SCAN_MAX_LEAVES', 'ATTACHMENT_SCAN_MAX_RESOURCE_BYTES',
    'ATTACHMENT_SCAN_MAX_CONCURRENT', 'ATTACHMENT_SCAN_MAX_QUEUED'
];
const TOKEN = 'Bearer caller.token.value';
const sha = (text) => crypto.createHash('sha256').update(Buffer.from(text)).digest('hex');
const b64 = (text) => Buffer.from(text).toString('base64');

const binary = (text = 'synthetic one') => ({ resourceType: 'Binary', contentType: 'text/plain', data: b64(text) });
const documentReference = (...texts) => ({
    resourceType: 'DocumentReference',
    content: texts.map((text) => ({ attachment: { data: b64(text) } }))
});
const requestInfo = (overrides = {}) => ({
    requestId: 'req-1', isUser: true, headers: { authorization: TOKEN, traceparent: '00-a-b-01' }, ...overrides
});

describe('AttachmentScanManager', () => {
    let saved;
    beforeEach(() => {
        saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
        ENV_KEYS.forEach((key) => delete process.env[key]);
        process.env.ATTACHMENT_SCAN_URL = 'https://document-scanner.example.com';
    });
    afterEach(() => {
        ENV_KEYS.forEach((key) => {
            if (saved[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = saved[key];
            }
        });
        jest.restoreAllMocks();
    });

    const build = ({ script, env = {} } = {}) => {
        Object.assign(process.env, { ATTACHMENT_SCAN_MODE: 'enforce' }, env);
        const scanner = new FakeAttachmentScanner(script);
        const manager = new AttachmentScanManager({ configManager: new ConfigManager(), attachmentScanner: scanner });
        return { manager, scanner };
    };

    test.each([
        ['off', 'patient', true, 'Binary', false],
        ['enforce', 'patient', true, 'Binary', true],
        ['enforce', 'patient', false, 'Binary', false],
        ['enforce', 'all', false, 'Binary', true],
        ['shadow', 'patient', true, 'Binary', true],
        ['shadow', 'patient', false, 'Binary', false],
        ['enforce', 'patient', true, 'DocumentReference', true],
        ['enforce', 'patient', true, 'Communication', false]
    ])('mode %s scope %s isUser %s %s: scanner called = %s', async (mode, scope, isUser, type, called) => {
        const { manager, scanner } = build({ env: { ATTACHMENT_SCAN_MODE: mode, ATTACHMENT_SCAN_SCOPE: scope } });
        const resource = type === 'Binary' ? binary() : type === 'DocumentReference'
            ? documentReference('synthetic one')
            : { resourceType: 'Communication', payload: [{ contentAttachment: { data: b64('x') } }] };

        await manager.scanAsync({ resource, requestInfo: requestInfo({ isUser }) });
        await new Promise((resolve) => setImmediate(resolve));

        expect(scanner.requests.length > 0).toBe(called);
    });

    test('mode off needs none of the scanner variables and never calls the scanner', async () => {
        delete process.env.ATTACHMENT_SCAN_URL;
        process.env.ATTACHMENT_SCAN_MODE = 'off';
        const scanner = new FakeAttachmentScanner();
        const manager = new AttachmentScanManager({ configManager: new ConfigManager(), attachmentScanner: scanner });

        await manager.scanAsync({ resource: binary(), requestInfo: requestInfo() });

        expect(scanner.requests).toHaveLength(0);
    });

    test('sends the decoded bytes, their sha256, the caller token and the trace context', async () => {
        const { manager, scanner } = build();

        await manager.scanAsync({ resource: binary('synthetic one'), requestInfo: requestInfo() });

        expect(scanner.requests).toHaveLength(1);
        const [request] = scanner.requests;
        expect(request.bytes.toString()).toBe('synthetic one');
        expect(request.sha256).toBe(sha('synthetic one'));
        expect(request.authorization).toBe(TOKEN);
        expect(request.traceparent).toBe('00-a-b-01');
        expect(request.requestId).toBe('req-1');
    });

    test.each([
        ['infected', {}, 422, 'MALWARE_DETECTED'],
        ['unsupported', {}, 422, 'ATTACHMENT_UNSCANNABLE'],
        ['unavailable', { retryAfterSeconds: 5 }, 503, 'SCANNER_UNAVAILABLE'],
        ['timeout', {}, 504, 'SCAN_TIMEOUT'],
        ['too_large', {}, 413, 'ATTACHMENT_TOO_LARGE'],
        ['something-new', {}, 503, 'SCANNER_UNAVAILABLE']
    ])('enforce turns scanner outcome %s into %i %s', async (outcome, extra, status, code) => {
        const { manager } = build({ script: () => ({ outcome, ...extra }) });

        const error = await manager.scanAsync({ resource: binary(), requestInfo: requestInfo() }).catch((e) => e);

        expect(error).toBeInstanceOf(AttachmentScanError);
        expect(error.statusCode).toBe(status);
        expect(error.issue[0].details.coding[0].code).toBe(code);
        if (extra.retryAfterSeconds) {
            expect(error.headers['Retry-After']).toBe('5');
        }
    });

    test('stops at the first leaf that is not clean', async () => {
        const { manager, scanner } = build({
            script: (request) => (request.sha256 === sha('bad') ? { outcome: 'infected' } : undefined)
        });

        await expect(manager.scanAsync({
            resource: documentReference('ok one', 'bad', 'never reached'), requestInfo: requestInfo()
        })).rejects.toMatchObject({ statusCode: 422 });

        expect(scanner.requests.map((r) => r.sha256)).toEqual([sha('ok one'), sha('bad')]);
    });

    test.each([
        ['more leaves than the limit', { ATTACHMENT_SCAN_MAX_LEAVES: '2' }, documentReference('a', 'b', 'c')],
        ['a leaf over the byte limit', { ATTACHMENT_SCAN_MAX_BYTES: '5' }, binary('longer than five bytes')],
        ['a resource over the total limit', { ATTACHMENT_SCAN_MAX_BYTES: '100', ATTACHMENT_SCAN_MAX_RESOURCE_BYTES: '8' },
            documentReference('abcde', 'fghij')]
    ])('%s is rejected 413 before any scanner call', async (_name, env, resource) => {
        const { manager, scanner } = build({ env });

        await expect(manager.scanAsync({ resource, requestInfo: requestInfo() }))
            .rejects.toMatchObject({ statusCode: 413 });

        expect(scanner.requests).toHaveLength(0);
    });

    test('malformed base64 is rejected 400 before any scanner call', async () => {
        const { manager, scanner } = build();

        await expect(manager.scanAsync({
            resource: { resourceType: 'Binary', data: '!!!!' }, requestInfo: requestInfo()
        })).rejects.toMatchObject({ statusCode: 400 });

        expect(scanner.requests).toHaveLength(0);
    });

    test.each([
        ['no Authorization header', { headers: {} }],
        ['a differently cased header is found', { headers: { Authorization: TOKEN } }]
    ])('%s', async (name, overrides) => {
        const { manager, scanner } = build();
        const promise = manager.scanAsync({ resource: binary(), requestInfo: requestInfo(overrides) });

        if (name.startsWith('no ')) {
            await expect(promise).rejects.toMatchObject({ statusCode: 503 });
            expect(scanner.requests).toHaveLength(0);
        } else {
            await expect(promise).resolves.toBeUndefined();
            expect(scanner.requests[0].authorization).toBe(TOKEN);
        }
    });

    test.each([
        ['the jwt cookie', { headers: { cookie: 'a=b; jwt=tok-from-cookie; c=d' } }, 'Bearer tok-from-cookie'],
        ['the token query parameter', { headers: {}, originalUrl: '/4_0_0/DocumentReference?token=tok-from-query' }, 'Bearer tok-from-query'],
        ['the header over both', { headers: { authorization: TOKEN, cookie: 'jwt=other' }, originalUrl: '/x?token=other' }, TOKEN]
    ])('forwards the token the request used: %s', async (_name, overrides, expected) => {
        const { manager, scanner } = build();

        await manager.scanAsync({ resource: binary(), requestInfo: requestInfo(overrides) });

        expect(scanner.requests[0].authorization).toBe(expected);
    });

    test('a write marked as an internal job is not scanned and is counted as skipped', async () => {
        const counter = jest.spyOn(metrics.attachmentScanCounter, 'add');
        const { manager, scanner } = build({ env: { ATTACHMENT_SCAN_SCOPE: 'all' } });

        await expect(manager.scanAsync({
            resource: binary(), requestInfo: requestInfo({ isUser: false, headers: {}, skipAttachmentScan: true })
        })).resolves.toBeUndefined();

        expect(scanner.requests).toHaveLength(0);
        expect(counter.mock.calls.map(([, labels]) => labels.outcome)).toContain('skipped');
    });

    test.each([
        ['a non-patient write', { isUser: false, headers: {} }],
        ['a patient write', { isUser: true, headers: {} }],
        ['a non-Bearer Authorization header', { headers: { authorization: 'Basic abc' } }],
        ['an empty jwt cookie', { headers: { cookie: 'jwt=' } }],
        ['a jwt cookie that is not valid percent-encoding', { headers: { cookie: 'jwt=%E0%A4%A' } }]
    ])('%s with no usable token fails closed instead of being skipped', async (_name, overrides) => {
        const { manager, scanner } = build({ env: { ATTACHMENT_SCAN_SCOPE: 'all' } });

        await expect(manager.scanAsync({ resource: binary(), requestInfo: requestInfo(overrides) }))
            .rejects.toMatchObject({ statusCode: 503 });

        expect(scanner.requests).toHaveLength(0);
    });

    test('the leaves of one resource share one time budget', async () => {
        const { manager } = build({
            env: { ATTACHMENT_SCAN_TIMEOUT_MS: '50' },
            script: () => ({ outcome: 'clean', delayMs: 80 })
        });

        await expect(manager.scanAsync({
            resource: documentReference('first', 'second'), requestInfo: requestInfo()
        })).rejects.toMatchObject({ statusCode: 504 });
    });

    test.each([
        ['infected', { outcome: 'infected' }],
        ['unavailable', { outcome: 'unavailable' }]
    ])('shadow mode never rejects a %s result and counts it as a would-reject', async (outcome, result) => {
        const would = jest.spyOn(metrics.attachmentScanShadowWouldRejectCounter, 'add');
        const { manager, scanner } = build({ env: { ATTACHMENT_SCAN_MODE: 'shadow' }, script: () => result });

        await expect(manager.scanAsync({ resource: binary(), requestInfo: requestInfo() })).resolves.toBeUndefined();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(scanner.requests).toHaveLength(1);
        expect(would).toHaveBeenCalledWith(1, { outcome });
    });

    test('shadow mode returns before the scan finishes', async () => {
        const { manager, scanner } = build({
            env: { ATTACHMENT_SCAN_MODE: 'shadow' }, script: () => ({ outcome: 'clean', delayMs: 100 })
        });

        await manager.scanAsync({ resource: binary(), requestInfo: requestInfo() });

        expect(scanner.requests).toHaveLength(0); // the detached scan has not even started a call yet
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(scanner.requests).toHaveLength(1);
    });

    test('the scanner is told whose write it is so the limiter can be fair', async () => {
        const { manager, scanner } = build();

        await manager.scanAsync({ resource: binary(), requestInfo: requestInfo({ user: 'someone@example.com' }) });

        expect(scanner.requests[0].fairnessKey).toBe('someone@example.com');
    });

    test.each([
        ['the user', { user: 'someone@example.com' }, 'someone@example.com'],
        ['the alternate user id when there is no user', { alternateUserId: 'alt-1' }, 'alt-1'],
        ['one shared key when the caller has no identity', {}, 'unidentified-caller']
    ])('the fairness key is %s', async (_name, overrides, expected) => {
        const { manager, scanner } = build();

        await manager.scanAsync({ resource: binary(), requestInfo: requestInfo(overrides) });

        expect(scanner.requests[0].fairnessKey).toBe(expected);
    });

    test('a shadow scan whose token or leaf collection throws neither fails the write nor escapes', async () => {
        const unhandled = jest.fn();
        process.on('unhandledRejection', unhandled);
        const { manager } = build({ env: { ATTACHMENT_SCAN_MODE: 'shadow' } });
        manager._collectAsync = async () => {
            throw new Error('hydrate failed');
        };

        await expect(manager.scanAsync({ resource: binary(), requestInfo: requestInfo() })).resolves.toBeUndefined();
        await new Promise((resolve) => setTimeout(resolve, 30));
        process.off('unhandledRejection', unhandled);

        expect(unhandled).not.toHaveBeenCalled();
        expect(logging.logError).toHaveBeenCalledWith('Attachment shadow scan failed', expect.any(Object));
    });

    test('a shadow scan whose synchronous leaf walk throws does not fail the write and is counted as an error', async () => {
        const { manager, scanner } = build({ env: { ATTACHMENT_SCAN_MODE: 'shadow' } });
        const resource = binary();
        Object.defineProperty(resource, 'contained', {
            enumerable: true,
            get () {
                throw new Error('walk failed');
            }
        });

        await expect(manager.scanAsync({ resource, requestInfo: requestInfo() })).resolves.toBeUndefined();

        expect(logging.logError).toHaveBeenCalledWith('Attachment shadow scan failed', expect.any(Object));
        expect(scanner.requests).toHaveLength(0);
        expect(manager.pendingShadowScans).toBe(0);
    });

    test.each([
        ['over the resource cap', 60 * 1024 * 1024, false],
        ['within the resource cap', 1024, true]
    ])('stored attachments %s: the read-back %s', async (_name, storedBytes, reads) => {
        const { manager, scanner } = build();
        const transformAttachments = jest.fn(async (wrapper) => ({ ...wrapper, probe: { ...wrapper.probe, data: 'other' } }));
        manager.databaseAttachmentManager = { getStoredAttachmentBytesAsync: async () => storedBytes, transformAttachments };
        const stored = { resourceType: 'Binary', _file_id: 'f1' };

        await manager.scanAsync({ resource: binary(), storedResource: stored, requestInfo: requestInfo() });

        // either way the incoming bytes are scanned; only a read within the cap downloads the stored bytes
        expect(transformAttachments).toHaveBeenCalledTimes(reads ? 1 : 0);
        expect(scanner.requests).toHaveLength(1);
    });

    test('only the stored attachment at the changed path is read, and by the caller\'s own share of the read slots', async () => {
        const { manager } = build();
        const reads = [];
        const run = jest.spyOn(manager.hydrationLimiter, 'run');
        manager.databaseAttachmentManager = {
            getStoredAttachmentBytesAsync: async () => 1,
            transformAttachments: async (wrapper) => {
                reads.push(wrapper.probe._file_id);
                return { ...wrapper, probe: { ...wrapper.probe, data: 'other' } };
            }
        };
        const stored = {
            resourceType: 'DocumentReference',
            id: 'd1',
            content: [{ attachment: { _file_id: 'f0' } }, { attachment: { _file_id: 'f1' } }]
        };
        const resource = { resourceType: 'DocumentReference', id: 'd1', content: [{ attachment: { data: 'AAAA' } }] };

        await manager.scanAsync({ resource, storedResource: stored, requestInfo: requestInfo({ user: 'user-a' }) });

        expect(reads).toEqual(['f0']);
        expect(run).toHaveBeenCalledWith(expect.any(Function), 'user-a', expect.any(Number));
    });

    test('the stored bytes read back for one write are capped in total, and past the cap the incoming bytes are scanned', async () => {
        const { manager, scanner } = build({ env: { ATTACHMENT_SCAN_MAX_RESOURCE_BYTES: '100' } });
        const transformAttachments = jest.fn(async (wrapper) => ({ ...wrapper, probe: { ...wrapper.probe, data: 'other' } }));
        manager.databaseAttachmentManager = { getStoredAttachmentBytesAsync: async () => 60, transformAttachments };
        const stored = {
            resourceType: 'DocumentReference',
            id: 'd1',
            content: [{ attachment: { _file_id: 'f0' } }, { attachment: { _file_id: 'f1' } }]
        };
        const resource = {
            resourceType: 'DocumentReference',
            id: 'd1',
            content: [{ attachment: { data: 'AAAA' } }, { attachment: { data: 'BBBB' } }]
        };

        await manager.scanAsync({ resource, storedResource: stored, requestInfo: requestInfo() });

        // the first read fits (60 of 100); the second would make 120, so it is not made
        expect(transformAttachments).toHaveBeenCalledTimes(1);
        expect(scanner.requests).toHaveLength(2);
    });

    test('a failure reading the stored version in enforce mode fails closed with 503 and keeps the body out of the access log', async () => {
        const set = jest.spyOn(httpContext, 'set');
        const rejected = jest.spyOn(metrics.attachmentScanRejectedCounter, 'add');
        const { manager, scanner } = build();
        manager.databaseAttachmentManager = {
            getStoredAttachmentBytesAsync: async () => 1,
            transformAttachments: async () => {
                throw new Error('GridFS file is missing');
            }
        };
        const stored = { resourceType: 'Binary', _file_id: 'f1' };

        await expect(manager.scanAsync({ resource: binary(), storedResource: stored, requestInfo: requestInfo() }))
            .rejects.toMatchObject({ statusCode: 503 });

        expect(scanner.requests).toHaveLength(0);
        expect(set).toHaveBeenCalledWith('skip-access-log-body', true);
        expect(rejected).toHaveBeenCalledWith(1, { reason: 'SCANNER_UNAVAILABLE' });
    });

    test('a scanned resource type that the scope leaves out is counted as not applicable', async () => {
        const counted = jest.spyOn(metrics.attachmentScanCounter, 'add');
        const { manager, scanner } = build();

        await manager.scanAsync({ resource: binary(), requestInfo: requestInfo({ isUser: false }) });

        expect(scanner.requests).toHaveLength(0);
        expect(counted).toHaveBeenCalledWith(1, { outcome: 'not_applicable', mode: 'enforce', resource_type: 'Binary', reason: 'scope' });
    });

    test('a resource type that is never scanned is not counted at all', async () => {
        const counted = jest.spyOn(metrics.attachmentScanCounter, 'add');
        const { manager } = build();

        await manager.scanAsync({ resource: { resourceType: 'Communication' }, requestInfo: requestInfo({ isUser: false }) });

        expect(counted).not.toHaveBeenCalled();
    });

    test.each([
        ['a missing token', { headers: {} }, undefined, 'no_token'],
        ['a saturated limiter', {}, { outcome: 'unavailable', reason: 'saturated' }, 'saturated'],
        ['an open breaker', {}, { outcome: 'unavailable', reason: 'breaker_open' }, 'breaker_open']
    ])('%s is counted with its reason', async (_name, info, scripted, reason) => {
        const counted = jest.spyOn(metrics.attachmentScanCounter, 'add');
        const { manager } = build({ script: scripted ? () => scripted : undefined });

        await expect(manager.scanAsync({ resource: binary(), requestInfo: requestInfo(info) }))
            .rejects.toMatchObject({ statusCode: 503 });

        expect(counted).toHaveBeenCalledWith(1, expect.objectContaining({ outcome: 'unavailable', reason }));
    });

    test('reading the stored version goes through a bounded gate, and a gate that is full fails closed', async () => {
        const { manager, scanner } = build({ env: { ATTACHMENT_SCAN_MAX_CONCURRENT: '1', ATTACHMENT_SCAN_MAX_QUEUED: '1' } });
        let release;
        manager.databaseAttachmentManager = {
            getStoredAttachmentBytesAsync: async () => 1,
            transformAttachments: (wrapper) => new Promise((resolve) => {
                release = () => resolve({ ...wrapper, probe: { ...wrapper.probe, data: 'other' } });
            })
        };
        const stored = { resourceType: 'Binary', _file_id: 'f1' };
        const scan = () => manager.scanAsync({ resource: binary(), storedResource: stored, requestInfo: requestInfo() });
        const first = scan();
        await new Promise((resolve) => setTimeout(resolve, 10));
        const second = scan();
        await new Promise((resolve) => setTimeout(resolve, 10));

        await expect(scan()).rejects.toMatchObject({ statusCode: 503 });

        release();
        await new Promise((resolve) => setTimeout(resolve, 10));
        release();
        await Promise.allSettled([first, second]);
        expect(scanner.requests.length).toBeLessThanOrEqual(2);
    });

    test('a shadow scan scans the bytes the request carried even when the write changes the resource first', async () => {
        const { manager, scanner } = build({ env: { ATTACHMENT_SCAN_MODE: 'shadow' } });
        const resource = binary('synthetic one');

        await manager.scanAsync({ resource, requestInfo: requestInfo() });
        delete resource.data; // what the write does when it moves the bytes to GridFS
        resource._file_id = 'f1';
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(scanner.requests).toHaveLength(1);
        expect(scanner.requests[0].sha256).toBe(sha('synthetic one'));
    });

    test('shadow mode drops scans beyond twice the concurrency limit instead of holding every attachment in memory', async () => {
        const dropped = jest.spyOn(metrics.attachmentScanCounter, 'add');
        const { manager, scanner } = build({
            env: { ATTACHMENT_SCAN_MODE: 'shadow', ATTACHMENT_SCAN_MAX_CONCURRENT: '1' },
            script: () => ({ outcome: 'clean', delayMs: 100 })
        });

        for (let i = 0; i < 5; i++) {
            await manager.scanAsync({ resource: binary(`synthetic ${i}`), requestInfo: requestInfo() });
        }
        await new Promise((resolve) => setTimeout(resolve, 250));

        expect(scanner.requests).toHaveLength(2);
        const outcomes = dropped.mock.calls.map(([, labels]) => labels.outcome);
        expect(outcomes.filter((outcome) => outcome === 'dropped')).toHaveLength(3);
    });

    test('a scanner that throws never fails a shadow write and never escapes as an unhandled rejection', async () => {
        const unhandled = jest.fn();
        process.on('unhandledRejection', unhandled);
        const { manager } = build({ env: { ATTACHMENT_SCAN_MODE: 'shadow' } });
        manager.attachmentScanner.scanAsync = async () => {
            throw new Error('scanner exploded');
        };

        await expect(manager.scanAsync({ resource: binary(), requestInfo: requestInfo() })).resolves.toBeUndefined();
        await new Promise((resolve) => setTimeout(resolve, 30));
        process.off('unhandledRejection', unhandled);

        expect(unhandled).not.toHaveBeenCalled();
    });

    test('neither the logs nor the metric labels contain the attachment or the token', async () => {
        const add = jest.spyOn(metrics.attachmentScanCounter, 'add');
        const { manager } = build({ script: () => ({ outcome: 'infected', scanId: 'scan-9' }) });

        await manager.scanAsync({ resource: binary('very secret words'), requestInfo: requestInfo() }).catch(() => {});

        const logged = ['logInfo', 'logWarn', 'logError', 'logDebug'].flatMap((name) => logging[name].mock.calls);
        expect(logged.length).toBeGreaterThan(0); // the scan is logged, so this proves the check can fail
        const everything = JSON.stringify([...logged, ...add.mock.calls]);
        expect(everything).not.toContain(b64('very secret words'));
        expect(everything).not.toContain('very secret words');
        expect(everything).not.toContain('caller.token.value');
    });

    test('a scan id that does not look like an id is not logged', async () => {
        const { manager } = build({ script: () => ({ outcome: 'clean', scanId: 'x\ninjected "line"' }) });

        await manager.scanAsync({ resource: binary(), requestInfo: requestInfo() });

        const logged = JSON.stringify(logging.logInfo.mock.calls);
        expect(logged).not.toContain('injected');
    });

    test('a rejected enforce write keeps the body out of the access log', async () => {
        const set = jest.spyOn(httpContext, 'set');
        const { manager } = build({ script: () => ({ outcome: 'infected' }) });

        await manager.scanAsync({ resource: binary(), requestInfo: requestInfo() }).catch(() => {});

        expect(set).toHaveBeenCalledWith('skip-access-log-body', true);
    });

    test('a leaf unchanged from the stored resource is not scanned', async () => {
        const { manager, scanner } = build();
        const resource = documentReference('same bytes');

        await manager.scanAsync({ resource, storedResource: documentReference('same bytes'), requestInfo: requestInfo() });

        expect(scanner.requests).toHaveLength(0);
    });
});
