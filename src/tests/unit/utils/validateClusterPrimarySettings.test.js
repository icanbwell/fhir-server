const { describe, test, expect, afterEach } = require('@jest/globals');
const { ConfigManager } = require('../../../utils/configManager');
const { validateClusterPrimarySettings } = require('../../../utils/validateClusterPrimarySettings');

describe('validateClusterPrimarySettings', () => {
    const keys = [
        'COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES',
        'COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES',
        'COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR'
    ];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

    const validate = () =>
        validateClusterPrimarySettings({ env: process.env, configManager: new ConfigManager() });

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
        expect(() => validate()).not.toThrow();
    });

    test.each([
        ['COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', String(15 * 1024 * 1024)],
        ['COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES', '2048'],
        ['COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', '64']
    ])('accepts a valid %s override', (key, value) => {
        keys.forEach((k) => delete process.env[k]);
        process.env[key] = value;
        expect(() => validate()).not.toThrow();
    });

    test.each(keys.map((k) => [k]))('rejects a malformed %s before workers fork', (key) => {
        process.env[key] = 'not-a-number';
        expect(() => validate()).toThrow(key);
    });
});
