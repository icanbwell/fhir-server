const superagent = require('superagent');
const { logWarn } = require('../operations/common/logging');

const SCAN_PATH = '/v1/scans';

/**
 * @typedef {Object} ScanRequest
 * @property {Buffer} bytes decoded attachment bytes
 * @property {string} sha256 hex sha256 of bytes
 * @property {string} requestId correlation id only, no PHI
 * @property {string} [traceparent]
 * @property {string} authorization the caller's own `Authorization` header value; never logged
 * @property {string} [fairnessKey] whose write this is (the user); bounds one user's share of the scan slots. Without one the
 *           per-user cap does not apply, only the total limit
 * @property {number} [timeoutMs] overrides the configured timeout for this call (the time left in the budget)
 */

/**
 * @typedef {Object} ScanResult
 * @property {'clean'|'infected'|'unsupported'|'unavailable'|'timeout'|'too_large'|'invalid'|'dropped'} outcome
 * @property {string} [status] the scanner's own status
 * @property {string} [scanId]
 * @property {number} [retryAfterSeconds]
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
            logWarn('Attachment scanner call failed', { requestId, reason: timedOut ? 'timeout' : 'connection' });
            return { outcome: timedOut ? 'timeout' : 'unavailable', signal: 'failure' };
        }
        return this._interpret({ response, sha256, requestId });
    }

    _interpret ({ response, sha256, requestId }) {
        const status = response.status;
        if (status === 429) {
            const retryAfter = parseInt(response.headers['retry-after'], 10);
            return {
                outcome: 'unavailable',
                signal: 'neutral',
                ...(Number.isInteger(retryAfter) ? { retryAfterSeconds: retryAfter } : {})
            };
        }
        if (status === 413) {
            return { outcome: 'too_large', signal: 'neutral' };
        }
        if (status === 504) {
            return { outcome: 'timeout', signal: 'failure' };
        }
        if (status !== 201) {
            logWarn('Attachment scanner returned an unexpected status', { requestId, status });
            return { outcome: 'unavailable', signal: status >= 500 || status === 408 ? 'failure' : 'neutral' };
        }
        let body;
        try {
            body = JSON.parse(response.text);
        } catch {
            body = undefined;
        }
        if (!body || typeof body.status !== 'string') {
            logWarn('Attachment scanner returned a body that cannot be used', { requestId });
            return { outcome: 'unavailable', signal: 'neutral' };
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
        return { ...base, outcome: 'unavailable' };
    }
}

module.exports = { DocumentScannerClient };
