const { logWarn } = require('../operations/common/logging');
const metrics = require('../utils/metrics');

class BreakerOpenError extends Error {
    constructor () {
        super('The attachment scanner circuit is open');
        this.name = 'BreakerOpenError';
    }
}

/**
 * A small in-process circuit breaker. The wrapped function returns `{ signal }` where signal is
 * `success` (resets the failure count), `failure` (counts), or `neutral` (changes nothing). A thrown
 * error counts as a failure. After `failures` consecutive failures the breaker refuses calls for
 * `openMs`, then lets one probe through: its success closes the breaker, its failure reopens it.
 * The failures that open it must come from at least `minDistinctKeys` different keys (users), so one
 * caller whose files make the scanner fail cannot shut the scanner for every other caller of the process.
 */
class ScannerCircuitBreaker {
    /**
     * @param {Object} params
     * @param {number} params.failures
     * @param {number} params.openMs
     * @param {function(): number} [params.now]
     * @param {number} [params.minDistinctKeys] callers whose failures it takes to open the breaker
     */
    constructor ({ failures, openMs, now = Date.now, minDistinctKeys = 2 }) {
        this.failures = failures;
        this.minDistinctKeys = minDistinctKeys;
        /** @type {Set<string>} the callers behind the current run of consecutive failures */
        this.failureKeys = new Set();
        this.openMs = openMs;
        this.now = now;
        this.consecutiveFailures = 0;
        /** @type {number|null} */
        this.openedAt = null;
        this.probeInFlight = false;
    }

    /**
     * @returns {'closed'|'open'|'half-open'}
     */
    get state () {
        if (this.openedAt === null) {
            return 'closed';
        }
        return this.now() - this.openedAt >= this.openMs ? 'half-open' : 'open';
    }

    /**
     * Whether a call would be let through right now. A caller can check this before it does costly
     * work (decoding an attachment) that a refused call would waste.
     * @returns {boolean}
     */
    allowsCall () {
        const state = this.state;
        return !(state === 'open' || (state === 'half-open' && this.probeInFlight));
    }

    /**
     * @template {{signal: 'success'|'failure'|'neutral'}} T
     * @param {function(): Promise<T>} fn
     * @param {string} [key] the caller (user) this call is for
     * @returns {Promise<T>}
     */
    async execute (fn, key = 'unknown') {
        const state = this.state;
        if (!this.allowsCall()) {
            throw new BreakerOpenError();
        }
        const isProbe = state === 'half-open';
        if (isProbe) {
            this.probeInFlight = true;
        }
        let result;
        try {
            result = await fn();
        } catch (e) {
            this._recordFailure(isProbe, key);
            throw e;
        } finally {
            if (isProbe) {
                this.probeInFlight = false;
            }
        }
        if (result.signal === 'failure') {
            this._recordFailure(isProbe, key);
        } else if (result.signal === 'success') {
            const wasOpen = this.openedAt !== null;
            this.consecutiveFailures = 0;
            this.failureKeys.clear();
            this.openedAt = null;
            if (wasOpen) {
                this._transition('closed');
            }
        } else if (isProbe) {
            // a neutral probe says nothing about the scanner; allow another probe
            this.openedAt = this.now() - this.openMs;
        }
        return result;
    }

    _transition (state) {
        metrics.recordAttachmentScanBreakerTransition(state);
        logWarn('Attachment scanner circuit breaker changed state', { state });
    }

    _recordFailure (isProbe, key) {
        this.consecutiveFailures += 1;
        this.failureKeys.add(key);
        if (isProbe || (this.consecutiveFailures >= this.failures && this.failureKeys.size >= this.minDistinctKeys)) {
            const wasClosed = this.openedAt === null;
            this.openedAt = this.now();
            if (wasClosed || isProbe) {
                this._transition('open');
            }
        }
    }
}

module.exports = { ScannerCircuitBreaker, BreakerOpenError };
