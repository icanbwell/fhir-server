/**
 * This class manages inserts and updates to the database
 */
const { assertTypeEquals } = require('../utils/assertType');
const { ConfigManager } = require('../utils/configManager');
const { DatabaseQueryFactory } = require('./databaseQueryFactory');
const { FhirRequestInfo } = require('../utils/fhirRequestInfo');
const { logTraceSystemEventAsync } = require('../operations/common/systemEventLogging');
const { PreSaveManager } = require('../preSaveHandlers/preSave');
const { PreSaveOptions } = require('../preSaveHandlers/preSaveOptions');
const { ReadPreference } = require('mongodb');
const { ResourceLocatorFactory } = require('../operations/common/resourceLocatorFactory');
const { ResourceMerger } = require('../operations/common/resourceMerger');
const { RethrownError } = require('../utils/rethrownError');
const { Base64DataManager } = require('./base64DataManager');
const deepcopy = require('deepcopy');
const { logInfo } = require('../operations/common/logging');
const { PreconditionFailedError } = require('../utils/httpErrors');
const { normalizeETag } = require('../utils/ifMatchHelper');
const { FhirResourceWriteSerializer } = require('../fhir/fhirResourceWriteSerializer');
const { WRITE_ENRICHMENT } = require('../fhir/writeEnrichments');
const {
    STORED_DOCUMENT_SERIALIZE_CONTEXT,
    STORAGE_DATES_SERIALIZE_CONTEXT
} = require('../fhir/dates/dateSerializeContexts');

