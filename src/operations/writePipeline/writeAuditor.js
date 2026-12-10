const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { AuditLogger } = require('../../utils/auditLogger');
const { PostRequestProcessor } = require('../../utils/postRequestProcessor');
const { RethrownError } = require('../../utils/rethrownError');
const { groupByLambda } = require('../../utils/list.util');
const { AUTH_USER_TYPES } = require('../../constants');

/**
 * Writes the AuditEvents for one write request, the same way for every operation the pipeline
 * runs: from the request's result entries, in a post-request task.
 */
class WriteAuditor {
    /**
     * Takes the audit logger that writes the AuditEvents and the post-request processor that runs
     * the audit task.
     * @param {AuditLogger} auditLogger
     * @param {PostRequestProcessor} postRequestProcessor
     */
    constructor ({ auditLogger, postRequestProcessor }) {
        /**
         * @type {AuditLogger}
         */
        this.auditLogger = auditLogger;
        assertTypeEquals(auditLogger, AuditLogger);
        /**
         * @type {PostRequestProcessor}
         */
        this.postRequestProcessor = postRequestProcessor;
        assertTypeEquals(postRequestProcessor, PostRequestProcessor);
    }

    /**
     * Audits write result entries in the shape the bulk inserter returns (`resourceType`, `id`,
     * `_uuid`, `created`, `updated` and `issue`), in a post-request task for the request. Per
     * resource type, it logs one `create` audit with the `_uuid`s of the created entries and one
     * `update` audit with those of the updated entries, then one error audit per entry with an
     * `issue`: 413 for a `too-long` issue, 403 for a `forbidden` issue of a delegated request, and
     * 400 otherwise. AuditEvent resources get error audits but no success audits. An error while queueing the task is rethrown as a `RethrownError`.
     * @param {import('./writeContext').WriteContext} context
     * @param {Object[]} results
     * @returns {Promise<void>}
     */
    async auditAsync ({ context, results }) {
        const { requestInfo } = context;
        try {
            assertIsValid(requestInfo);
            this.postRequestProcessor.add({
                requestId: requestInfo.requestId,
                fnTask: async () => {
                    /**
                     * @type {Object}
                     */
                    const groupByResourceType = groupByLambda(results, (result) => {
                        return result.resourceType;
                    });
                    for (const [resourceType, resultsForResourceType] of Object.entries(
                        groupByResourceType
                    )) {
                        await this.auditResourceTypeAsync({
                            context,
                            resourceType,
                            results: resultsForResourceType
                        });
                    }
                }
            });
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Audits the result entries of one resource type: the `create` and `update` audits, unless the
     * type is AuditEvent, then one error audit per entry with an `issue`: 403 `Forbidden` for a
     * `forbidden` issue of a delegated request, 413 for `too-long`, 400 `Bad Request` otherwise.
     * @param {import('./writeContext').WriteContext} context
     * @param {string} resourceType
     * @param {Object[]} results
     * @returns {Promise<void>}
     */
    async auditResourceTypeAsync ({ context, resourceType, results }) {
        const { requestInfo, base_version, parsedArgs } = context;
        if (resourceType !== 'AuditEvent') {
            /**
             * @type {Object[]}
             */
            const createdItems = results.filter((r) => r.created === true);
            /**
             * @type {Object[]}
             */
            const updatedItems = results.filter((r) => r.updated === true);
            if (createdItems.length > 0) {
                await this.auditLogger.logAuditEntryAsync({
                    requestInfo,
                    base_version,
                    resourceType,
                    operation: 'create',
                    args: parsedArgs.getRawArgs(),
                    ids: createdItems.map((r) => r._uuid)
                });
            }
            if (updatedItems.length > 0) {
                await this.auditLogger.logAuditEntryAsync({
                    requestInfo,
                    base_version,
                    resourceType,
                    operation: 'update',
                    args: parsedArgs.getRawArgs(),
                    ids: updatedItems.map((r) => r._uuid)
                });
            }
        }
        const isDelegated = requestInfo.userType === AUTH_USER_TYPES.delegatedUser;
        for (const entry of results.filter((r) => r.issue)) {
            const isRefused = isDelegated && entry.issue?.code === 'forbidden';
            await this.auditLogger.logErrorAuditEntryAsync({
                requestInfo,
                resourceType,
                errorCode: isRefused ? 403 : entry.issue?.code === 'too-long' ? 413 : 400,
                errorMessage: `${resourceType}/${entry.id}: ${isRefused ? 'Forbidden' : 'Bad Request'}`
            });
        }
    }
}

module.exports = {
    WriteAuditor
};
