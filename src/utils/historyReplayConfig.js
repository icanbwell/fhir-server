const DEFAULTS = Object.freeze({
    enabled: false,
    lookbackDays: 7,
    batchSize: 100,
    maxDocsPerRun: 50000,
    maxRunSeconds: 600,
    lockTtlSeconds: 900,
    flushWaitSeconds: 65
});

/** keys whose value is a positive integer; `flushWaitSeconds` may also be 0 */
const POSITIVE_INTEGER_KEYS = ['lookbackDays', 'batchSize', 'maxDocsPerRun', 'maxRunSeconds', 'lockTtlSeconds'];
const NON_NEGATIVE_INTEGER_KEYS = ['flushWaitSeconds'];
/** Upper bounds, so a typo cannot turn into an enormous window or an invalid date. */
const MAX_VALUES = Object.freeze({
    lookbackDays: 365,
    batchSize: 10000,
    maxDocsPerRun: 10000000,
    maxRunSeconds: 86400,
    lockTtlSeconds: 86400,
    flushWaitSeconds: 600
});

/**
 * @param {string} key
 * @param {string} value
 * @param {boolean} allowZero
 * @returns {number}
 */
function parseInteger (key, value, allowZero) {
    if (!/^\d+$/.test(value)) {
        throw new Error(`RESOURCE_HISTORY_REPLAY_CONFIG: ${key} must be a whole number, got "${value}"`);
    }
    const number = Number(value);
    if (!allowZero && number === 0) {
        throw new Error(`RESOURCE_HISTORY_REPLAY_CONFIG: ${key} must be greater than 0`);
    }
    if (number > MAX_VALUES[key]) {
        throw new Error(`RESOURCE_HISTORY_REPLAY_CONFIG: ${key} must be at most ${MAX_VALUES[key]}, got ${number}`);
    }
    return number;
}

/**
 * Parses RESOURCE_HISTORY_REPLAY_CONFIG: comma-separated `key=value` pairs. Unset or blank gives the
 * defaults (disabled). Fails fast on an unknown or repeated key and on an invalid value.
 * @param {string|undefined} raw
 * @returns {{enabled: boolean, lookbackDays: number, batchSize: number, maxDocsPerRun: number,
 *     maxRunSeconds: number, lockTtlSeconds: number, flushWaitSeconds: number}}
 * @throws {Error} naming the offending key
 */
function parseHistoryReplayConfig (raw) {
    const config = { ...DEFAULTS };
    if (raw === undefined || raw.trim() === '') {
        return config;
    }
    const seen = new Set();
    for (const pair of raw.split(',')) {
        const separator = pair.indexOf('=');
        const key = (separator < 0 ? pair : pair.slice(0, separator)).trim();
        const value = separator < 0 ? '' : pair.slice(separator + 1).trim();
        if (!Object.hasOwn(DEFAULTS, key)) {
            throw new Error(`RESOURCE_HISTORY_REPLAY_CONFIG: unknown key "${key}"`);
        }
        if (seen.has(key)) {
            throw new Error(`RESOURCE_HISTORY_REPLAY_CONFIG: ${key} is given more than once`);
        }
        seen.add(key);
        if (value === '') {
            throw new Error(`RESOURCE_HISTORY_REPLAY_CONFIG: ${key} needs a value`);
        }
        if (key === 'enabled') {
            if (value !== 'true' && value !== 'false') {
                throw new Error(`RESOURCE_HISTORY_REPLAY_CONFIG: enabled must be true or false, got "${value}"`);
            }
            config.enabled = value === 'true';
        } else if (POSITIVE_INTEGER_KEYS.includes(key) || NON_NEGATIVE_INTEGER_KEYS.includes(key)) {
            config[key] = parseInteger(key, value, NON_NEGATIVE_INTEGER_KEYS.includes(key));
        }
    }
    return config;
}

module.exports = { parseHistoryReplayConfig };
