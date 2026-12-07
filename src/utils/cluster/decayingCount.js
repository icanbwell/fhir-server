/**
 * Below this the decayed count reads as exactly 0. Geometric decay alone only reaches 0 when the
 * float underflows, about a thousand half-lives later, and a tiny leftover value would still
 * break ties between otherwise equal workers.
 */
const FADED_THRESHOLD = 0.01;

/**
 * A count that halves every `halfLifeMs`, so recent events weigh more than old ones and the
 * value falls back to 0 once events stop.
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
     * @returns {number} the decayed count at the current time, or exactly 0 once it is below
     *  FADED_THRESHOLD
     */
    value() {
        const elapsedMs = Math.max(0, this.now() - this.updatedAt);
        const decayed = this.count * Math.pow(0.5, elapsedMs / this.halfLifeMs);
        return decayed < FADED_THRESHOLD ? 0 : decayed;
    }
}

module.exports = {
    FADED_THRESHOLD,
    DecayingCount
};
