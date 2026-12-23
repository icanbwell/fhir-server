/**
 * Thrown when an environment setting has an invalid value. Carries the variable name and the allowed
 * range as fields; the message never contains the offending value.
 */
class ConfigValueError extends Error {
    /**
     * @param {Object} params
     * @param {string} params.name environment variable name
     * @param {string} params.expected what a valid value looks like, e.g. "an integer"
     * @param {number} params.min
     * @param {number} [params.max]
     */
    constructor ({ name, expected, min, max }) {
        super(`${name} must be ${expected} of at least ${min}${max === undefined ? '' : ` and at most ${max}`}`);
        this.name = 'ConfigValueError';
        this.variable = name;
        this.min = min;
        this.max = max;
    }
}

module.exports = { ConfigValueError };
