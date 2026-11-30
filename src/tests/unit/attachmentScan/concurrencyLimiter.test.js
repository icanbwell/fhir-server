const { describe, test, expect } = require('@jest/globals');
const { ConcurrencyLimiter, SaturatedError } = require('../../../attachmentScan/concurrencyLimiter');

const deferred = () => {
    let resolve;
    const promise = new Promise((r) => {
        resolve = r;
    });
    return { promise, resolve };
};

describe('ConcurrencyLimiter', () => {
    test('rejects the call beyond the limit at once and frees a slot when a call finishes', async () => {
        const limiter = new ConcurrencyLimiter({ max: 2 });
        const first = deferred();
        const second = deferred();
        const running1 = limiter.run(() => first.promise);
        const running2 = limiter.run(() => second.promise);

        await expect(limiter.run(async () => 'third')).rejects.toBeInstanceOf(SaturatedError);

        first.resolve('one');
        await running1;
        await expect(limiter.run(async () => 'fourth')).resolves.toBe('fourth');
        second.resolve('two');
        await running2;
    });

    test('one key cannot take more than its share of the slots', async () => {
        const limiter = new ConcurrencyLimiter({ max: 4, maxPerKey: 2 });
        const held = [deferred(), deferred()];
        const running = held.map((d) => limiter.run(() => d.promise, 'user-a'));

        await expect(limiter.run(async () => 'third', 'user-a')).rejects.toBeInstanceOf(SaturatedError);
        await expect(limiter.run(async () => 'other user', 'user-b')).resolves.toBe('other user');

        held.forEach((d) => d.resolve());
        await Promise.all(running);
        await expect(limiter.run(async () => 'again', 'user-a')).resolves.toBe('again');
    });

    test('a call without a key is only held to the total limit', async () => {
        const limiter = new ConcurrencyLimiter({ max: 3, maxPerKey: 1 });
        const held = [deferred(), deferred(), deferred()];
        const running = held.map((d) => limiter.run(() => d.promise));

        await expect(limiter.run(async () => 'fourth')).rejects.toBeInstanceOf(SaturatedError);

        held.forEach((d) => d.resolve());
        await Promise.all(running);
    });

    test('frees the slot when the call throws', async () => {
        const limiter = new ConcurrencyLimiter({ max: 1 });

        await expect(limiter.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
        await expect(limiter.run(async () => 'ok')).resolves.toBe('ok');
    });
});
