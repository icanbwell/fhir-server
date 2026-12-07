'use strict';

const { describe, test, expect } = require('@jest/globals');
const { DecayingCount } = require('../../../../utils/cluster/decayingCount');

const HALF_LIFE_MS = 1000;

describe('DecayingCount', () => {
    const counted = (events) => {
        const clock = { now: 0 };
        const count = new DecayingCount({ halfLifeMs: HALF_LIFE_MS, now: () => clock.now });
        for (let i = 0; i < events; i++) {
            count.increment();
        }
        return { clock, count };
    };

    test.each([
        ['at once', 0, 4],
        ['after one half-life', HALF_LIFE_MS, 2],
        ['after two half-lives', 2 * HALF_LIFE_MS, 1]
    ])('four events, read %s, decay to the expected value', (_name, elapsedMs, expected) => {
        const { clock, count } = counted(4);

        clock.now = elapsedMs;

        expect(count.value()).toBeCloseTo(expected);
    });

    test('an event adds 1 on top of the decayed value', () => {
        const { clock, count } = counted(2);
        clock.now = HALF_LIFE_MS;

        count.increment();

        expect(count.value()).toBeCloseTo(2);
    });

    test('rejects a half-life that is not positive', () => {
        expect(() => new DecayingCount({ halfLifeMs: 0 })).toThrow('halfLifeMs must be a positive number');
    });
});
