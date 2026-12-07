/**
 * A count that halves every `halfLifeMs`, so recent events weigh more than old ones and the
 * value falls back towards 0 once events stop.
 */
class DecayingCount {
    /**
     * @param {Object} params
     * @param {number} params.halfLifeMs
     * @param {() => number} [params.now]
     */
    constructor({ halfLifeMs, now = Date.now }) {
        if (!(halfLifeMs > 0)) {
            throw new Error('halfLifeMs must be a positive number');
        }
        this.halfLifeMs = halfLifeMs;
        this.now = now;
        this.count = 0;
        this.updatedAt = now();
    }

    /**
     * Adds one event at the current time.
     */
    increment() {
        this.count = this.value() + 1;
        this.updatedAt = this.now();
    }

    /**
     * @returns {number} the decayed count at the current time
     */
    value() {
        const elapsedMs = Math.max(0, this.now() - this.updatedAt);
        return this.count * Math.pow(0.5, elapsedMs / this.halfLifeMs);
    }
}

module.exports = {
    DecayingCount
};
