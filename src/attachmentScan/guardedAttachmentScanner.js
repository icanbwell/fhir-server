const { BreakerOpenError } = require('./scannerCircuitBreaker');
const { SaturatedError } = require('./concurrencyLimiter');
const { logError } = require('../operations/common/logging');

/**
 * The `AttachmentScanner` used by the server: a scanner behind a concurrency limiter and a circuit
 * breaker. A saturated limiter or an open breaker is reported as an `unavailable` outcome.
 */
class GuardedAttachmentScanner {
    /**
     * @param {Object} params
     * @param {{scanAsync: function(Object): Promise<Object>}} params.scanner
     * @param {import('./concurrencyLimiter').ConcurrencyLimiter} params.limiter
     * @param {import('./scannerCircuitBreaker').ScannerCircuitBreaker} params.breaker
     */
    constructor ({ scanner, limiter, breaker }) {
        this.scanner = scanner;
        this.limiter = limiter;
        this.breaker = breaker;
    }

    /**
     * @param {import('./documentScannerClient').ScanRequest} request
     * @returns {Promise<import('./documentScannerClient').ScanResult>}
     */
    async scanAsync (request) {
        try {
            // wait for a slot within the request's own time budget, then give the scan what is left
            const started = Date.now();
            const budgetMs = request.timeoutMs;
            return await this.limiter.run(
                () => this.breaker.execute(() => this.scanner.scanAsync(
                    budgetMs === undefined ? request : { ...request, timeoutMs: budgetMs - (Date.now() - started) }
                )),
                request.fairnessKey,
                budgetMs
            );
        } catch (e) {
            if (e instanceof SaturatedError || e instanceof BreakerOpenError) {
                return { outcome: 'unavailable', signal: 'neutral' };
            }
            // an unexpected defect: say so (name and message only, never content), then fail closed
            logError('Attachment scanner failed unexpectedly', { error: `${e.name}: ${e.message}` });
            return { outcome: 'unavailable', signal: 'failure' };
        }
    }
}

module.exports = { GuardedAttachmentScanner };
