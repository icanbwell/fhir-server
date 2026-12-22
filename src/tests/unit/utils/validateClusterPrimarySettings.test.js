const { describe, test, expect, afterEach } = require('@jest/globals');
const { ConfigManager } = require('../../../utils/configManager');
const { validateClusterPrimarySettings } = require('../../../utils/validateClusterPrimarySettings');

describe('validateClusterPrimarySettings', () => {
    const offloadKeys = [
        'COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES',
        'COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES',
        'COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR'
    ];
    const timingKeys = [
        'MONGO_CHECKOUT_TIMEOUT_EXIT_THRESHOLD',
        'MONGO_CHECKOUT_TIMEOUT_EXIT_WINDOW_MS',
        'GRACEFUL_TIMEOUT_MS',
        'SHUTDOWN_DELAY_MS'
    ];
    const saved = Object.fromEntries(offloadKeys.map((k) => [k, process.env[k]]));

    const clearOffloadEnv = () => offloadKeys.forEach((k) => delete process.env[k]);
    const validate = (env = {}) =>
        validateClusterPrimarySettings({ env, configManager: new ConfigManager() });

    afterEach(() => {
        for (const k of offloadKeys) {
            if (saved[k] === undefined) {
                delete process.env[k];
            } else {
                process.env[k] = saved[k];
            }
        }
    });

    test('accepts the default settings', () => {
        clearOffloadEnv();
        expect(() => validate()).not.toThrow();
    });

    test.each([
        ['COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', String(15 * 1024 * 1024)],
        ['COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES', '2048'],
        ['COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', '64']
    ])('accepts a valid %s override', (key, value) => {
        clearOffloadEnv();
        process.env[key] = value;
        expect(() => validate()).not.toThrow();
    });

    test.each(offloadKeys.map((k) => [k]))('rejects a malformed %s before workers fork', (key) => {
        clearOffloadEnv();
        process.env[key] = 'not-a-number';
        expect(() => validate()).toThrow(key);
    });

    test.each(timingKeys.map((k) => [k]))('rejects a malformed %s before workers fork', (key) => {
        clearOffloadEnv();
        expect(() => validate({ [key]: 'not-a-number' })).toThrow(key);
    });
});