class FastDatabaseUpdateManager {
    /**
     * Constructor
     * @param {ResourceLocatorFactory} resourceLocatorFactory
     * @param {ResourceMerger} resourceMerger
     * @param {PreSaveManager} preSaveManager
     * @param {string} resourceType
     * @param {string} base_version
     * @param {DatabaseQueryFactory} databaseQueryFactory
     * @param {ConfigManager} configManager
     */
    constructor({
        resourceLocatorFactory,
        resourceMerger,
        preSaveManager,
        resourceType,
        base_version,
        databaseQueryFactory,
        configManager,
        base64DataManager
    }) {
        assertTypeEquals(resourceLocatorFactory, ResourceLocatorFactory);
        /**
         * @type {string}
         * @private
         */
        this._resourceType = resourceType;
        /**
         * @type {string}
         * @private
         */
        this._base_version = base_version;
        /**
         * @type {ResourceLocator}
         */
        this.resourceLocator = resourceLocatorFactory.createResourceLocator({
            resourceType: this._resourceType,
            base_version: this._base_version
        });

        /**
         * @type {ResourceMerger}
         */
        this.resourceMerger = resourceMerger;
        assertTypeEquals(resourceMerger, ResourceMerger);

        /**
         * @type {PreSaveManager}
         */
        this.preSaveManager = preSaveManager;
        assertTypeEquals(preSaveManager, PreSaveManager);

        /**
         * @type {DatabaseQueryFactory}
         */
        this.databaseQueryFactory = databaseQueryFactory;
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);

        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        /**
         * Used to reconcile this request's own externalized base64 payload change against the
         * generic merge/diff, and to clean up superseded/orphaned live-bucket objects.
         * @type {Base64DataManager}
         */
        this.base64DataManager = base64DataManager;
        assertTypeEquals(base64DataManager, Base64DataManager);
    }

    /**
     * Inserts a resource into the database
     * @param {Object} params
     * @param {Object} params.doc
     * @param {FhirRequestInfo} [params.requestInfo]
     * @return {Promise<Object>}
     */
    async insertOneAsync({ doc, requestInfo }) {
        try {
            const preSaveOptions = PreSaveOptions.fromRequestInfo(requestInfo);
            doc = await this.preSaveManager.preSaveAsync({ resource: doc, options: preSaveOptions });
            const collection = await this.resourceLocator.getCollectionForResourceAsync(doc);
            if (!doc.meta.versionId || isNaN(parseInt(doc.meta.versionId))) {
                doc.meta.versionId = '1';
            }
            FhirResourceWriteSerializer.serialize({ obj: doc, context: STORAGE_DATES_SERIALIZE_CONTEXT });
            await collection.insertOne(doc);
            return doc;
        } catch (e) {
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Replaces the stored resource that has the same _uuid
     * @param {Object} params
     * @param {Object} params.doc
     * @param {FhirRequestInfo} [params.requestInfo]
     * @return {Promise<void>}
     */
    async updateOneAsync({ doc, requestInfo }) {
        try {
            const preSaveOptions = PreSaveOptions.fromRequestInfo(requestInfo);
            const preSavedDoc = await this.preSaveManager.preSaveAsync({ resource: doc, options: preSaveOptions });
            const collection = await this.resourceLocator.getCollectionForResourceAsync(preSavedDoc);
            FhirResourceWriteSerializer.serialize({ obj: preSavedDoc, context: STORAGE_DATES_SERIALIZE_CONTEXT });
            await collection.replaceOne({ _uuid: { $eq: preSavedDoc._uuid } }, preSavedDoc);
        } catch (e) {
            throw new RethrownError({
                error: e,
                args: { doc }
            });
        }
    }

    /**
     * Inserts a resource into the database
     * Return value of null means no replacement was necessary since the data in the db is the same
     * @param {FhirRequestInfo} requestInfo
     * @param {Object} doc
     * @param {Boolean} [smartMerge]
     * @param {string[]} [ifMatchVersionIds] - normalized If-Match version ids the live doc must match
     * @return {Promise<{savedResource: Object|null}>}
     */
    async replaceOneAsync({ requestInfo, doc, smartMerge = true, ifMatchVersionIds = [] }) {
        assertTypeEquals(requestInfo, FhirRequestInfo);
        const preSaveOptions = PreSaveOptions.fromRequestInfo(requestInfo);
        doc = this.toStoredDocumentForm(deepcopy(doc));
        doc = await this.preSaveManager.preSaveAsync({ resource: doc, options: preSaveOptions });

        /**
         * @type {import('mongodb').FindOptions}
         */
        const findQueryOptions = { readPreference: ReadPreference.PRIMARY };
        /**
         * @type {Object|null}
         */
        let resourceInDatabase = null;

        try {
            /**
             * @type {import('mongodb').Collection<import('mongodb').DefaultSchema>}
             */
            const collection = await this.resourceLocator.getCollectionForResourceAsync(doc);

            const databaseQueryManager = this.databaseQueryFactory.createQuery({
                resourceType: doc.resourceType,
                base_version: '4_0_0'
            });
            // This fallback only runs after the primary bulkWrite's atomic If-Match filter
            // already failed to match, meaning a real concurrent write happened -- so a mismatch
            // here must fail the request rather than be silently rebased.
            const throwIfMatchOnMissingResource = () => {
                throw new PreconditionFailedError(`Version conflict: Resource no longer exists, but If-Match header was provided. If-Match: ${ifMatchVersionIds.join(', ')}`);
            };
            const assertIfMatchSatisfied = (currentResourceInDb) => {
                if (ifMatchVersionIds.length === 0 || ifMatchVersionIds.includes('*')) {
                    return;
                }
                const currentVersionId = normalizeETag(String(currentResourceInDb.meta.versionId));
                if (!ifMatchVersionIds.includes(currentVersionId)) {
                    throw new PreconditionFailedError(`Version conflict: If-Match does not match current resource version. Older version: ${currentVersionId}, If-Match: ${ifMatchVersionIds.join(', ')}`);
                }
            };
            resourceInDatabase = await this.findStoredAsync({ databaseQueryManager, uuid: doc._uuid, findQueryOptions });
            await logTraceSystemEventAsync({
                event: 'replaceOneAsync' + `_${doc.resourceType}`,
                message: 'Found existing resource',
                args: {
                    id: doc.id,
                    uuid: doc._uuid,
                    resourceType: doc.resourceType,
                    doc,
                    resourceInDatabase
                }
            });
            if (!resourceInDatabase) {
                if (ifMatchVersionIds.length > 0) {
                    throwIfMatchOnMissingResource();
                }
                return { savedResource: await this.insertOneAsync({ doc, requestInfo }) };
            }
            assertIfMatchSatisfied(resourceInDatabase);
            let ownResource = this.base64DataManager.snapshotOwnDocument(doc, resourceInDatabase);
            /**
             * @type {Object|null}
             */
            let { updatedResource, mergedObject } = await this.resourceMerger.fastMergeResourceAsync({
                requestInfo,
                currentResource: resourceInDatabase,
                resourceToMerge: ownResource ? this.base64DataManager.useStoredPointersForSameData(doc, resourceInDatabase) : doc,
                smartMerge,
                keepMergedObject: !!ownResource
            });
            updatedResource = await this.base64DataManager.resolveWriteForExternalizedDataChange(
                updatedResource, resourceInDatabase, requestInfo, this._forceBase64Write, ownResource, mergedObject, smartMerge
            );
            if (!updatedResource) {
                return { savedResource: null };
            }
            doc = updatedResource;
            /**
             * @type {number}
             */
            let runsLeft = this.configManager.replaceRetries || 10;
            const originalDatabaseVersion = parseInt(doc.meta.versionId);
            while (runsLeft > 0) {
                const updatedDoc = FhirResourceWriteSerializer.serialize({
                    obj: await this.preSaveManager.preSaveAsync({ resource: doc, options: preSaveOptions }),
                    context: { enrich: [WRITE_ENRICHMENT.REFERENCES] }
                });
                FhirResourceWriteSerializer.serialize({ obj: updatedDoc, context: STORAGE_DATES_SERIALIZE_CONTEXT });
                const previousVersionId = parseInt(updatedDoc.meta.versionId) - 1;
                const filter =
                    previousVersionId > 0
                        ? { $and: [{ _uuid: updatedDoc._uuid }, { 'meta.versionId': `${previousVersionId}` }] }
                        : { _uuid: updatedDoc._uuid };
                const updateResult = await collection.replaceOne(filter, updatedDoc);
                logInfo("Retrying resource merge due to concurrent update request", {
                    id: updatedDoc.id,
                    uuid: updatedDoc._uuid,
                    versionId: updatedDoc.meta.versionId,
                    resourceType: updatedDoc.resourceType,
                    sourceAssigningAuthority: updatedDoc._sourceAssigningAuthority,
                    originService: requestInfo.headers['origin-service'] || 'unknown'
                });
                await logTraceSystemEventAsync({
                    event: 'replaceOneAsync: Merging' + `_${updatedDoc.resourceType}`,
                    message: 'Merging existing resource',
                    args: {
                        id: updatedDoc.id,
                        uuid: updatedDoc._uuid,
                        resourceType: updatedDoc.resourceType,
                        updatedDoc,
                        resourceInDatabase,
                        updatedResource,
                        updateResult
                    }
                });
                if (updateResult.matchedCount === 0) {
                    // if not result matched then the versionId has changed in the database
                    // Get the latest version from the database and merge again
                    /**
                     * @type {Object|null}
                     */
                    resourceInDatabase = await this.findStoredAsync({
                        databaseQueryManager, uuid: doc._uuid, findQueryOptions
                    });
                    if (resourceInDatabase === null) {
                        if (ifMatchVersionIds.length > 0) {
                            throwIfMatchOnMissingResource();
                        }
                        throw new Error(`Unable to read resource ${doc.resourceType}/${doc._uuid} from database`);
                    } else {
                        assertIfMatchSatisfied(resourceInDatabase);
                        doc = this.toStoredDocumentForm(doc);
                        ownResource = this.base64DataManager.snapshotOwnDocument(doc, resourceInDatabase);
                        // merge with our resource
                        ({ updatedResource, mergedObject } = await this.resourceMerger.fastMergeResourceAsync({
                            requestInfo,
                            currentResource: resourceInDatabase,
                            resourceToMerge: ownResource ? this.base64DataManager.useStoredPointersForSameData(doc, resourceInDatabase) : doc,
                            smartMerge,
                            keepMergedObject: !!ownResource
                        }));
                        updatedResource = await this.base64DataManager.resolveWriteForExternalizedDataChange(
                            updatedResource, resourceInDatabase, requestInfo, this._forceBase64Write, ownResource, mergedObject, smartMerge
                        );
                        if (updatedResource) {
                            doc = updatedResource;
                        } else {
                            return { savedResource: null };
                        }
                    }
                    runsLeft -= 1;
                    await logTraceSystemEventAsync({
                        event: 'replaceOneAsync',
                        message: 'retry'
                    });
                } else {
                    // save was successful
                    await logTraceSystemEventAsync({
                        event: 'replaceOneAsync: Merged' + `_${doc.resourceType}`,
                        message: 'Successful merged existing resource',
                        args: {
                            id: doc.id,
                            uuid: doc._uuid,
                            resourceType: doc.resourceType,
                            doc,
                            resourceInDatabase,
                            updatedResource,
                            updateResult,
                            runsLeft
                        }
                    });
                    FhirResourceWriteSerializer.serialize({ obj: doc, context: STORAGE_DATES_SERIALIZE_CONTEXT });
                    return { savedResource: doc };
                }
            }
            if (runsLeft <= 0) {
                throw new Error(
                    `Unable to save resource ${doc.resourceType}/${doc._uuid} with version ${doc.meta.versionId} ` +
                        `(original=${originalDatabaseVersion}) after 10 tries.`
                );
            }
        } catch (e) {
            // Write failed after we may have uploaded fresh live keys. Delete only the keys THIS
            // request created — never committed, so nothing references them; unchanged leaves still
            // point at a committed prior version and must be left alone.
            await this.base64DataManager.deleteOwnUploadedLiveObjectsAsync(doc, requestInfo, resourceInDatabase);
            throw new RethrownError({
                error: e
            });
        }
    }

    /**
     * Serializes the document in place into the form of a stored document loaded for a write, with
     * its dates in the string form, so it merges with a document `findStoredAsync` read
     * @param {Object} doc
     * @returns {Object}
     */
    toStoredDocumentForm (doc) {
        return FhirResourceWriteSerializer.serialize({ obj: doc, context: STORED_DOCUMENT_SERIALIZE_CONTEXT });
    }

    /**
     * Reads the stored document with the `_uuid` from the database and serializes it as a stored
     * document loaded for a write, with its dates in the string form.
     * @param {import('./databaseQueryManager').DatabaseQueryManager} databaseQueryManager
     * @param {string} uuid
     * @param {import('mongodb').FindOptions} findQueryOptions
     * @returns {Promise<Object|null>}
     */
    async findStoredAsync ({ databaseQueryManager, uuid, findQueryOptions }) {
        const stored = await databaseQueryManager.fastFindOneAsync({
            query: { _uuid: uuid },
            options: findQueryOptions
        });
        return this.toStoredDocumentForm(stored);
    }

    /**
     * Force-write strategy for `resolveWriteForExternalizedDataChange`: a version-bumped copy of the
     * current DB resource, used when the diff saw no field change but this request's externalized
     * data still diverges (the divergent leaf is reconciled onto it afterward). Built from
     * `currentResource` because a null diff means the non-`data` fields already match. Arrow field to
     * keep `this` bound; uses `fastUpdateMeta` + `deepcopy` (the plain-object flavor).
     * @param {Object} currentResource
     * @returns {Object}
     * @private
     */
    _forceBase64Write = (currentResource) => this.resourceMerger.fastUpdateMeta({
        patched_resource_incoming: deepcopy(currentResource),
        currentResource,
        original_source: currentResource?.meta?.source,
        incrementVersion: true
    });
}

module.exports = {
    FastDatabaseUpdateManager
};
