const { assertTypeEquals } = require('../../../../utils/assertType');
const { PostRequestProcessor } = require('../../../../utils/postRequestProcessor');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { ParsedArgs } = require('../../../query/parsedArgs');
const { WritePipeline } = require('../../writePipeline');
const { WriteAuditor } = require('../../writeAuditor');
const { WriteContext } = require('../../writeContext');
const { WriteItem, WRITE_ITEM_STATUS } = require('../../writeItem');
const { IMPORT_WRITE_PROFILE, IMPORT_TASK_WRITE_PROFILE } = require('./profile');
const { ImportResponder } = require('./responder');
const { ImportTaskFlushRejectedError } = require('./importTaskFlushRejectedError');
const { ImportTaskAlreadyExistsError } = require('./importTaskAlreadyExistsError');
const { FhirResourceWriteSerializer } = require('../../../../fhir/fhirResourceWriteSerializer');
const { STORED_DOCUMENT_SERIALIZE_CONTEXT } = require('../../../../fhir/dates/dateSerializeContexts');

const BASE_VERSION = '4_0_0';
const PRECONDITION_FAILED_STATUS_CODE = 412;

/**
 * Writes one bulk-import Task on the shared write pipeline with the `import` profile, so the scope
 * check, the schema and meta checks, the access check, the smart merge and the bulk inserter flush
 * run as for any other import write. The write is audited (a rejected write as an error entry),
 * then the post-request tasks of its own request id run (the Task's history and change events)
 * and its request cache is cleared. It answers whether the Task reached the database: `false`
 * when a pipeline step rejected it (deterministic, not worth retrying), and it throws an
 * `ImportTaskFlushRejectedError` when the database flush rejected it (transient, the message is
 * retried; `isDuplicateKey` says another request created the same Task first). A Task profile's
 * insert that finds the Task already created throws an `ImportTaskAlreadyExistsError`.
 *
 * `writeAsync` looks the stored Task up the way every import write does. `writeWithStoredAsync`
 * takes the stored Task from its caller (null to insert) and looks nothing up, for a caller that
 * already read it with the read preference it needs, or knows it is new.
 */
class ImportTaskWriter {
    /**
     * @param {WritePipeline} writePipeline
     * @param {ImportResponder} importResponder
     * @param {WriteAuditor} writeAuditor
     * @param {PostRequestProcessor} postRequestProcessor
     * @param {RequestSpecificCache} requestSpecificCache
     */
    constructor ({
        writePipeline,
        importResponder,
        writeAuditor,
        postRequestProcessor,
        requestSpecificCache
    }) {
        /**
         * @type {WritePipeline}
         */
        this.writePipeline = writePipeline;
        assertTypeEquals(writePipeline, WritePipeline);
        /**
         * @type {ImportResponder}
         */
        this.importResponder = importResponder;
        assertTypeEquals(importResponder, ImportResponder);
        /**
         * @type {WriteAuditor}
         */
        this.writeAuditor = writeAuditor;
        assertTypeEquals(writeAuditor, WriteAuditor);
        /**
         * @type {PostRequestProcessor}
         */
        this.postRequestProcessor = postRequestProcessor;
        assertTypeEquals(postRequestProcessor, PostRequestProcessor);
        /**
         * @type {RequestSpecificCache}
         */
        this.requestSpecificCache = requestSpecificCache;
        assertTypeEquals(requestSpecificCache, RequestSpecificCache);
    }

    /**
     * Writes the Task, looking up its stored version in the database.
     * @param {import('../../../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {Object} task the Task resource, as JSON, with its updated fields applied
     * @returns {Promise<{written: boolean, failure: Object|null, savedTask: Object|null}>}
     *   `failure` is the rejected item's failure when `written` is false and `savedTask` the Task
     *   the pipeline built when it is true (null when nothing changed)
     * @throws {ImportTaskFlushRejectedError} when the flush rejected the write
     */
    async writeAsync ({ requestInfo, task }) {
        return await this._writeAsync({ profile: IMPORT_WRITE_PROFILE, requestInfo, task });
    }

    /**
     * Writes the Task against the stored Task the caller supplies, with no lookup of its own.
     * @param {import('../../../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {Object} task the Task resource, as JSON, with its updated fields applied
     * @param {Object|null} stored the stored Task as read from the database (serialized in place),
     *   or null when the Task is new
     * @returns {Promise<{written: boolean, failure: Object|null, savedTask: Object|null}>}
     * @throws {ImportTaskFlushRejectedError} when the flush rejected the write
     */
    async writeWithStoredAsync ({ requestInfo, task, stored }) {
        return await this._writeAsync({ profile: IMPORT_TASK_WRITE_PROFILE, requestInfo, task, stored });
    }

    /**
     * Flushes the queued write. Under the Task profile an insert refused because the Task exists
     * is answered as an `ImportTaskAlreadyExistsError`.
     * @param {Object} profile
     * @param {WriteContext} context
     * @param {string} taskId
     * @returns {Promise<Object[]>}
     */
    async _executeAsync ({ profile, context, taskId }) {
        try {
            return await this.writePipeline.executeAsync({ context });
        } catch (e) {
            if (
                profile === IMPORT_TASK_WRITE_PROFILE &&
                e?.statusCode === PRECONDITION_FAILED_STATUS_CODE
            ) {
                throw new ImportTaskAlreadyExistsError({ taskId });
            }
            throw e;
        }
    }

    /**
     * @param {Object} profile
     * @param {import('../../../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {Object} task
     * @param {Object|null} [stored] serialized in place as a stored document and set on the item
     *   before the pipeline runs
     * @returns {Promise<{written: boolean, failure: Object|null, savedTask: Object|null}>}
     */
    async _writeAsync ({ profile, requestInfo, task, stored }) {
        const { requestId } = requestInfo;
        const context = new WriteContext({
            requestInfo,
            base_version: BASE_VERSION,
            parsedArgs: new ParsedArgs({ base_version: BASE_VERSION }),
            smartMerge: true
        });
        const incoming = JSON.parse(JSON.stringify(task));
        delete incoming.meta?.versionId;
        const item = new WriteItem({ index: 0, incoming });
        if (stored !== undefined) {
            item.stored = FhirResourceWriteSerializer.serialize({
                obj: stored,
                context: STORED_DOCUMENT_SERIALIZE_CONTEXT
            });
        }
        try {
            await this.writePipeline.processAsync({ profile, context, items: [item] });
            const rejectedByPipeline = item.status === WRITE_ITEM_STATUS.FAILED;
            const executedResults = rejectedByPipeline
                ? []
                : await this._executeAsync({ profile, context, taskId: task.id });
            const results = this.importResponder.results({ items: [item], executedResults });
            await this.writeAuditor.auditAsync({ context, results });
            await this.postRequestProcessor.executeAsync({ requestId });
            if (rejectedByPipeline) {
                return { written: false, failure: item.failure, savedTask: null };
            }
            const rejected = (executedResults || []).find((result) => result && result.issue);
            if (rejected) {
                throw new ImportTaskFlushRejectedError({ taskId: task.id, issue: rejected.issue });
            }
            return { written: true, failure: null, savedTask: item.candidate };
        } finally {
            await this.requestSpecificCache.clearAsync({ requestId });
        }
    }
}

module.exports = {
    ImportTaskWriter
};
