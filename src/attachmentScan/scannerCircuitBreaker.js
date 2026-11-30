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
 */
class ScannerCircuitBreaker {
    /**
     * @param {Object} params
     * @param {number} params.failures
     * @param {number} params.openMs
     * @param {function(): number} [params.now]
     */
    constructor ({ failures, openMs, now = Date.now }) {
        this.failures = failures;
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
     * @template {{signal: 'success'|'failure'|'neutral'}} T
     * @param {function(): Promise<T>} fn
     * @returns {Promise<T>}
     */
    async execute (fn) {
        const state = this.state;
        if (state === 'open' || (state === 'half-open' && this.probeInFlight)) {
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
            this._recordFailure(isProbe);
            throw e;
        } finally {
            if (isProbe) {
                this.probeInFlight = false;
            }
        }
        if (result.signal === 'failure') {
            this._recordFailure(isProbe);
        } else if (result.signal === 'success') {
            const wasOpen = this.openedAt !== null;
            this.consecutiveFailures = 0;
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

    _recordFailure (isProbe) {
        this.consecutiveFailures += 1;
        if (isProbe || this.consecutiveFailures >= this.failures) {
            const wasClosed = this.openedAt === null;
            this.openedAt = this.now();
            if (wasClosed || isProbe) {
                this._transition('open');
            }
        }
    }
}

module.exports = { ScannerCircuitBreaker, BreakerOpenError };
