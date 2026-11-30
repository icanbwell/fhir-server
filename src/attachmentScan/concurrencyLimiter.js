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
     * @param {number} params.max scans in flight at once
     * @param {number} [params.maxPerKey] scans in flight for one key (a user); defaults to max
     */
    constructor ({ max, maxPerKey = max }) {
        this.max = max;
        this.maxPerKey = maxPerKey;
        this.running = 0;
        /** @type {Map<string, number>} */
        this.runningByKey = new Map();
    }

    /**
     * @template T
     * @param {function(): Promise<T>} fn
     * @param {string} [key] whose scan this is; one key cannot hold more than `maxPerKey` slots
     * @returns {Promise<T>}
     */
    async run (fn, key) {
        const keyed = key !== undefined && key !== null;
        if (this.running >= this.max || (keyed && (this.runningByKey.get(key) ?? 0) >= this.maxPerKey)) {
            throw new SaturatedError();
        }
        this.running += 1;
        if (keyed) {
            this.runningByKey.set(key, (this.runningByKey.get(key) ?? 0) + 1);
        }
        try {
            return await fn();
        } finally {
            this.running -= 1;
            if (keyed) {
                const left = this.runningByKey.get(key) - 1;
                if (left > 0) {
                    this.runningByKey.set(key, left);
                } else {
                    this.runningByKey.delete(key);
                }
            }
        }
    }
}

module.exports = { ConcurrencyLimiter, SaturatedError };
