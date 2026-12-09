const { describe, test, expect, jest } = require('@jest/globals');

jest.mock('../../../operations/common/logging', () => ({ logError: jest.fn() }));

const logging = require('../../../operations/common/logging');

const { GuardedAttachmentScanner } = require('../../../attachmentScan/guardedAttachmentScanner');
const { ConcurrencyLimiter } = require('../../../attachmentScan/concurrencyLimiter');
const { ScannerCircuitBreaker } = require('../../../attachmentScan/scannerCircuitBreaker');

const build = (scanAsync, { max = 1, failures = 2 } = {}) => new GuardedAttachmentScanner({
    scanner: { scanAsync },
    limiter: new ConcurrencyLimiter({ max }),
    breaker: new ScannerCircuitBreaker({ failures, openMs: 30000, minDistinctKeys: 1 })
});

describe('GuardedAttachmentScanner', () => {
    test('passes the scanner result through', async () => {
        const scanner = build(async () => ({ outcome: 'clean', signal: 'success' }));

        await expect(scanner.scanAsync({})).resolves.toEqual({ outcome: 'clean', signal: 'success' });
    });

    test('one user\'s parallel scans (a $merge of many entries) all run when they wait within the budget', async () => {
        const scanner = new GuardedAttachmentScanner({
            scanner: { scanAsync: async () => {
                await new Promise((resolve) => setTimeout(resolve, 5));
                return { outcome: 'clean', signal: 'success' };
            } },
            // the settings the container builds: 4 in flight, 2 per user, 20 waiting per user
            limiter: new ConcurrencyLimiter({ max: 4, maxPerKey: 2, maxQueued: 100, maxQueuedPerKey: 20 }),
            breaker: new ScannerCircuitBreaker({ failures: 5, openMs: 30000, minDistinctKeys: 1 })
        });

        const results = await Promise.all(
            Array.from({ length: 10 }, () => scanner.scanAsync({ fairnessKey: 'user-1', timeoutMs: 5000 }))
        );

        expect(results.map((r) => r.outcome)).toEqual(Array(10).fill('clean'));
    });

    test('one user cannot hold more than its share of the line', async () => {
        let release;
        const gate = new Promise((resolve) => { release = resolve; });
        const scanner = new GuardedAttachmentScanner({
            scanner: { scanAsync: async () => {
                await gate;
                return { outcome: 'clean', signal: 'success' };
            } },
            limiter: new ConcurrencyLimiter({ max: 1, maxPerKey: 1, maxQueued: 100, maxQueuedPerKey: 2 }),
            breaker: new ScannerCircuitBreaker({ failures: 5, openMs: 30000, minDistinctKeys: 1 })
        });
        const calls = Array.from({ length: 5 }, () => scanner.scanAsync({ fairnessKey: 'user-1', timeoutMs: 5000 }));
        await new Promise((resolve) => setTimeout(resolve, 10));
        release();

        const results = await Promise.all(calls);

        expect(results.filter((r) => r.outcome === 'clean')).toHaveLength(3);
        expect(results.filter((r) => r.reason === 'saturated')).toHaveLength(2);
    });

    test('a call beyond the concurrency limit is unavailable and never reaches the scanner', async () => {
        let calls = 0;
        let release;
        const scanner = build(() => {
            calls += 1;
            return new Promise((resolve) => {
                release = () => resolve({ outcome: 'clean', signal: 'success' });
            });
        });
        const first = scanner.scanAsync({});

        const second = await scanner.scanAsync({});

        expect(second.outcome).toBe('unavailable');
        expect(calls).toBe(1);
        release();
        await first;
    });

    test('a call beyond the limit waits within its time budget and then runs', async () => {
        let release;
        let calls = 0;
        const scanner = build(() => {
            calls += 1;
            if (calls === 1) {
                return new Promise((resolve) => {
                    release = () => resolve({ outcome: 'clean', signal: 'success' });
                });
            }
            return Promise.resolve({ outcome: 'clean', signal: 'success' });
        });
        const first = scanner.scanAsync({ timeoutMs: 1000 });

        const second = scanner.scanAsync({ timeoutMs: 1000 });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(calls).toBe(1);
        release();

        await expect(second).resolves.toMatchObject({ outcome: 'clean' });
        await first;
    });

    test('an open breaker makes the next call unavailable without calling the scanner', async () => {
        let calls = 0;
        const scanner = build(async () => {
            calls += 1;
            return { outcome: 'unavailable', signal: 'failure' };
        }, { max: 4, failures: 2 });
        await scanner.scanAsync({});
        await scanner.scanAsync({});

        const result = await scanner.scanAsync({});

        expect(result.outcome).toBe('unavailable');
        expect(calls).toBe(2);
    });

    test('a saturated limiter, an open breaker and an unexpected throw each give their own reason', async () => {
        let release;
        const saturated = build(() => new Promise((resolve) => {
            release = () => resolve({ outcome: 'clean', signal: 'success' });
        }));
        const first = saturated.scanAsync({});
        const saturatedResult = await saturated.scanAsync({});
        release();
        await first;

        const open = build(async () => ({ outcome: 'unavailable', signal: 'failure' }), { max: 4, failures: 1 });
        await open.scanAsync({});
        const openResult = await open.scanAsync({});

        const thrown = build(async () => {
            throw new Error('boom');
        });
        const thrownResult = await thrown.scanAsync({});

        expect(saturatedResult.reason).toBe('saturated');
        expect(openResult.reason).toBe('breaker_open');
        expect(thrownResult.reason).toBe('unexpected_error');
    });

    test('an unexpected throw from the scanner is reported as unavailable', async () => {
        const scanner = build(async () => {
            throw new Error('boom');
        });

        await expect(scanner.scanAsync({})).resolves.toMatchObject({ outcome: 'unavailable' });
        expect(logging.logError).toHaveBeenCalledWith(
            'Attachment scanner failed unexpectedly',
            { error: 'Error: boom' }
        );
    });

    test('decodes only once it holds a slot, and gives the scanner the decoded bytes', async () => {
        const decodeAsync = jest.fn(async () => ({ bytes: Buffer.from('x'), sha256: 'abc' }));
        const received = [];
        const scanner = build(async (request) => {
            received.push(request);
            return { outcome: 'clean', signal: 'success' };
        });

        await scanner.scanAsync({ decodeAsync, timeoutMs: 1000 });

        expect(decodeAsync).toHaveBeenCalledTimes(1);
        expect(received[0].bytes.toString()).toBe('x');
        expect(received[0].sha256).toBe('abc');
        expect(received[0].decodeAsync).toBeUndefined();
    });

    test('a scan that waits for a slot has not decoded yet', async () => {
        let release;
        const scanner = build(() => new Promise((resolve) => {
            release = () => resolve({ outcome: 'clean', signal: 'success' });
        }));
        const decodeAsync = jest.fn(async () => ({ bytes: Buffer.from('x'), sha256: 'abc' }));
        const first = scanner.scanAsync({ decodeAsync, timeoutMs: 1000 });
        await new Promise((resolve) => setImmediate(resolve));
        const waiting = jest.fn(async () => ({ bytes: Buffer.from('y'), sha256: 'def' }));

        const second = scanner.scanAsync({ decodeAsync: waiting, timeoutMs: 1000 });
        await new Promise((resolve) => setImmediate(resolve));

        expect(waiting).not.toHaveBeenCalled();
        release();
        await first;
        release();
        await second;
        expect(waiting).toHaveBeenCalledTimes(1);
    });

    test('an invalid attachment is reported to the caller, not turned into a scanner failure', async () => {
        const { AttachmentScanError } = require('../../../attachmentScan/attachmentScanError');
        const scanner = build(async () => ({ outcome: 'clean', signal: 'success' }));

        await expect(scanner.scanAsync({
            decodeAsync: async () => {
                throw AttachmentScanError.fromOutcome('invalid');
            }
        })).rejects.toBeInstanceOf(AttachmentScanError);
    });

    test('a budget used up while waiting is a neutral timeout and never calls the scanner', async () => {
        const scanAsync = jest.fn();
        const scanner = build(scanAsync);

        const result = await scanner.scanAsync({ timeoutMs: 0, decodeAsync: async () => ({ bytes: Buffer.from(''), sha256: '' }) });

        expect(result).toEqual({ outcome: 'timeout', signal: 'neutral', reason: 'budget_exhausted' });
        expect(scanAsync).not.toHaveBeenCalled();
    });

    test('with the breaker open it does not decode the attachment', async () => {
        const scanner = build(async () => ({ outcome: 'unavailable', signal: 'failure' }), { failures: 1 });
        await scanner.scanAsync({});
        const decodeAsync = jest.fn(async () => ({ bytes: Buffer.from('x'), sha256: 'abc' }));

        const result = await scanner.scanAsync({ decodeAsync, timeoutMs: 1000 });

        expect(result.outcome).toBe('unavailable');
        expect(decodeAsync).not.toHaveBeenCalled();
    });
});
