const { removeNull } = require('../../utils/nullRemover');
const { buildOperationOutcome, buildOperationOutcomeFromIssues } = require('../../utils/operationOutcomeBuilder');

// Byte offset rather than a decimal line number: bulk import splits large files into
// byte ranges processed independently, and a within-range line counter resets to 1 for
// every range, so it can't identify a line's true position in the original file. An
// absolute byte offset is unambiguous no matter how the file was split.
const SOURCE_BYTE_OFFSET_EXTENSION_URL = 'https://www.icanbwell.com/source-byte-offset';

class MergeResultEntry {
    /**
     * constructor
     * @param {OperationOutcome|null|undefined} [operationOutcome]
     * @param {OperationOutcomeIssue|null|undefined} [issue]
     * @param {boolean} created
     * @param {string} id
     * @param {string} uuid
     * @param {string} resourceType
     * @param {boolean} updated
     * @param {string} sourceAssigningAuthority
     * @param {number|undefined} [sourceByteOffset] - absolute byte offset of the source NDJSON
     *   line this entry came from (bulk import only); used to restore output ordering to match
     *   the source file. Not part of toJSON() -- internal-only, doesn't change the NDJSON schema.
     * @param {Object|null|undefined} [savedResource] - the document a lost versioned write saved
     *   when the bulk inserter replayed it, so a caller can answer with what is stored instead of
     *   what it queued. Not part of toJSON() -- internal-only, never serialized.
     */
    constructor (
        {
            operationOutcome,
            issue,
            created,
            id,
            uuid,
            resourceType,
            updated,
            sourceAssigningAuthority,
            sourceByteOffset,
            savedResource
        }
    ) {
        /**
         * @type {OperationOutcome|null|undefined}
         */
        this.operationOutcome = operationOutcome;
        /**
         * @type {OperationOutcomeIssue|null|undefined}
         */
        this.issue = issue;
        /**
         * @type {boolean}
         */
        this.created = created;
        /**
         * @type {string}
         */
        this.id = id;
        /**
         * @type {string}
         */
        this._uuid = uuid;
        /**
         * @type {string}
         */
        this.resourceType = resourceType;
        /**
         * @type {boolean}
         */
        this.updated = updated;
        /**
         * @type {string}
         */
        this._sourceAssigningAuthority = sourceAssigningAuthority;
        /**
         * @type {number|undefined}
         */
        this.sourceByteOffset = sourceByteOffset;
        if (savedResource) {
            /**
             * @type {Object}
             */
            this.savedResource = savedResource;
        }
    }

    toJSON () {
        return removeNull(
            {
                operationOutcome: this.operationOutcome,
                issue: this.issue,
                created: this.created,
                id: this.id,
                uuid: this._uuid,
                resourceType: this.resourceType,
                updated: this.updated,
                sourceAssigningAuthority: this._sourceAssigningAuthority
            }
        );
    }

    /**
     * Records which line of a bulk import source file this entry belongs to: sets sourceByteOffset
     * (used to keep the output in source order) and adds the source-byte-offset extension to the
     * issue, so a caller can match the entry to its line the same way as for entries built by
     * createFromError
     * @param {number|undefined} sourceByteOffset absolute byte offset of the source NDJSON line
     * @return {MergeResultEntry}
     */
    withSourceByteOffset (sourceByteOffset) {
        if (sourceByteOffset === undefined || sourceByteOffset === null) {
            return this;
        }
        this.sourceByteOffset = sourceByteOffset;
        const issues = new Set([this.issue, this.operationOutcome?.issue?.[0]].filter(Boolean));
        for (const issue of issues) {
            const extensions = Array.isArray(issue.extension) ? issue.extension : [];
            if (!extensions.some((e) => e.url === SOURCE_BYTE_OFFSET_EXTENSION_URL)) {
                issue.extension = [
                    ...extensions,
                    { url: SOURCE_BYTE_OFFSET_EXTENSION_URL, valueInteger: sourceByteOffset }
                ];
            }
        }
        return this;
    }

    /**
     * Creates a MergeResultEntry from an error
     * @param {Error} error
     * @param {Resource} resource
     * @param {number|undefined} [sourceByteOffset] - absolute byte offset of the source NDJSON
     *   line in its original file, e.g. for bulk import errors
     * @return {MergeResultEntry}
     */
    static createFromError ({ error, resource, sourceByteOffset }) {
        /**
         * @type {OperationOutcome}
         */
        const operationOutcome = buildOperationOutcome({
            ...(sourceByteOffset !== undefined && {
                extension: [{ url: SOURCE_BYTE_OFFSET_EXTENSION_URL, valueInteger: sourceByteOffset }]
            }),
            severity: 'error',
            code: 'exception',
            details: {
                text: error.message
            },
            diagnostics: error.message,
            expression: [
                resource.resourceType
            ]
        });
        const issue = (operationOutcome.issue && operationOutcome.issue.length > 0) ? operationOutcome.issue[0] : null;
        const mergeResultEntry = new MergeResultEntry(
            {
                id: resource.id,
                uuid: resource._uuid,
                sourceAssigningAuthority: resource._sourceAssigningAuthority,
                created: false,
                updated: false,
                issue,
                operationOutcome,
                resourceType: resource.resourceType,
                sourceByteOffset
            }
        );
        return mergeResultEntry;
    }

    /**
     * Creates a MergeResultEntry from a 403 error, keeping the error's own issue (code `forbidden`)
     * as a scope-denied entry does, so a client can tell a refusal from a server exception
     * @param {Error & {issue: Object[]}} error
     * @param {Resource} resource
     * @return {MergeResultEntry}
     */
    static createFromForbiddenError ({ error, resource }) {
        const operationOutcome = buildOperationOutcomeFromIssues(error.issue);
        return new MergeResultEntry({
            id: resource.id,
            uuid: resource._uuid,
            sourceAssigningAuthority: resource._sourceAssigningAuthority,
            created: false,
            updated: false,
            issue: operationOutcome.issue?.[0] ?? null,
            operationOutcome,
            resourceType: resource.resourceType
        });
    }

    /**
     * Creates the MergeResultEntry for an error thrown while merging a resource: the details text
     * holds the resource as JSON, the diagnostics hold the error and the expression is
     * `<resourceType>/<id>`.
     * @param {Error} error
     * @param {Resource} resource
     * @param {string} resourceType
     * @return {MergeResultEntry}
     */
    static createFromMergeException ({ error, resource, resourceType }) {
        /**
         * @type {OperationOutcome}
         */
        const operationOutcome = buildOperationOutcome({
            severity: 'error',
            code: 'exception',
            details: {
                text: 'Error merging: ' + JSON.stringify(resource)
            },
            diagnostics: error.toString(),
            expression: [
                resource.resourceType + '/' + resource.id
            ]
        });
        return new MergeResultEntry({
            id: resource.id,
            uuid: resource._uuid,
            sourceAssigningAuthority: resource._sourceAssigningAuthority,
            resourceType,
            created: false,
            updated: false,
            issue: (operationOutcome.issue && operationOutcome.issue.length > 0) ? operationOutcome.issue[0] : null,
            operationOutcome
        });
    }
}

module.exports = {
    MergeResultEntry
};
