const moment = require('moment');
const { copyDocument } = require('../../utils/copyDocument');
const { FhirResourceWriteSerializer } = require('../../fhir/fhirResourceWriteSerializer');
const { DatabaseAttachmentManager } = require('../../dataLayer/databaseAttachmentManager');
const { assertTypeEquals, assertIsValid } = require('../../utils/assertType');
const { RethrownError } = require('../../utils/rethrownError');
const { ResourceLocatorFactory } = require('../common/resourceLocatorFactory');
const { FastDatabaseBulkInserter } = require('../../dataLayer/fastDatabaseBulkInserter');
const { ACCESS_LOGS_ENTRY_DATA, BLOB_OP } = require('../../constants');
const { DELETE } = require('../../constants').GRIDFS;
const httpContext = require('express-http-context');
const { PostRequestProcessor } = require('../../utils/postRequestProcessor');
const { PostSaveProcessor } = require('../../dataLayer/postSaveProcessor');
const { Base64DataManager } = require('../../dataLayer/base64DataManager');

class RemoveHelper {
    /**
     *
     * @param {ResourceLocatorFactory} resourceLocatorFactory
     * @param {DatabaseAttachmentManager} databaseAttachmentManager
     * @param {PostRequestProcessor} postRequestProcessor
     * @param {Base64DataManager} base64DataManager
     * @param {FastDatabaseBulkInserter} fastDatabaseBulkInserter
     */
    constructor({
        resourceLocatorFactory,
        databaseAttachmentManager,
        postRequestProcessor,
        postSaveProcessor,
        base64DataManager,
        fastDatabaseBulkInserter
    }) {
        /**
         * @type {ResourceLocatorFactory}
         */
        this.resourceLocatorFactory = resourceLocatorFactory;
        assertTypeEquals(resourceLocatorFactory, ResourceLocatorFactory);

        /**
         * @type {DatabaseAttachmentManager}
         */
        this.databaseAttachmentManager = databaseAttachmentManager;
        assertTypeEquals(databaseAttachmentManager, DatabaseAttachmentManager);

        /**
         * @type {PostRequestProcessor}
         */
        this.postRequestProcessor = postRequestProcessor;
        assertTypeEquals(postRequestProcessor, PostRequestProcessor);

        /**
         * @type {PostSaveProcessor}
         */
        this.postSaveProcessor = postSaveProcessor;
        assertTypeEquals(postSaveProcessor, PostSaveProcessor);

        /**
         * @type {Base64DataManager}
         */
        this.base64DataManager = base64DataManager;
        assertTypeEquals(base64DataManager, Base64DataManager);

        /**
         * @type {FastDatabaseBulkInserter}
         */
        this.fastDatabaseBulkInserter = fastDatabaseBulkInserter;
        assertTypeEquals(fastDatabaseBulkInserter, FastDatabaseBulkInserter);
    }

