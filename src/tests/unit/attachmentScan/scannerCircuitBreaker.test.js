const { describe, test, expect } = require('@jest/globals');
const { ScannerCircuitBreaker, BreakerOpenError } = require('../../../attachmentScan/scannerCircuitBreaker');

const failure = async () => ({ signal: 'failure' });
const success = async () => ({ signal: 'success' });
const neutral = async () => ({ signal: 'neutral' });

describe('ScannerCircuitBreaker', () => {
    const build = () => {
        const clock = { now: 1000 };
        const breaker = new ScannerCircuitBreaker({ failures: 3, openMs: 30000, now: () => clock.now, minDistinctKeys: 1 });
        return { breaker, clock };
    };

    test('opens after the configured consecutive failures and then refuses calls at once', async () => {
        const { breaker } = build();
        for (let i = 0; i < 3; i++) {
            await breaker.execute(failure);
        }

        await expect(breaker.execute(success)).rejects.toBeInstanceOf(BreakerOpenError);
    });

    test('a success resets the failure count', async () => {
        const { breaker } = build();
        await breaker.execute(failure);
        await breaker.execute(failure);
        await breaker.execute(success);
        await breaker.execute(failure);
        await breaker.execute(failure);

        await expect(breaker.execute(success)).resolves.toEqual({ signal: 'success' });
    });

    test('a neutral result (429, 401, 403, any verdict) neither counts nor resets', async () => {
        const { breaker } = build();
        await breaker.execute(failure);
        await breaker.execute(failure);
        await breaker.execute(neutral);
        await breaker.execute(failure);

        await expect(breaker.execute(success)).rejects.toBeInstanceOf(BreakerOpenError);
    });

    test('lets one probe through after the open period and closes on its success', async () => {
        const { breaker, clock } = build();
        for (let i = 0; i < 3; i++) {
            await breaker.execute(failure);
        }
        clock.now += 30000;

        await expect(breaker.execute(success)).resolves.toEqual({ signal: 'success' });
        await expect(breaker.execute(success)).resolves.toEqual({ signal: 'success' });
    });

    test('a failed probe opens the breaker again for another full period', async () => {
        const { breaker, clock } = build();
        for (let i = 0; i < 3; i++) {
            await breaker.execute(failure);
        }
        clock.now += 30000;
        await breaker.execute(failure);

        await expect(breaker.execute(success)).rejects.toBeInstanceOf(BreakerOpenError);
        clock.now += 30000;
        await expect(breaker.execute(success)).resolves.toEqual({ signal: 'success' });
    });

    test('only one probe runs while half-open', async () => {
        const { breaker, clock } = build();
        for (let i = 0; i < 3; i++) {
            await breaker.execute(failure);
        }
        clock.now += 30000;
        let release;
        const slow = breaker.execute(() => new Promise((resolve) => {
            release = () => resolve({ signal: 'success' });
        }));

        await expect(breaker.execute(success)).rejects.toBeInstanceOf(BreakerOpenError);
        release();
        await slow;
    });

    test('a thrown error counts as a failure', async () => {
        const { breaker } = build();
        for (let i = 0; i < 3; i++) {
            await expect(breaker.execute(async () => { throw new Error('x'); })).rejects.toThrow('x');
        }

        await expect(breaker.execute(success)).rejects.toBeInstanceOf(BreakerOpenError);
    });

    test('one caller whose calls keep failing cannot open the breaker for everyone', async () => {
        const breaker = new ScannerCircuitBreaker({ failures: 3, openMs: 30000 });
        for (let i = 0; i < 10; i++) {
            await breaker.execute(failure, 'user-a');
        }

        expect(breaker.state).toBe('closed');
        await expect(breaker.execute(success, 'user-b')).resolves.toEqual({ signal: 'success' });
    });

    test('failures from two different callers open it', async () => {
        const breaker = new ScannerCircuitBreaker({ failures: 3, openMs: 30000 });
        await breaker.execute(failure, 'user-a');
        await breaker.execute(failure, 'user-a');
        await breaker.execute(failure, 'user-b');

        expect(breaker.state).toBe('open');
    });

    test('allowsCall is false while open and true when closed', async () => {
        const { breaker } = build();
        expect(breaker.allowsCall()).toBe(true);
        for (let i = 0; i < 3; i++) {
            await breaker.execute(failure);
        }

        expect(breaker.allowsCall()).toBe(false);
    });
});
