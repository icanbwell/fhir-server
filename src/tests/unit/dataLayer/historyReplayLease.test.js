'use strict';

const { describe, test, expect } = require('@jest/globals');
const { HistoryReplayLease } = require('../../../dataLayer/historyReplayLease');

/**
 * A one-document collection that applies the upsert filter the lease sends: the document matches when
 * its expiry has passed or it is held by the same holder; a non-matching upsert collides on `_id`.
 */
const makeCollection = (initial = null) => {
    const state = { doc: initial };
    return {
        state,
        updateOne: async (filter, update) => {
            const { _id: id, $or: conditions } = filter;
            const matches = state.doc && state.doc._id === id &&
                conditions.some((c) => (c.expiresAt ? state.doc.expiresAt <= c.expiresAt.$lte : state.doc.holder === c.holder));
            if (state.doc && !matches) {
                throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
            }
            state.doc = { _id: id, ...state.doc, ...update.$set };
            return { acknowledged: true };
        },
        deleteOne: async (filter) => {
            if (state.doc && state.doc._id === filter._id && state.doc.holder === filter.holder) {
                state.doc = null;
                return { deletedCount: 1 };
            }
            return { deletedCount: 0 };
        }
    };
};

const T0 = new Date('2026-12-16T10:00:00.000Z');
const lease = (collection, holderId, now = T0) => new HistoryReplayLease({
    collection, holderId, ttlSeconds: 60, now: () => now
});

describe('HistoryReplayLease', () => {
    test('takes a free lease and records the holder and expiry', async () => {
        const collection = makeCollection();

        expect(await lease(collection, 'a').acquireAsync()).toBe(true);
        expect(collection.state.doc).toMatchObject({ holder: 'a', expiresAt: new Date('2026-12-16T10:01:00.000Z') });
    });

    test('does not take a lease another holder still has', async () => {
        const collection = makeCollection();
        await lease(collection, 'a').acquireAsync();

        expect(await lease(collection, 'b', new Date('2026-12-16T10:00:30.000Z')).acquireAsync()).toBe(false);
        expect(collection.state.doc.holder).toBe('a');
    });

    test('takes over a lease whose expiry has passed', async () => {
        const collection = makeCollection();
        await lease(collection, 'a').acquireAsync();

        expect(await lease(collection, 'b', new Date('2026-12-16T10:01:00.000Z')).acquireAsync()).toBe(true);
        expect(collection.state.doc.holder).toBe('b');
    });

    test('the holder extends its own lease', async () => {
        const collection = makeCollection();
        const holder = lease(collection, 'a');
        await holder.acquireAsync();

        expect(await lease(collection, 'a', new Date('2026-12-16T10:00:50.000Z')).renewAsync()).toBe(true);
        expect(collection.state.doc.expiresAt).toEqual(new Date('2026-12-16T10:01:50.000Z'));
    });

    test('a holder that lost its lease cannot renew it', async () => {
        const collection = makeCollection();
        await lease(collection, 'a').acquireAsync();
        await lease(collection, 'b', new Date('2026-12-16T10:02:00.000Z')).acquireAsync();

        expect(await lease(collection, 'a', new Date('2026-12-16T10:02:10.000Z')).renewAsync()).toBe(false);
    });

    test('release removes the lease only for its holder', async () => {
        const collection = makeCollection();
        await lease(collection, 'a').acquireAsync();

        await lease(collection, 'b').releaseAsync();
        expect(collection.state.doc).not.toBeNull();
        await lease(collection, 'a').releaseAsync();
        expect(collection.state.doc).toBeNull();
    });

    test('rethrows a failure that is not a duplicate key', async () => {
        const collection = { updateOne: async () => { throw new Error('connection reset'); } };

        await expect(lease(collection, 'a').acquireAsync()).rejects.toThrow('connection reset');
    });
});