    /**
     * Deletes resources
     * @typedef {Object} DeleteManyAsyncOption
     * @property {import('../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @property {string} resourceType
     * @property {string} base_version
     * @property {Object[]} resources - plain resource documents as read from Mongo
     * @property {boolean} [preserveLastUpdated] - Skip stamping resource.meta.lastUpdated with the
     *   current time before writing history, keeping whatever the caller already set it to. Default
     *   (false) is correct for a real, standalone resource deletion, where "now" is genuinely the
     *   moment of deletion. Set true only when the caller has its own reason the tombstone's
     *   lastUpdated must match something else already computed elsewhere in the same request --
     *   e.g. MongoGroupMemberRepository stamps a GroupMember delete tombstone with the owning
     *   Group's own lastUpdated (four-way parity: Group/Group_History/GroupMember/
     *   GroupMember_History must all agree), which "now" would silently overwrite otherwise.
     * @property {boolean} [skipAccessLogAndPostSave] - Do not keep per-resource state for the end of
     *   the request: (1) no per-resource entries are added to the access-log data, whose array the
     *   access logger JSON-stringifies at the end of the request, and (2) no post-save task is queued
     *   on the post-request processor, whose closure would hold the deleted resources until the
     *   response is sent. A delete of millions of resources (the extended-Group member cascade)
     *   would otherwise hold them all in memory and exceed the maximum string length, losing the
     *   whole access-log record. Post-save handlers are not run for these resources.
     *   Default (false): both are done, unchanged.
     *
     * @param {DeleteManyAsyncOption}
     * @return {Promise<Number>}
     */
    async deleteManyAsync({ requestInfo, resourceType, resources, base_version, preserveLastUpdated = false, skipAccessLogAndPostSave = false }) {
        const { requestId } = requestInfo;
        let uuidList = [];
        let query = {};
        try {
            const resourceLocator = this.resourceLocatorFactory.createResourceLocator({
                resourceType,
                base_version
            });

            const deletionResult = [];
            const liveObjectRefsByResource = [];

            for (const resource of resources) {
                if (!resource) {
                    continue;
                }
                const resourceUuid = resource._uuid;
                assertIsValid(resourceUuid, 'Resource UUID must be defined');
                uuidList.push(resourceUuid);

                await this.databaseAttachmentManager.transformAttachments(resource, DELETE);
                const storedLastUpdated = resource.meta.lastUpdated;
                if (!preserveLastUpdated) {
                    resource.meta.lastUpdated = new Date(
                        moment.utc().format('YYYY-MM-DDTHH:mm:ss.SSSZ')
                    );
                }
                // Snapshot the live-bucket cleanup boundary per configured leaf, for cleanup AFTER
                // the Mongo delete commits (not here — deleting the live object before the Mongo
                // write commits would orphan it if that write then failed). Captured BEFORE
                // transformAsync below, not after: a leaf that gets newly externalized at delete
                // time (never externalized, over threshold) gets a brand-new `_blobMeta` with no
                // corresponding live object, so capturing first correctly excludes it here. A leaf
                // with no `_blobMeta` at all still gets a boundary (`resource.meta.lastUpdated`, set
                // above; inside an array the deleted version's, so a write racing this DELETE keeps
                // its objects) so a stray object from an earlier externalized version whose own
                // supersede cleanup never ran still gets swept.
                const liveRefs = this.base64DataManager.getLiveObjectRefsOrResourceLastUpdated(resource, storedLastUpdated);
                // Ensure this version's base64 data (if any) is durably in the history bucket, and
                // strip it from `resource` to `_blobMeta`-only, BEFORE it's snapshotted into history
                // below — a no-op for a resource type with no configured base64 paths.
                await this.base64DataManager.transformAsync(resource, BLOB_OP.DELETE);
                liveObjectRefsByResource.push({
                    resource, liveRefs
                });
                await this.fastDatabaseBulkInserter.insertOneHistoryAsync({
                    requestInfo,
                    base_version,
                    resourceType,
                    doc: FhirResourceWriteSerializer.serialize({ obj: copyDocument(resource) })
                });

                deletionResult.push({
                    id: resource.id,
                    uuid: resourceUuid,
                    sourceAssigningAuthority: resource._sourceAssigningAuthority,
                    resourceType,
                    deleted: true,
                    created: false,
                    updated: false
                });
            }

            // Add history before deletion
            await this.fastDatabaseBulkInserter.executeHistoryAsync({
                requestInfo,
                base_version
            });

            query = {
                _uuid: { $in: uuidList }
            }
            const collection = await resourceLocator.getCollectionAsync({});
            const result = await collection.deleteMany(query);

            // Now that the Mongo delete has committed, clean up any live-bucket objects this
            // resource's base64 leaves referenced — they're superseded by the history-bucket copy
            // persisted above. Never throws (deleteLiveObjectAsync catches + logs internally).
            for (const { resource, liveRefs } of liveObjectRefsByResource) {
                // every leaf shares the {uuid}/ prefix and the sweep deletes keys at or before its
                // bound, so one sweep with the latest bound deletes what one sweep per leaf would;
                // a leaf whose bound cannot be read is skipped, as before
                let latestMs = null;
                for (const lastUpdated of liveRefs.values()) {
                    const ms = new Date(lastUpdated).getTime();
                    if (Number.isFinite(ms) && (latestMs === null || ms > latestMs)) {
                        latestMs = ms;
                    }
                }
                if (latestMs === null) {
                    continue; // no externalized leaf (e.g. a type without attachment fields)
                }
                await this.base64DataManager.deleteLiveObjectAsync(
                    resource.resourceType, resource._uuid, latestMs
                );
            }

            if (!skipAccessLogAndPostSave) {
                const operationResult = httpContext.get(ACCESS_LOGS_ENTRY_DATA)?.operationResult || [];
                operationResult.push(...deletionResult);
                httpContext.set(ACCESS_LOGS_ENTRY_DATA, {
                    operationResult: operationResult
                });
            }

            if (resourceType !== 'AuditEvent' && !skipAccessLogAndPostSave) {
                this.postRequestProcessor.add({
                    requestId,
                    fnTask: async () => {
                        for (const resource of resources) {
                            await this.postSaveProcessor.afterSaveAsync({
                                requestId, eventType: 'D', resourceType, doc: resource
                            });
                        }
                    }
                });
            }

            return result.deletedCount;
        } catch (e) {
            throw new RethrownError({
                message: 'Error in deleteManyAsync(): ' + `query: ${JSON.stringify(query)}`,
                error: e,
                args: { query, requestId }
            });
        }
    }
}

module.exports = {
    RemoveHelper
};
