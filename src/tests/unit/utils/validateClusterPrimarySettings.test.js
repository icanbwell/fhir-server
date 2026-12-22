const { describe, test, expect, afterEach } = require('@jest/globals');
const { validateClusterPrimarySettings } = require('../../../utils/validateClusterPrimarySettings');

describe('validateClusterPrimarySettings', () => {
    const keys = [
        'COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES',
        'COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES',
        'COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR'
    ];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

    afterEach(() => {
        for (const k of keys) {
            if (saved[k] === undefined) {
                delete process.env[k];
            } else {
                process.env[k] = saved[k];
            }
        }
    });

    test('accepts the default settings', () => {
        keys.forEach((k) => delete process.env[k]);
        expect(() => validateClusterPrimarySettings(process.env)).not.toThrow();
    });

    test.each(keys.map((k) => [k]))('rejects a malformed %s before workers fork', (key) => {
        process.env[key] = 'not-a-number';
        expect(() => validateClusterPrimarySettings(process.env)).toThrow(key);
    });
});
