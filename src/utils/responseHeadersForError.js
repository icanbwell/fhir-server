const { AttachmentScanError } = require('../attachmentScan/attachmentScanError');
const { retryAfterHeaders } = require('./httpErrors');

const SERVICE_UNAVAILABLE_STATUS = 503;

/**
 * The response headers an error may set: `Retry-After` of an attachment scan error, or of a 503 that
 * carries `retryAfterSeconds`. Headers of any other error are never copied to a response.
 * @param {Error} error
 * @returns {Object<string, string>}
 */
function responseHeadersForError (error) {
    if (error instanceof AttachmentScanError) {
        return error.headers;
    }
    if (error && error.statusCode === SERVICE_UNAVAILABLE_STATUS) {
        return retryAfterHeaders(error.retryAfterSeconds);
    }
    return {};
}

module.exports = { responseHeadersForError };
