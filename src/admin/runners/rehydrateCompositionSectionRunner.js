const { ObjectId, BSON } = require('mongodb');
const async = require('async');
const { assertTypeEquals } = require('../../utils/assertType');
const { ConfigManager } = require('../../utils/configManager');
const { CloudStorageClient } = require('../../utils/cloudStorageClient');
const { isValidMongoObjectId } = require('../../utils/mongoIdValidator');
const { isUuid } = require('../../utils/uid.util');
const { BaseScriptRunner } = require('./baseScriptRunner');
const { computeContentHashAsync } = require('../../utils/contentHash');
const { RethrownError } = require('../../utils/rethrownError');

const COLLECTION_NAME = 'Composition_4_0_0';
// MongoDB's document limit is 16 MiB; a document that would end up closer than this is left offloaded
const MAX_INLINE_DOCUMENT_BYTES = 15 * 1024 * 1024;

/**
 * Moves the `section` of Compositions held in cloud storage back into the MongoDB document, the
 * rollback path of the section offload. Only a document that stays under the MongoDB limit once the
 * section is inline is changed; the others are skipped and reported. It is a dry run unless `dryRun`
 * is false, it never touches a document whose version changed since it was read, and running it again
 * finds nothing left to do. The history objects are not touched: history versions still point at them.
 *
 * Direct readers of the Composition collection outside this runner: none in `src/admin` reads
 * `section`. `baseBulkOperationRunner` and its subclasses work on whole documents by collection name
 * and must not rely on `section` of a Composition being in the document while the offload is on;
 * `migrateHistoryToKafka` copies history documents, whose `_blobMeta` is hydrated on read.
 */
class RehydrateCompositionSectionRunner extends BaseScriptRunner {
    constructor ({
        mongoDatabaseManager,
        adminLogger,
        batchSize,
        concurrency,
        startId,
        count,
        uuids,
        dryRun = true,
        base64FieldCloudStorageClient,
        configManager
    }) {
        super({ adminLogger, mongoDatabaseManager });
        this.batchSize = batchSize;
        this.concurrency = concurrency;
        if (startId && !isValidMongoObjectId(startId)) {
            throw new Error(`Invalid startId: ${startId}`);
        }
        this.startId = startId;
        this.count = count;
        if (uuids && uuids.length) {
            const invalid = uuids.filter((u) => !isUuid(u));
            if (invalid.length) {
                throw new Error(`Invalid uuid(s) in --ids: ${invalid.join(', ')}`);
            }
        }
        this.uuids = (uuids && uuids.length) ? uuids : null;
        this.dryRun = dryRun !== false;
        this.base64FieldCloudStorageClient = base64FieldCloudStorageClient;
        assertTypeEquals(base64FieldCloudStorageClient, CloudStorageClient);
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        this.currentBatch = [];
        this.batchCount = 1;
        this.lastProcessedId = null;
        this.documentsRehydrated = 0;
        this.documentsSkippedTooLarge = 0;
        this.documentsSkippedChanged = 0;
        this.documentsSkippedMissingObject = 0;
        this.documentsSkippedHashMismatch = 0;
        this.documentsFailed = 0;
        this.bytesMoved = 0;
    }

    _buildQuery () {
        return {
            '_blobMeta.hash': { $exists: true },
            section: { $exists: false },
            ...(this.startId ? { _id: { $gt: new ObjectId(this.startId) } } : {}),
            ...(this.uuids ? { _uuid: { $in: this.uuids } } : {})
        };
    }

    _liveKey (doc) {
        return `Composition_4_0_0/${doc._uuid}/${new Date(doc._blobMeta.lastUpdated).getTime()}`;
    }

    async processRecordAsync (doc, collection) {
        const storedBytes = (doc._blobMeta.rawSize || 0) * 1024;
        if (storedBytes > MAX_INLINE_DOCUMENT_BYTES) {
            // the section alone is already too large for a document
            this.documentsSkippedTooLarge += 1;
            this.adminLogger.logInfo(`_uuid ${doc._uuid}: section (${doc._blobMeta.rawSize} KB) is too large to move inline, skipped`);
            return;
        }
        const liveKey = this._liveKey(doc);
        const content = await this.base64FieldCloudStorageClient.downloadAsync(liveKey);
        if (content === null || content === undefined) {
            this.documentsSkippedMissingObject += 1;
            this.adminLogger.logError(`_uuid ${doc._uuid}: object ${liveKey} is missing in cloud storage, skipped`);
            return;
        }
        if (await computeContentHashAsync(content) !== doc._blobMeta.hash) {
            this.documentsSkippedHashMismatch += 1;
            this.adminLogger.logError(`_uuid ${doc._uuid}: object ${liveKey} does not match the stored hash, skipped`);
            return;
        }
        const section = JSON.parse(content);
        const { _blobMeta, ...rest } = doc;
        const inlineBytes = BSON.calculateObjectSize({ ...rest, section });
        if (inlineBytes > MAX_INLINE_DOCUMENT_BYTES) {
            this.documentsSkippedTooLarge += 1;
            this.adminLogger.logInfo(`_uuid ${doc._uuid}: document would be ${inlineBytes} bytes inline, skipped`);
            return;
        }
        if (this.dryRun) {
            this.documentsRehydrated += 1;
            this.bytesMoved += inlineBytes;
            this.adminLogger.logInfo(`[DRY RUN] _uuid ${doc._uuid} would get its section back inline (${inlineBytes} bytes)`);
            return;
        }
        const result = await collection.updateOne(
            { _id: { $eq: doc._id }, 'meta.versionId': { $eq: doc.meta.versionId }, '_blobMeta.hash': { $eq: _blobMeta.hash } },
            { $set: { section }, $unset: { _blobMeta: '' } }
        );
        if (result.matchedCount === 0) {
            // written meanwhile: its new version carries its own sidecar, a later run takes it
            this.documentsSkippedChanged += 1;
            this.adminLogger.logInfo(`_uuid ${doc._uuid} changed while it was processed, skipped`);
            return;
        }
        this.documentsRehydrated += 1;
        this.bytesMoved += inlineBytes;
        await this._sweepLiveObjectsAsync(doc._uuid);
        this.adminLogger.logInfo(`_uuid ${doc._uuid} has its section inline again`);
    }

