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

    test('a call beyond the limit waits for a slot and runs when one frees', async () => {
        const limiter = new ConcurrencyLimiter({ max: 1 });
        const first = deferred();
        const running = limiter.run(() => first.promise);
        const order = [];

        const waiting = limiter.run(async () => {
            order.push('second');
            return 'second';
        }, undefined, 1000);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(order).toEqual([]);
        first.resolve('first');
        await running;

        await expect(waiting).resolves.toBe('second');
        expect(order).toEqual(['second']);
    });

    test('gives up with SaturatedError when no slot frees within the wait', async () => {
        const limiter = new ConcurrencyLimiter({ max: 1 });
        const first = deferred();
        const running = limiter.run(() => first.promise);

        await expect(limiter.run(async () => 'late', undefined, 30)).rejects.toBeInstanceOf(SaturatedError);

        first.resolve();
        await running;
        await expect(limiter.run(async () => 'free again')).resolves.toBe('free again');
    });

    test('a waiting call of one key waits for its own slot while another key proceeds', async () => {
        const limiter = new ConcurrencyLimiter({ max: 4, maxPerKey: 1 });
        const held = deferred();
        const running = limiter.run(() => held.promise, 'user-a');
        const waitingA = limiter.run(async () => 'a again', 'user-a', 1000);

        await expect(limiter.run(async () => 'b', 'user-b')).resolves.toBe('b');
        held.resolve();
        await running;

        await expect(waitingA).resolves.toBe('a again');
    });

    test('rejects at once when too many calls are already waiting', async () => {
        const limiter = new ConcurrencyLimiter({ max: 1, maxQueued: 1 });
        const first = deferred();
        const running = limiter.run(() => first.promise);
        const waiting = limiter.run(async () => 'queued', undefined, 1000);

        await expect(limiter.run(async () => 'one too many', undefined, 1000)).rejects.toBeInstanceOf(SaturatedError);

        first.resolve();
        await running;
        await expect(waiting).resolves.toBe('queued');
    });

    test('frees the slot when the call throws', async () => {
        const limiter = new ConcurrencyLimiter({ max: 1 });

        await expect(limiter.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
        await expect(limiter.run(async () => 'ok')).resolves.toBe('ok');
    });

    test('one key cannot fill the line of waiters and starve other keys', async () => {
        const limiter = new ConcurrencyLimiter({ max: 1, maxPerKey: 1, maxQueued: 10, maxQueuedPerKey: 1 });
        const hold = deferred();
        const running = limiter.run(() => hold.promise, 'a');
        const waiting = limiter.run(async () => 'a2', 'a', 1000);

        await expect(limiter.run(async () => 'a3', 'a', 1000)).rejects.toBeInstanceOf(SaturatedError);
        const other = limiter.run(async () => 'b', 'b', 1000);

        hold.resolve();
        await running;
        await expect(waiting).resolves.toBe('a2');
        await expect(other).resolves.toBe('b');
    });
});
