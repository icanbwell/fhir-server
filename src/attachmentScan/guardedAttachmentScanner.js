const { BreakerOpenError } = require('./scannerCircuitBreaker');
const { SaturatedError } = require('./concurrencyLimiter');
const { logError } = require('../operations/common/logging');
const { AttachmentScanError } = require('./attachmentScanError');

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
            // wait for a slot within the request's own time budget, then decode (so a waiting scan holds
            // no decoded copy of its bytes) and give the scan what is left
            const started = Date.now();
            const budgetMs = request.timeoutMs;
            return await this.limiter.run(
                async () => {
                    const remainingMs = budgetMs === undefined ? undefined : budgetMs - (Date.now() - started);
                    if (remainingMs !== undefined && remainingMs <= 0) {
                        // the caller's own budget ran out while it waited: nothing about the scanner
                        return { outcome: 'timeout', signal: 'neutral', reason: 'budget_exhausted' };
                    }
                    if (!this.breaker.allowsCall()) {
                        // decoding up to 25 MiB for a call the breaker will refuse only burns CPU during an outage
                        return { outcome: 'unavailable', signal: 'neutral', reason: 'breaker_open' };
                    }
                    const { bytes, sha256 } = request.decodeAsync ? await request.decodeAsync() : request;
                    const { decodeAsync, ...rest } = request;
                    return await this.breaker.execute(() => this.scanner.scanAsync({
                        ...rest,
                        bytes,
                        sha256,
                        ...(remainingMs === undefined ? {} : { timeoutMs: remainingMs })
                    }), request.fairnessKey);
                },
                request.fairnessKey,
                budgetMs
            );
        } catch (e) {
            if (e instanceof AttachmentScanError) {
                // the attachment itself is not valid: the caller reports it
                throw e;
            }
            if (e instanceof SaturatedError) {
                return { outcome: 'unavailable', signal: 'neutral', reason: 'saturated' };
            }
            if (e instanceof BreakerOpenError) {
                return { outcome: 'unavailable', signal: 'neutral', reason: 'breaker_open' };
            }
            // an unexpected defect: say so (name and message only, never content), then fail closed
            logError('Attachment scanner failed unexpectedly', { error: `${e.name}: ${e.message}` });
            return { outcome: 'unavailable', signal: 'failure', reason: 'unexpected_error' };
        }
    }
}

module.exports = { GuardedAttachmentScanner };
