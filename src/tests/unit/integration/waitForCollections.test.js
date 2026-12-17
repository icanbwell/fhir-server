const { describe, test, expect } = require('@jest/globals');
const { waitForCollectionsAsync } = require('../../integration/waitForCollections');

/**
 * Builds a db whose successive listCollections() calls return the given lists of names; the last
 * list repeats once the others are used up.
 * @param {string[][]} listings
 * @returns {{db: import('mongodb').Db, calls: () => number}}
 */
function createDb (listings) {
    let calls = 0;
    const db = {
        listCollections: () => ({
            toArray: async () => {
                const names = listings[Math.min(calls, listings.length - 1)];
                calls += 1;
                return names.map(name => ({ name }));
            }
        })
    };
    return { db, calls: () => calls };
}

describe('waitForCollectionsAsync', () => {
    test.each([
        {
            scenario: 'returns at once when every expected collection exists',
            listings: [['Person_4_0_0', 'Person_4_0_0_History']],
            expectedCalls: 1,
            expectedResult: ['Person_4_0_0', 'Person_4_0_0_History']
        },
        {
            scenario: 'keeps listing until the late collection appears',
            listings: [['Person_4_0_0'], ['Person_4_0_0'], ['Person_4_0_0', 'Person_4_0_0_History']],
            expectedCalls: 3,
            expectedResult: ['Person_4_0_0', 'Person_4_0_0_History']
        }
    ])('$scenario', async ({ listings, expectedCalls, expectedResult }) => {
        const { db, calls } = createDb(listings);

        const result = await waitForCollectionsAsync({
            db,
            expectedNames: ['Person_4_0_0', 'Person_4_0_0_History']
        });

        expect(result).toEqual(expectedResult);
        expect(calls()).toBe(expectedCalls);
    });

    test('returns the last listing once the timeout passes without the collection', async () => {
        const { db, calls } = createDb([['Person_4_0_0']]);

        const result = await waitForCollectionsAsync({
            db,
            expectedNames: ['Person_4_0_0', 'Person_4_0_0_History'],
            timeoutMs: 200
        });

        expect(result).toEqual(['Person_4_0_0']);
        expect(calls()).toBeGreaterThan(1);
    });
});
