const MONGO_DUPLICATE_KEY_CODE = 11000;

/**
 * Returns whether the diagnostics of a flush issue, the JSON of the bulk write's errors, hold a
 * duplicate key error.
 * @param {string|undefined} diagnostics
 * @returns {boolean}
 */
const hasDuplicateKeyError = (diagnostics) => {
    try {
        const writeErrors = JSON.parse(diagnostics);
        return Array.isArray(writeErrors) && writeErrors.some((e) => e?.code === MONGO_DUPLICATE_KEY_CODE);
    } catch {
        return false;
    }
};

/**
 * Thrown by `ImportTaskWriter` when the database flush rejected the write of a Task. `issue` is
 * the flush result's issue and `isDuplicateKey` says whether the unique `_uuid` index rejected it,
 * which means another request created the same Task first.
 */
class ImportTaskFlushRejectedError extends Error {
    /**
     * @param {string} taskId
     * @param {Object} issue
     */
    constructor ({ taskId, issue }) {
        super(`Task ${taskId} write was rejected during flush: ${issue.diagnostics || issue.code}`);
        this.name = 'ImportTaskFlushRejectedError';
        /**
         * @type {Object}
         */
        this.issue = issue;
        /**
         * @type {boolean}
         */
        this.isDuplicateKey = hasDuplicateKeyError(issue.diagnostics);
    }
}

module.exports = {
    ImportTaskFlushRejectedError
};
