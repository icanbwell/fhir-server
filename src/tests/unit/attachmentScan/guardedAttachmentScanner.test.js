const { describe, test, expect, jest } = require('@jest/globals');

jest.mock('../../../operations/common/logging', () => ({ logError: jest.fn() }));

const logging = require('../../../operations/common/logging');

const { GuardedAttachmentScanner } = require('../../../attachmentScan/guardedAttachmentScanner');
const { ConcurrencyLimiter } = require('../../../attachmentScan/concurrencyLimiter');
const { ScannerCircuitBreaker } = require('../../../attachmentScan/scannerCircuitBreaker');

const build = (scanAsync, { max = 1, failures = 2 } = {}) => new GuardedAttachmentScanner({
    scanner: { scanAsync },
    limiter: new ConcurrencyLimiter({ max }),
    breaker: new ScannerCircuitBreaker({ failures, openMs: 30000 })
});

describe('GuardedAttachmentScanner', () => {
    test('passes the scanner result through', async () => {
        const scanner = build(async () => ({ outcome: 'clean', signal: 'success' }));

        await expect(scanner.scanAsync({})).resolves.toEqual({ outcome: 'clean', signal: 'success' });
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
});
