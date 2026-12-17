const { assertTypeEquals } = require('../../../../utils/assertType');
const { FastDatabaseBulkInserter } = require('../../../../dataLayer/fastDatabaseBulkInserter');
const { VersionedWriter } = require('./versionedWriter');
const { WriteItem } = require('../../writeItem');
const { WriteContext } = require('../../writeContext');

/**
 * The writer for the `write` step of a write that must create the resource, never overwrite one
 * another request created first: it queues an insert that the flush rejects with a
 * `PreconditionFailedError` when the resource already exists. An update is queued the way the
 * versioned writer queues it.
 */
class RejectIfExistsWriter {
    /**
     * @param {FastDatabaseBulkInserter} databaseBulkInserter
     * @param {VersionedWriter} versionedWriter
     */
    constructor ({ databaseBulkInserter, versionedWriter }) {
        /**
         * @type {FastDatabaseBulkInserter}
         */
        this.databaseBulkInserter = databaseBulkInserter;
        assertTypeEquals(databaseBulkInserter, FastDatabaseBulkInserter);
        /**
         * @type {VersionedWriter}
         */
        this.versionedWriter = versionedWriter;
        assertTypeEquals(versionedWriter, VersionedWriter);
    }

    /**
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<void>}
     */
    async queueUpdateAsync ({ item, context }) {
        await this.versionedWriter.queueUpdateAsync({ item, context });
    }

    /**
     * Queues the item's document with `insertOneAsync`, the versioned writer's insert arguments,
     * `rejectIfExists` and the context's `smartMerge`.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<void>}
     */
    async queueInsertAsync ({ item, context }) {
        await this.databaseBulkInserter.insertOneAsync({
            ...this.versionedWriter.insertArgs({ item, context }),
            rejectIfExists: true,
            smartMerge: context.smartMerge
        });
    }
}

module.exports = {
    RejectIfExistsWriter
};
