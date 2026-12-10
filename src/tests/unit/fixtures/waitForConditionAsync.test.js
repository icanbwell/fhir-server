'use strict';

const { describe, test, expect } = require('@jest/globals');
const { waitForConditionAsync } = require('./waitForConditionAsync');

describe('waitForConditionAsync', () => {
    test('resolves once the condition holds on a later event-loop turn', async () => {
        let checks = 0;

        await waitForConditionAsync(() => {
            checks += 1;
            return checks === 3;
        });

        expect(checks).toBe(3);
    });

    test('fails with a clear error when the condition never holds', async () => {
        await expect(waitForConditionAsync(() => false)).rejects.toThrow(
            'condition not met within 1000 event-loop turns'
        );
    });
});
