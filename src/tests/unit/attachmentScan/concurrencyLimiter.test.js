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

    test('frees the slot when the call throws', async () => {
        const limiter = new ConcurrencyLimiter({ max: 1 });

        await expect(limiter.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
        await expect(limiter.run(async () => 'ok')).resolves.toBe('ok');
    });
});