    /**
     * Removes the live objects of the document, none of which is referenced any more.
     * @param {string} uuid
     * @returns {Promise<void>}
     */
    async _sweepLiveObjectsAsync (uuid) {
        try {
            const keys = await this.base64FieldCloudStorageClient.listObjectsAsync({
                prefix: `Composition_4_0_0/${uuid}/`
            });
            if (keys.length > 0) {
                await this.base64FieldCloudStorageClient.deleteObjectsAsync({ filePaths: keys });
            }
        } catch (err) {
            this.adminLogger.logError(`Failed to remove the live objects of _uuid ${uuid}: ${err.message}`);
        }
    }

    async processBatch (collection) {
        await async.mapLimit(this.currentBatch, this.concurrency, async (doc) => {
            try {
                await this.processRecordAsync(doc, collection);
            } catch (err) {
                this.documentsFailed += 1;
                this.adminLogger.logError(`Unexpected error for _uuid ${doc._uuid}: ${err.message}`);
            }
        });
        this.currentBatch = [];
        this.adminLogger.logInfo(
            `Processed batch ${this.batchCount}, rehydrated: ${this.documentsRehydrated}, ` +
            `skipped(too-large): ${this.documentsSkippedTooLarge}, skipped(changed): ${this.documentsSkippedChanged}, ` +
            `skipped(missing-object): ${this.documentsSkippedMissingObject}, ` +
            `skipped(hash-mismatch): ${this.documentsSkippedHashMismatch}, failed: ${this.documentsFailed}, ` +
            `last processed _id: ${this.lastProcessedId}`
        );
        this.batchCount += 1;
    }

    async processAsync () {
        let client = null;
        try {
            this.adminLogger.logInfo(this.dryRun ? 'Dry run: nothing is written' : 'Writing changes');
            const clientConfig = await this.mongoDatabaseManager.getClientConfigAsync();
            client = await this.mongoDatabaseManager.createClientAsync(clientConfig);
            const collection = client.db(clientConfig.db_name).collection(COLLECTION_NAME);

            let cursor = collection.find(this._buildQuery()).sort({ _id: 1 }).batchSize(this.batchSize);
            const countIsSet = this.count !== undefined && this.count !== null;
            if (countIsSet && this.count > 0) {
                cursor = cursor.limit(this.count);
            }
            while (!(countIsSet && this.count === 0) && await cursor.hasNext()) {
                const doc = await cursor.next();
                this.currentBatch.push(doc);
                this.lastProcessedId = doc._id;
                if (this.currentBatch.length >= this.batchSize) {
                    await this.processBatch(collection);
                }
            }
            if (this.currentBatch.length > 0) {
                await this.processBatch(collection);
            }
            this.adminLogger.logInfo(
                `Finished. ${this.dryRun ? 'Would rehydrate' : 'Rehydrated'} ${this.documentsRehydrated} documents ` +
                `(${this.bytesMoved} bytes), skipped(too-large): ${this.documentsSkippedTooLarge}, failed: ${this.documentsFailed}`
            );
            await this.shutdown();
        } catch (e) {
            this.adminLogger.logError(`ERROR: ${e}`);
            throw new RethrownError({
                message: `Error moving Composition sections back inline: ${e.message}`,
                error: e,
                source: 'RehydrateCompositionSectionRunner.processAsync'
            });
        } finally {
            if (client) {
                try {
                    await this.mongoDatabaseManager.disconnectClientAsync(client);
                } catch (cleanupErr) {
                    this.adminLogger.logError(`Failed to disconnect Mongo client: ${cleanupErr.message}`);
                }
            }
        }
    }
}

module.exports = { RehydrateCompositionSectionRunner, MAX_INLINE_DOCUMENT_BYTES };
