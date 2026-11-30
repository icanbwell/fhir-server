class SaturatedError extends Error {
    constructor () {
        super('Too many attachment scans are running');
        this.name = 'SaturatedError';
    }
}

/**
 * Bounds how many scans run at once in this process. A call beyond the limit fails at once; it is
 * never queued.
 */
class ConcurrencyLimiter {
    /**
     * @param {Object} params
     * @param {number} params.max
     */
    constructor ({ max }) {
        this.max = max;
        this.running = 0;
    }

    /**
     * @template T
     * @param {function(): Promise<T>} fn
     * @returns {Promise<T>}
     */
    async run (fn) {
        if (this.running >= this.max) {
            throw new SaturatedError();
        }
        this.running += 1;
        try {
            return await fn();
        } finally {
            this.running -= 1;
        }
    }
}

module.exports = { ConcurrencyLimiter, SaturatedError };
