const superagent = require('superagent');
const { logWarn } = require('../operations/common/logging');
const { trace, SpanStatusCode } = require('@opentelemetry/api');
const metrics = require('../utils/metrics');

const tracer = trace.getTracer('document-scanner-client', '1.0.0');

const SCAN_PATH = '/v1/scans';

/** Longest Retry-After the server passes on to a client, in seconds. */
const MAX_RETRY_AFTER_SECONDS = 3600;

/**
 * @typedef {Object} ScanRequest
 * @property {Buffer} bytes decoded attachment bytes
 * @property {string} sha256 hex sha256 of bytes
 * @property {function(): Promise<{bytes: Buffer, sha256: string}>} [decodeAsync] decodes the bytes once a scan slot is
 *           held (the guarded scanner calls it); the client itself only receives the decoded `bytes`
 * @property {string} requestId correlation id only, no PHI
 * @property {string} [traceparent]
 * @property {string} authorization the caller's own `Authorization` header value; never logged
 * @property {string} [fairnessKey] whose write this is (the user); bounds one user's share of the scan slots. Without one the
 *           per-user cap does not apply, only the total limit
 * @property {number} [timeoutMs] overrides the configured timeout for this call (the time left in the budget)
 */

/**
 * @typedef {Object} ScanResult
 * @property {'clean'|'infected'|'unsupported'|'unavailable'|'timeout'|'too_large'} outcome the scanner's verdict; the manager adds `invalid` (bad base64) and `dropped` (a shadow scan not run) itself
 * @property {string} [status] the scanner's own status
 * @property {string} [scanId]
 * @property {number} [retryAfterSeconds]
 * @property {string} [reason] why an unavailable/timeout outcome happened (a fixed label, never content)
 * @property {'success'|'failure'|'neutral'} signal what the result says about the scanner's health
 */

/**
 * The `AttachmentScanner` adapter for document-scanner: one synchronous `POST /v1/scans` with the
 * raw bytes. It resolves for every scanner outcome and never rejects for them. Only a 201 whose
 * `clean` is true, whose `status` is `clean` and whose `sha256` matches the one sent is clean.
 */
class DocumentScannerClient {
    /**
     * @param {Object} params
     * @param {{url: string, timeoutMs: number}} params.config
     */
    constructor ({ config }) {
        this.url = `${config.url}${SCAN_PATH}`;
        this.timeoutMs = config.timeoutMs;
    }

    /**
     * @param {ScanRequest} request
     * @returns {Promise<ScanResult>}
     */
    async scanAsync ({ bytes, sha256, requestId, traceparent, authorization, timeoutMs = this.timeoutMs }) {
        if (!(timeoutMs >= 1)) {
            // a timeout of 0 means no timer to superagent: never call without one
            return { outcome: 'timeout', signal: 'neutral', reason: 'budget_exhausted' };
        }
        return tracer.startActiveSpan('document_scanner.scan', {
            // sizes and ids only: never bytes, names or tokens
            attributes: { 'attachment_scan.bytes': bytes?.length ?? 0, 'attachment_scan.request_id': requestId }
        }, async (span) => {
            try {
                const result = await this._callAsync({ bytes, sha256, requestId, traceparent, authorization, timeoutMs });
                span.setAttribute('attachment_scan.outcome', result.outcome);
                if (result.reason) {
                    span.setAttribute('attachment_scan.reason', result.reason);
                }
                if (result.signal === 'failure') {
                    span.setStatus({ code: SpanStatusCode.ERROR });
                }
                return result;
            } finally {
                span.end();
            }
        });
    }

    async _callAsync ({ bytes, sha256, requestId, traceparent, authorization, timeoutMs }) {
        let response;
        try {
            let call = superagent
                .post(this.url)
                .set('Authorization', authorization)
                .set('Content-Type', 'application/octet-stream')
                .set('X-Content-SHA256', sha256)
                .redirects(0)
                .ok(() => true)
                .timeout({ response: timeoutMs, deadline: timeoutMs });
            if (traceparent) {
                call = call.set('traceparent', traceparent);
            }
            response = await call.send(bytes);
        } catch (e) {
            const timedOut = e.timeout === true || e.code === 'ECONNABORTED';
            logWarn('Attachment scanner call failed', {
                requestId, reason: timedOut ? 'timeout' : 'connection', cause: e.code ?? e.name
            });
            return { outcome: timedOut ? 'timeout' : 'unavailable', signal: 'failure', reason: timedOut ? 'timeout' : 'connection' };
        }
        return this._interpret({ response, sha256, requestId });
    }

    _interpret ({ response, sha256, requestId }) {
        const status = response.status;
        metrics.recordAttachmentScannerResponse(status);
        if (status === 429) {
            const retryAfter = parseInt(response.headers['retry-after'], 10);
            return {
                outcome: 'unavailable',
                signal: 'neutral',
                reason: 'scanner_busy',
                ...(Number.isInteger(retryAfter) && retryAfter >= 0
                    ? { retryAfterSeconds: Math.min(retryAfter, MAX_RETRY_AFTER_SECONDS) }
                    : {})
            };
        }
        if (status === 413) {
            return { outcome: 'too_large', signal: 'neutral' };
        }
        if (status === 504) {
            return { outcome: 'timeout', signal: 'failure', reason: 'timeout' };
        }
        if (status !== 201) {
            logWarn('Attachment scanner returned an unexpected status', { requestId, status });
            return { outcome: 'unavailable', signal: status >= 500 || status === 408 ? 'failure' : 'neutral', reason: 'unexpected_status' };
        }
        let body;
        try {
            body = JSON.parse(response.text);
        } catch {
            body = undefined;
        }
        if (!body || typeof body.status !== 'string') {
            logWarn('Attachment scanner returned a body that cannot be used', { requestId });
            return { outcome: 'unavailable', signal: 'neutral', reason: 'unusable_body' };
        }
        const base = { status: body.status, scanId: body.scanId, signal: 'neutral' };
        if (body.clean === true && body.status === 'clean' && body.sha256 === sha256) {
            return { ...base, outcome: 'clean', signal: 'success' };
        }
        if (body.clean === false && body.status === 'infected') {
            return { ...base, outcome: 'infected', signal: 'success' };
        }
        if (body.clean === false && body.status === 'unsupported') {
            return { ...base, outcome: 'unsupported', signal: 'success' };
        }
        logWarn('Attachment scanner returned a verdict that is not understood', {
            requestId, status: body.status, clean: body.clean === true
        });
        return { ...base, outcome: 'unavailable', reason: 'unknown_verdict' };
    }
}

module.exports = { DocumentScannerClient };
