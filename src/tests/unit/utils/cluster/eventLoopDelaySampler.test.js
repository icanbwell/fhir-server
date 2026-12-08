'use strict';

const { monitorEventLoopDelay } = require('perf_hooks');
const { describe, test, expect, jest: jestObj } = require('@jest/globals');
const { EventLoopDelaySampler } = require('../../../../utils/cluster/eventLoopDelaySampler');

const turnAsync = async () => {
    for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
};

/**
 * Lets the monitor's timer start, blocks the event loop for `ms`, then lets the loop turn so the
 * delay is recorded.
 * @param {number} ms
 */
const blockThenTurnAsync = async (ms) => {
    await turnAsync();
    const end = Date.now() + ms;
    while (Date.now() < end) {
        // hold the event loop
    }
    await turnAsync();
};

describe('EventLoopDelaySampler', () => {
    test('reports a block of the event loop', async () => {
        const histogram = monitorEventLoopDelay({ resolution: 1 });
        const sampler = new EventLoopDelaySampler({ histogram, resolutionMs: 1 });
        sampler.start();

        try {
            await blockThenTurnAsync(100);
            const blocked = sampler.takeSample();

            expect(blocked.maxSeconds).toBeGreaterThanOrEqual(0.09);
            expect(blocked.p99Seconds).toBeGreaterThan(0);
            // the next window starts empty, so the block is not reported again
            expect(sampler.takeSample()).toEqual({ p99Seconds: 0, maxSeconds: 0 });
        } finally {
            histogram.disable();
        }
    });

    test('subtracts the resolution, which every tick interval includes', () => {
        const histogram = {
            count: 3,
            percentile: () => 12e6,
            max: 9e6,
            reset: () => {}
        };
        const sampler = new EventLoopDelaySampler({ histogram, resolutionMs: 10 });

        expect(sampler.takeSample()).toEqual({ p99Seconds: 0.002, maxSeconds: 0 });
    });

    test('starts a new window after each sample', () => {
        const histogram = { count: 1, percentile: () => 0, max: 0, reset: jestObj.fn() };
        const sampler = new EventLoopDelaySampler({ histogram, resolutionMs: 10 });

        sampler.takeSample();

        expect(histogram.reset).toHaveBeenCalledTimes(1);
    });

    test('reports 0 when nothing was measured in the window', () => {
        const histogram = monitorEventLoopDelay({ resolution: 10 });
        const sampler = new EventLoopDelaySampler({ histogram, resolutionMs: 10 });

        expect(sampler.takeSample()).toEqual({ p99Seconds: 0, maxSeconds: 0 });
    });
});
