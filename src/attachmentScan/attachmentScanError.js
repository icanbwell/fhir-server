const { ServerError } = require('../middleware/fhir/utils/server.error');

const ATTACHMENT_SCAN_CODING_SYSTEM = 'urn:bwell:attachment-scan';

const ATTACHMENT_SCAN_CODES = Object.freeze({
    MALWARE_DETECTED: 'MALWARE_DETECTED',
    ATTACHMENT_UNSCANNABLE: 'ATTACHMENT_UNSCANNABLE',
    ATTACHMENT_TOO_LARGE: 'ATTACHMENT_TOO_LARGE',
    ATTACHMENT_INVALID: 'ATTACHMENT_INVALID',
    SCANNER_UNAVAILABLE: 'SCANNER_UNAVAILABLE',
    SCAN_TIMEOUT: 'SCAN_TIMEOUT'
});

/**
 * How each scan outcome is reported. The texts are fixed strings: an outcome never carries
 * attachment content, file names or titles.
 */
const OUTCOMES = Object.freeze({
    infected: {
        statusCode: 422,
        issueType: 'invalid',
        code: ATTACHMENT_SCAN_CODES.MALWARE_DETECTED,
        text: 'The attachment was rejected because it contains malware'
    },
    unsupported: {
        statusCode: 422,
        issueType: 'invalid',
        code: ATTACHMENT_SCAN_CODES.ATTACHMENT_UNSCANNABLE,
        text: 'The attachment was rejected because it could not be scanned'
    },
    too_large: {
        statusCode: 413,
        issueType: 'too-long',
        code: ATTACHMENT_SCAN_CODES.ATTACHMENT_TOO_LARGE,
        text: 'The attachment was rejected because it is too large to scan'
    },
    invalid: {
        statusCode: 400,
        issueType: 'invalid',
        code: ATTACHMENT_SCAN_CODES.ATTACHMENT_INVALID,
        text: 'The attachment data is not valid base64'
    },
    unavailable: {
        statusCode: 503,
        issueType: 'transient',
        code: ATTACHMENT_SCAN_CODES.SCANNER_UNAVAILABLE,
        text: 'The attachment could not be scanned right now, retry later'
    },
    timeout: {
        statusCode: 504,
        issueType: 'timeout',
        code: ATTACHMENT_SCAN_CODES.SCAN_TIMEOUT,
        text: 'The attachment scan did not finish in time, retry later'
    }
});

/**
 * A write was refused because an attachment was not cleared by the malware scan.
 */
class AttachmentScanError extends ServerError {
    /**
     * @param {Object} params
     * @param {number} params.statusCode
     * @param {string} params.issueType FHIR issue type
     * @param {string} params.code stable machine code
     * @param {string} params.text fixed message
     * @param {number} [params.retryAfterSeconds]
     */
    constructor ({ statusCode, issueType, code, text, retryAfterSeconds }) {
        super(text, {
            statusCode,
            issue: [
                {
                    severity: 'error',
                    code: issueType,
                    details: {
                        text,
                        coding: [{ system: ATTACHMENT_SCAN_CODING_SYSTEM, code }]
                    }
                }
            ]
        });
        // ServerError resets the prototype to its own; restore it so instanceof works for callers.
        Object.setPrototypeOf(this, AttachmentScanError.prototype);
        this.name = 'AttachmentScanError';
        this.logLevel = 'info';
        /** @type {Object<string, string>} */
        this.headers = retryAfterSeconds === undefined ? {} : { 'Retry-After': String(retryAfterSeconds) };
    }

    /**
     * @param {string} outcome one of infected, unsupported, too_large, invalid, unavailable, timeout;
     *        any other value is reported as scanner unavailable
     * @param {{retryAfterSeconds?: number}} [options]
     * @returns {AttachmentScanError}
     */
    static fromOutcome (outcome, { retryAfterSeconds } = {}) {
        const mapped = Object.hasOwn(OUTCOMES, outcome) ? OUTCOMES[outcome] : OUTCOMES.unavailable;
        return new AttachmentScanError({ ...mapped, retryAfterSeconds });
    }
}

/**
 * The response headers an error may set: `Retry-After` of an attachment scan error, or of a 503 that
 * carries a finite `retryAfterSeconds`. Headers of any other error are never copied to a response.
 * @param {Error} error
 * @returns {Object<string, string>}
 */
function responseHeadersForError (error) {
    if (error instanceof AttachmentScanError) {
        return error.headers;
    }
    if (error && error.statusCode === 503 && Number.isInteger(error.retryAfterSeconds) && error.retryAfterSeconds >= 0) {
        return { 'Retry-After': String(error.retryAfterSeconds) };
    }
    return {};
}

module.exports = {
    AttachmentScanError,
    ATTACHMENT_SCAN_CODES,
    ATTACHMENT_SCAN_CODING_SYSTEM,
    responseHeadersForError
};
