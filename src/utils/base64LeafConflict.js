const { ServerError } = require('../middleware/fhir/utils/server.error');

const OPTION_FIELDS = ['resourceType', 'reason', 'path'];

/**
 * A write cannot tell which attachment of the stored version an attachment of the request is, or
 * would put its bytes over those of another writer. Nothing is written: the request is answered
 * with 409 and can be sent again over the version that is stored now.
 */
class Base64LeafConflict extends ServerError {
    /**
     * @param {string} message - holds no attachment data
     * @param {Object} [options] - what to attach to the error (resource type, reason, path)
     */
    constructor (message, options = {}) {
        super(message, {
            statusCode: 409,
            issue: [
                {
                    severity: 'error',
                    code: 'conflict',
                    details: { text: message }
                }
            ]
        });
        // ServerError sets its own prototype, which would make `instanceof` fail for this class
        Object.setPrototypeOf(this, Base64LeafConflict.prototype);
        this.name = 'Base64LeafConflict';
        this.logLevel = 'info';
        // only what tells which attachment, so the options cannot change the answer
        for (const key of OPTION_FIELDS) {
            if (options[key] !== undefined) {
                this[key] = options[key];
            }
        }
    }
}

module.exports = {
    Base64LeafConflict
};
