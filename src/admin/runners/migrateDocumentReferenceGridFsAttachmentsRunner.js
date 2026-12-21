const { ObjectId, GridFSBucket, BSON } = require('mongodb');
const { StringDecoder } = require('string_decoder');
const async = require('async');
const moment = require('moment-timezone');
const { assertTypeEquals } = require('../../utils/assertType');
const { ConfigManager } = require('../../utils/configManager');
const { CloudStorageClient } = require('../../utils/cloudStorageClient');
const { isValidMongoObjectId } = require('../../utils/mongoIdValidator');
const { isUuid } = require('../../utils/uid.util');
const { BaseScriptRunner } = require('./baseScriptRunner');
const { computeContentHashAsync } = require('../../utils/contentHash');
const { RethrownError } = require('../../utils/rethrownError');

const LIVE_COLLECTION = 'DocumentReference_4_0_0';
const HISTORY_COLLECTION = 'DocumentReference_4_0_0_History';
const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
// per attachment: field names, BSON string header and the `_blobMeta` sidecar, with room to spare
const PER_ATTACHMENT_OVERHEAD_BYTES = 256;
const KIND_LIVE = 'live';
const KIND_HISTORY = 'history';
const PASSES = { live: [KIND_LIVE], history: [KIND_HISTORY], both: [KIND_LIVE, KIND_HISTORY] };
// how long the server keeps a cursor of one pass open
const CURSOR_MAX_TIME_MS = 20 * 60 * 60 * 1000;
// the server expires an idle session after 30 minutes by default; refreshed on this interval while a batch runs
const SESSION_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
// and refreshed between cursor reads when this many seconds have passed since the last refresh
const CURSOR_LOOP_REFRESH_AFTER_SECONDS = 10 * 60;

/**
 * Moves the DocumentReference attachments that still live in GridFS (`_file_id`) to the shape the write path of
 * Base64DataManager produces: inline `data` up to the threshold, an object in the bucket with a `_blobMeta` sidecar
 * above it. Live documents first, then history (separate passes). GridFS files are not touched.
 *
 * The key functions are a copy of the rules of Base64DataManager (the key is stored data: a read finds an object only
 * under exactly this string). The end-to-end test reads the migrated documents through the real manager.
 */
class MigrateDocumentReferenceGridFsAttachmentsRunner extends BaseScriptRunner {
    constructor ({
        mongoDatabaseManager,
        adminLogger,
        batchSize,
        concurrency,
        thresholdKB,
        startId,
        endId,
        count,
        fromDate,
        toDate,
        uuids,
        dryRun,
        collection,
        base64FieldCloudStorageClient,
        historyResourceCloudStorageClient,
        configManager
    }) {
        super({ adminLogger, mongoDatabaseManager });

        // an option that is given but empty (`--ids`, `--startId=`) must stop the run: it would read as "no filter"
        // and turn a targeted run into one over the whole collection
        for (const [name, value] of [['startId', startId], ['endId', endId], ['fromDate', fromDate], ['toDate', toDate], ['collection', collection]]) {
            if (value !== undefined && value !== null && String(value).trim() === '') {
                throw new Error(`Empty ${name}. Give a value or leave the option out`);
            }
        }
        if (Array.isArray(uuids) && uuids.length === 0) {
            throw new Error('Empty ids. Give at least one _uuid or leave the option out');
        }

        this.batchSize = batchSize;
        this.concurrency = concurrency;
        this.thresholdKB = thresholdKB;
        // a value that is not a number must stop the run: NaN would send every attachment inline
        if (!Number.isFinite(thresholdKB) || thresholdKB < 0) {
            throw new Error(`Invalid thresholdKB: ${thresholdKB}. Use a number of 0 or more`);
        }
        for (const [name, value] of [['batchSize', batchSize], ['concurrency', concurrency]]) {
            if (!Number.isInteger(value) || value < 1) {
                throw new Error(`Invalid ${name}: ${value}. Use a whole number of 1 or more`);
            }
        }

        for (const [name, value] of [['startId', startId], ['endId', endId]]) {
            if (value && !isValidMongoObjectId(value)) {
                throw new Error(`Invalid ${name}: ${value}`);
            }
        }
        this.startId = startId;
        this.endId = endId;
        // a count that is not a number must stop the run: NaN or a negative value would remove the limit
        if (count !== undefined && count !== null && (!Number.isInteger(count) || count < 0)) {
            throw new Error(`Invalid count: ${count}. Use a whole number of 0 or more`);
        }
        this.count = count;

        if (uuids && uuids.length) {
            const invalidUuids = uuids.filter((u) => !isUuid(u));
            if (invalidUuids.length) {
                throw new Error(`Invalid uuid(s) in --ids: ${invalidUuids.join(', ')}`);
            }
        }
        this.uuids = (uuids && uuids.length) ? uuids : null;

        for (const [name, value] of [['fromDate', fromDate], ['toDate', toDate]]) {
            if (value && Number.isNaN(new Date(value).getTime())) {
                throw new Error(`Invalid ${name}: ${value}`);
            }
        }
        this.fromDate = fromDate;
        this.toDate = toDate;

        this.collection = collection || 'both';
        if (!PASSES[this.collection]) {
            throw new Error(`Invalid collection: ${collection}. Use live, history or both`);
        }
        // the _id of a live document and of a history document are not comparable, so one range cannot serve both passes
        if (this.collection === 'both' && (startId || endId)) {
            throw new Error('--startId and --endId need --collection live or --collection history');
        }

        this.dryRun = dryRun;
        this.base64FieldCloudStorageClient = base64FieldCloudStorageClient;
        this.historyResourceCloudStorageClient = historyResourceCloudStorageClient;
        if (!this.dryRun) {
            assertTypeEquals(base64FieldCloudStorageClient, CloudStorageClient);
            assertTypeEquals(historyResourceCloudStorageClient, CloudStorageClient);
        }
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        this.MAX_VERSION_CONFLICT_RETRIES = 3;
        this.SESSION_REFRESH_INTERVAL_MS = SESSION_REFRESH_INTERVAL_MS;
        this.currentBatch = [];
        this.batchCount = 1;
        this.lastProcessedId = null;
        this.lastProcessedUuid = null;

        this.documentsMigrated = 0;
        this.documentsSkippedNothingToDo = 0;
        this.documentsSkippedDeleted = 0;
        this.documentsSkippedKeyCollision = 0;
        this.documentsSkippedInvalidLastUpdated = 0;
        this.attachmentsSkippedMixed = 0;
        this.attachmentsEmptyFileIdRemoved = 0;
        this.documentsTooLarge = 0;
        this.documentsVersionConflictRetries = 0;
        this.documentsFailed = 0;
        this.orphanCleanups = 0;
        this.attachmentsToCloudStorage = 0;
        this.attachmentsInlined = 0;
        this.attachmentsAboveThreshold = 0;
        this.attachmentsBelowThreshold = 0;
        this.attachmentsGridFsMissing = 0;
        this.bytesMoved = 0;
    }

    // ---- keys: copy of the rules of Base64DataManager ----

    _buildLiveKey (uuid, lastUpdatedMs, hash) {
        return `DocumentReference_4_0_0/${uuid}/${hash}/${lastUpdatedMs}`;
    }

    _buildHistoryKey (uuid, hash) {
        return `DocumentReference_4_0_0_History/${uuid}/${hash}`;
    }

    _exceedsThreshold (lengthBytes) {
        return lengthBytes > this.thresholdKB * 1024;
    }

    _toEpochMs (value) {
        if (!value) {
            return null;
        }
        const ms = (value instanceof Date ? value : new Date(value)).getTime();
        return Number.isFinite(ms) ? ms : null;
    }

    // ---- query ----

    /**
     * @param {'live'|'history'} kind
     */
    _buildQuery (kind) {
        // history versions saved in the old format keep the resource at the top level (no `resource` field)
        const prefixes = kind === KIND_HISTORY ? ['resource.', ''] : [''];
        const idFilter = {};
        if (this.startId) {
            idFilter.$gt = new ObjectId(this.startId);
        }
        if (this.fromDate) {
            const fromId = ObjectId.createFromTime(Math.floor(new Date(this.fromDate).getTime() / 1000));
            // the hex forms have the same length, so they compare in the byte order of the ids
            idFilter.$gt = idFilter.$gt && idFilter.$gt.toHexString() > fromId.toHexString() ? idFilter.$gt : fromId;
        }
        if (this.endId) {
            idFilter.$lte = new ObjectId(this.endId);
        }
        if (this.toDate) {
            const toId = ObjectId.createFromTime(Math.floor(new Date(this.toDate).getTime() / 1000));
            idFilter.$lt = toId;
        }
        return {
            $and: [
                {
                    $or: prefixes.flatMap((p) => [
                        { [`${p}content.attachment._file_id`]: { $exists: true } },
                        { [`${p}extension.valueAttachment._file_id`]: { $exists: true } },
                        { [`${p}modifierExtension.valueAttachment._file_id`]: { $exists: true } }
                    ])
                },
                ...(this.uuids ? [{ $or: prefixes.map((p) => ({ [`${p}_uuid`]: { $in: this.uuids } })) }] : [])
            ],
            ...(Object.keys(idFilter).length ? { _id: idFilter } : {})
        };
    }

    // ---- one document ----

    /**
     * Where the attachments of `root` are, as Mongo dot paths relative to the document.
     * @param {Object} root the live document or the `resource` of a history document
     * @param {string} prefix '' or 'resource.'
     * @returns {{path: string, attachment: Object}[]}
     */
    _attachmentsOf (root, prefix) {
        const found = [];
        (root.content || []).forEach((c, i) => c && c.attachment &&
            found.push({ path: `${prefix}content.${i}.attachment`, attachment: c.attachment }));
        (root.extension || []).forEach((e, i) => e && e.valueAttachment &&
            found.push({ path: `${prefix}extension.${i}.valueAttachment`, attachment: e.valueAttachment }));
        (root.modifierExtension || []).forEach((e, i) => e && e.valueAttachment &&
            found.push({ path: `${prefix}modifierExtension.${i}.valueAttachment`, attachment: e.valueAttachment }));
        return found;
    }

    /**
     * @param {'live'|'history'} kind
     * @param {import('mongodb').Collection} collection the live or history collection
     * @param {import('mongodb').Db} mainDb the database that holds GridFS (`fs.files`, `fs.chunks`)
     */
    buildPassContext (kind, collection, mainDb) {
        return {
            kind,
            collection,
            filesCollection: mainDb.collection('fs.files'),
            gridFsBucket: new GridFSBucket(mainDb),
            cloudStorageClient: kind === KIND_HISTORY
                ? this.historyResourceCloudStorageClient
                : this.base64FieldCloudStorageClient
        };
    }

    async _downloadAsync (ctx, fileId) {
        const decoder = new StringDecoder('utf8');
        let data = '';
        for await (const chunk of ctx.gridFsBucket.openDownloadStream(new ObjectId(fileId))) {
            data += decoder.write(chunk);
        }
        return data + decoder.end();
    }

    /**
     * @param {Object} doc
     * @param {{kind: string, collection: Object, filesCollection: Object, gridFsBucket: Object, cloudStorageClient: Object}} ctx
     */
    async processRecordAsync (doc, ctx) {
        let current = doc;
        for (let attempt = 1; attempt <= this.MAX_VERSION_CONFLICT_RETRIES; attempt++) {
            const outcome = await this._attemptAsync(current, ctx);
            if (outcome !== 'conflict') {
                return;
            }
            current = await ctx.collection.findOne({ _id: doc._id });
            if (!current) {
                this.documentsSkippedDeleted += 1;
                return;
            }
            this.documentsVersionConflictRetries += 1;
        }
        this.documentsFailed += 1;
        this.adminLogger.logError(`Exhausted retries for _id ${doc._id} due to concurrent writes`);
    }

    /**
     * A document whose only `_file_id` keys are empty (`null`, `''`, `false`): nothing to move, the keys are removed.
     * The filter holds the exact values and, for a live document, the version that was read, so a write that comes in
     * between is not overwritten; the caller reads the document again and tries once more.
     * @returns {Promise<'done'|'conflict'>}
     */
    async _removeEmptyFileIdsAsync (current, ctx, root, empty) {
        if (this.dryRun) {
            this.attachmentsEmptyFileIdRemoved += empty.length;
            this.adminLogger.logInfo(`[DRY RUN] _id ${current._id} _uuid ${root._uuid}: ${empty.length} empty _file_id to remove`);
            return 'done';
        }
        const $unset = {};
        const filter = { _id: { $eq: current._id } };
        for (const item of empty) {
            $unset[`${item.path}._file_id`] = '';
            // the exact value that was read, always as an `$eq` (or `$type` for null), never as a bare object.
            // `{ $eq: null }` is not used: on a path with an array index (`content.0.attachment._file_id`) it also
            // matches a document where the field name `0` is missing in the elements, whatever the value at the index
            // is, so a pointer written in between would be removed. `$type` has no such match.
            const emptyValue = item.attachment._file_id;
            filter[`${item.path}._file_id`] = emptyValue === null ? { $type: 'null' } : { $eq: emptyValue };
        }
        if (ctx.kind === KIND_LIVE) {
            // a document without a version is guarded as well: it must still be without one when the keys are removed
            const versionId = root.meta ? root.meta.versionId : undefined;
            filter['meta.versionId'] = versionId === undefined ? { $exists: false } : { $eq: versionId };
        }
        const result = await ctx.collection.updateOne(filter, { $unset });
        if (result.matchedCount === 0) {
            return 'conflict';
        }
        this.attachmentsEmptyFileIdRemoved += empty.length;
        this.adminLogger.logInfo(`_id ${current._id} _uuid ${root._uuid}: removed ${empty.length} empty _file_id`);
        return 'done';
    }

    /**
     * Where the resource is inside the stored document: under `resource` for history, except for old-format
     * history versions, which hold the resource at the top level, like a live document.
     */
    _layoutOf (doc, ctx) {
        return ctx.kind === KIND_HISTORY && doc.resource ? { root: doc.resource, prefix: 'resource.' } : { root: doc, prefix: '' };
    }

    /**
     * @returns {Promise<'done'|'conflict'>}
     */
    async _attemptAsync (current, ctx) {
        const { root, prefix } = this._layoutOf(current, ctx);
        const uuid = root._uuid;
        // only a truthy `_file_id` points to a GridFS file, as in the read path of the server: a `null` or an empty
        // value has nothing to move and there is no file to read for it. The key is removed, with the pointers of the
        // document or alone, so that the document is not found again by a run or a check for `_file_id`
        const attachments = this._attachmentsOf(root, prefix);
        const pending = attachments.filter((a) => a.attachment._file_id);
        const empty = attachments.filter((a) => a.attachment._file_id !== undefined && !a.attachment._file_id);
        if (pending.length === 0) {
            if (empty.length === 0) {
                this.documentsSkippedNothingToDo += 1;
                return 'done';
            }
            return this._removeEmptyFileIdsAsync(current, ctx, root, empty);
        }
        const pendingFileIds = pending.map((a) => String(a.attachment._file_id)).join(',');
        const lastUpdatedMs = this._toEpochMs(root.meta && root.meta.lastUpdated);
        if (lastUpdatedMs === null) {
            this.documentsSkippedInvalidLastUpdated += 1;
            this.adminLogger.logError(`Cannot migrate _uuid ${uuid} _file_id ${pendingFileIds}: meta.lastUpdated is missing or unparseable`);
            return 'done';
        }

        // sizes first: the threshold is decided on `fs.files.length` before any download
        const plan = [];
        for (const item of pending) {
            const fileId = String(item.attachment._file_id);
            if (item.attachment._blobMeta !== undefined || item.attachment.data !== undefined) {
                this.attachmentsSkippedMixed += 1;
                this.adminLogger.logError(
                    `_id ${current._id} _uuid ${uuid} _file_id ${fileId}: attachment holds _file_id next to data or _blobMeta. Leaving the attachment as it is.`
                );
                continue;
            }
            const file = await ctx.filesCollection.findOne({ _id: new ObjectId(fileId) }, { projection: { length: 1 } });
            if (!file) {
                this.attachmentsGridFsMissing += 1;
                this.adminLogger.logError(`_id ${current._id} _uuid ${uuid} _file_id ${fileId}: GridFS file not found. Leaving the attachment as it is.`);
                continue;
            }
            plan.push({ ...item, fileId, length: file.length, big: this._exceedsThreshold(file.length) });
        }
        if (plan.length === 0) {
            return 'done';
        }

        // 16 MB guard before touching the bucket: the inline attachments are added to the document
        const inlineBytes = plan.filter((p) => !p.big).reduce((sum, p) => sum + p.length + PER_ATTACHMENT_OVERHEAD_BYTES, 0);
        const bigCount = plan.filter((p) => p.big).length;
        const estimate = BSON.calculateObjectSize(current) + inlineBytes + bigCount * PER_ATTACHMENT_OVERHEAD_BYTES;
        if (estimate > MAX_DOCUMENT_BYTES) {
            this.documentsTooLarge += 1;
            this.adminLogger.logError(
                `_id ${current._id} _uuid ${uuid} _file_id ${plan.map((p) => p.fileId).join(',')}: the document with its inline attachments would be about ${estimate} bytes, ` +
                `over the 16 MB limit. Not written.`
            );
            return 'done';
        }

        if (this.dryRun) {
            for (const item of plan) {
                if (item.big) {
                    this.attachmentsAboveThreshold += 1;
                } else {
                    this.attachmentsBelowThreshold += 1;
                }
                this.bytesMoved += item.length;
            }
            this.documentsMigrated += 1;
            this.attachmentsEmptyFileIdRemoved += empty.length;
            this.adminLogger.logInfo(
                `[DRY RUN] _id ${current._id} _uuid ${uuid}: ${plan.filter((p) => p.big).length} above and ` +
                `${plan.filter((p) => !p.big).length} below threshold, _file_id ${plan.map((p) => p.fileId).join(',')}`
            );
            return 'done';
        }

        const $set = {};
        const $unset = {};
        const filter = { _id: { $eq: current._id } };
        const newLiveKeys = [];
        let toCloud = 0;
        let inlined = 0;
        let bytes = 0;
        let writeAttempted = false;
        try {
            for (const item of plan) {
                const data = await this._downloadAsync(ctx, item.fileId);
                if (Buffer.byteLength(data, 'utf8') !== item.length) {
                    throw new Error(`downloaded size of _file_id ${item.fileId} differs from fs.files.length`);
                }
                if (item.big) {
                    const hash = await computeContentHashAsync(data);
                    const key = ctx.kind === KIND_HISTORY ? this._buildHistoryKey(uuid, hash) : this._buildLiveKey(uuid, lastUpdatedMs, hash);
                    const uploaded = await this._ensureObjectAsync(ctx, key, data, hash, uuid, newLiveKeys, item.fileId);
                    if (!uploaded) {
                        await this._cleanupLiveKeysAsync(ctx, newLiveKeys, uuid);
                        return 'done';
                    }
                    $set[`${item.path}._blobMeta`] = { hash, rawSize: Math.ceil(item.length / 1024), lastUpdated: root.meta.lastUpdated };
                    toCloud += 1;
                } else {
                    $set[`${item.path}.data`] = data;
                    inlined += 1;
                }
                $unset[`${item.path}._file_id`] = '';
                filter[`${item.path}._file_id`] = { $eq: item.attachment._file_id };
                bytes += item.length;
            }
            for (const item of empty) {
                $unset[`${item.path}._file_id`] = '';
                // an exact value as an `$eq` (`$type` for null, see `_removeEmptyFileIdsAsync`)
                const emptyValue = item.attachment._file_id;
                filter[`${item.path}._file_id`] = emptyValue === null ? { $type: 'null' } : { $eq: emptyValue };
            }
            if (ctx.kind === KIND_LIVE) {
                filter['meta.versionId'] = { $eq: root.meta.versionId };
            }
            writeAttempted = true;
            const result = await ctx.collection.updateOne(filter, { $set, $unset });
            if (result.matchedCount > 0) {
                this.documentsMigrated += 1;
                this.attachmentsToCloudStorage += toCloud;
                this.attachmentsInlined += inlined;
                this.attachmentsEmptyFileIdRemoved += empty.length;
                this.bytesMoved += bytes;
                this.adminLogger.logInfo(
                    `_id ${current._id} _uuid ${uuid} migrated: ${toCloud} to cloud storage, ${inlined} inline, ` +
                    `_file_id ${plan.map((p) => p.fileId).join(',')}`
                );
                return 'done';
            }
            await this._cleanupUnreferencedLiveKeysAsync(current, ctx, newLiveKeys, uuid);
            return 'conflict';
        } catch (err) {
            // a write error does not say whether the server applied it (lost acknowledgement, failover), and a read
            // after it can be stale: once the write was sent the uploaded objects are never deleted. An unused object
            // is harmless, a rerun reuses it; a deleted object that the document now references loses the data.
            const applied = writeAttempted ? await this._countAppliedAsync(current, ctx, plan, $set) : 0;
            if (applied === plan.length) {
                this.documentsMigrated += 1;
                this.attachmentsToCloudStorage += toCloud;
                this.attachmentsInlined += inlined;
                this.attachmentsEmptyFileIdRemoved += empty.length;
                this.bytesMoved += bytes;
                this.adminLogger.logInfo(
                    `_id ${current._id} _uuid ${uuid} migrated: ${toCloud} to cloud storage, ${inlined} inline, ` +
                    `_file_id ${pendingFileIds}. The write reported an error (${err.message}) but the document holds the result.`
                );
                return 'done';
            }
            this.documentsFailed += 1;
            if (!writeAttempted) {
                await this._cleanupLiveKeysAsync(ctx, newLiveKeys, uuid);
                this.adminLogger.logError(`Failed for _id ${current._id} _uuid ${uuid} _file_id ${pendingFileIds}: ${err.message}`);
            } else {
                this.adminLogger.logError(
                    `Failed for _id ${current._id} _uuid ${uuid} _file_id ${pendingFileIds}: ${err.message}. ` +
                    'It is unknown whether the write was applied, so the uploaded objects were kept. Check the document and run again.'
                );
            }
            return 'done';
        }
    }

    /**
     * After a lost version conflict: deletes this attempt's live objects, except those the stored document
     * references (another run may have reused the same key and written a document that points at it).
     * If the document cannot be read nothing is deleted.
     */
    async _cleanupUnreferencedLiveKeysAsync (current, ctx, newLiveKeys, uuid) {
        try {
            const stored = await ctx.collection.findOne({ _id: { $eq: current._id } });
            if (stored) {
                const { root, prefix } = this._layoutOf(stored, ctx);
                const referenced = new Set(this._attachmentsOf(root, prefix)
                    .filter((a) => a.attachment._blobMeta && a.attachment._blobMeta.hash)
                    .map((a) => this._buildLiveKey(uuid, this._toEpochMs(a.attachment._blobMeta.lastUpdated), a.attachment._blobMeta.hash)));
                for (let i = newLiveKeys.length - 1; i >= 0; i--) {
                    if (referenced.has(newLiveKeys[i])) {
                        newLiveKeys.splice(i, 1);
                    }
                }
            }
        } catch (readError) {
            this.adminLogger.logError(`_id ${current._id}: could not read the document after the version conflict, the uploaded objects were kept: ${readError.message}`);
            return;
        }
        await this._cleanupLiveKeysAsync(ctx, newLiveKeys, uuid);
    }

    /**
     * After a write error: how many planned attachments the stored document already holds in their migrated form.
     * Returns -1 when the document cannot be read, so the caller keeps the objects.
     * @returns {Promise<number>}
     */
    async _countAppliedAsync (current, ctx, plan, $set) {
        try {
            const stored = await ctx.collection.findOne({ _id: { $eq: current._id } });
            if (!stored) {
                return 0;
            }
            return plan.filter((item) => {
                const attachment = item.path.split('.').reduce((node, key) => (node === undefined || node === null ? undefined : node[key]), stored);
                if (!attachment || attachment._file_id !== undefined) {
                    return false;
                }
                const meta = $set[`${item.path}._blobMeta`];
                return meta ? attachment._blobMeta && attachment._blobMeta.hash === meta.hash : attachment.data === $set[`${item.path}.data`];
            }).length;
        } catch (readError) {
            this.adminLogger.logError(`_id ${current._id}: could not read the document after the write error: ${readError.message}`);
            return -1;
        }
    }

    /**
     * Upload with `ifNoneMatch`. An object already at the key is fine when it holds the same bytes (a content-addressed
     * history key, or this document's own earlier run); different bytes are never overwritten.
     * @returns {Promise<boolean>} false when the key holds foreign bytes
     */
    async _ensureObjectAsync (ctx, key, data, hash, uuid, newLiveKeys, fileId) {
        const response = await ctx.cloudStorageClient.uploadAsync({ filePath: key, data: Buffer.from(data, 'utf8'), ifNoneMatch: true });
        if (response !== null) {
            if (ctx.kind === KIND_LIVE) {
                newLiveKeys.push(key);
            }
            return true;
        }
        let existing;
        try {
            existing = await ctx.cloudStorageClient.downloadAsync(key);
        } catch (err) {
            // not a collision: the object could not be read, so nothing is known about its bytes. Counted as a
            // failure, which a rerun retries, instead of a skip that a rerun leaves alone.
            throw new Error(`Could not read the existing object at ${key} to compare its bytes: ${err.message}`);
        }
        if (typeof existing === 'string' && await computeContentHashAsync(existing) === hash) {
            this.adminLogger.logInfo(`Key ${key} already holds this attachment's bytes; reusing it`);
            return true;
        }
        this.documentsSkippedKeyCollision += 1;
        this.adminLogger.logError(`Key collision for _uuid ${uuid} _file_id ${fileId} at ${key}: an object with other bytes exists and was not overwritten. Skipping.`);
        return false;
    }

    // Only live objects are removed: a history object is shared by every version with the same bytes, so one that
    // another document may already use is never deleted by a failed attempt (it stays as an orphan).
    async _cleanupLiveKeysAsync (ctx, keys, uuid) {
        while (keys.length > 0) {
            const key = keys.pop();
            try {
                await ctx.cloudStorageClient.deleteAsync(key);
                this.orphanCleanups += 1;
            } catch (err) {
                this.adminLogger.logError(`Failed to delete orphaned upload at ${key} for _uuid ${uuid}: ${err.message}`);
            }
        }
    }

    // ---- batches and passes ----

    /**
     * The arguments that continue this run after the last processed document: every option of the current run,
     * with `--startId` moved forward. `--count` is left out, it limits one run, not the rest of the collection.
     * @param {'live'|'history'} kind
     * @returns {string[]}
     */
    _resumeArguments (kind) {
        const args = ['--collection', kind, '--startId', String(this.lastProcessedId)];
        if (this.endId) {
            args.push('--endId', this.endId);
        }
        if (this.fromDate) {
            args.push('--fromDate', this.fromDate);
        }
        if (this.toDate) {
            args.push('--toDate', this.toDate);
        }
        if (this.uuids) {
            args.push('--ids', this.uuids.join(','));
        }
        if (this.dryRun) {
            args.push('--dryRun');
        }
        args.push('--thresholdKB', String(this.thresholdKB), '--batchSize', String(this.batchSize), '--concurrency', String(this.concurrency));
        return args;
    }

    /**
     * Runs `work` and keeps the Mongo session alive meanwhile: a batch of large files can take longer than the
     * server's session timeout, and an expired session kills the cursor.
     */
    async _keepSessionAliveAsync (db, sessionId, work) {
        const timer = setInterval(() => {
            db.admin().command({ refreshSessions: [sessionId] }).catch((err) => {
                this.adminLogger.logError(`Failed to refresh the Mongo session: ${err.message}`);
            });
        }, this.SESSION_REFRESH_INTERVAL_MS);
        try {
            return await work();
        } finally {
            clearInterval(timer);
        }
    }

    async processBatch (ctx) {
        this.adminLogger.logInfo(`Processing ${ctx.kind} batch ${this.batchCount}`);
        await async.mapLimit(this.currentBatch, this.concurrency, async (doc) => {
            try {
                await this.processRecordAsync(doc, ctx);
            } catch (err) {
                this.documentsFailed += 1;
                this.adminLogger.logError(`Unexpected error for _id ${doc._id}: ${err.message}`);
            }
        });
        this.currentBatch = [];
        this.adminLogger.logInfo(
            `Processed ${ctx.kind} batch ${this.batchCount}, migrated: ${this.documentsMigrated}, ` +
            `attachments to cloud: ${this.attachmentsToCloudStorage}, inline: ${this.attachmentsInlined}, ` +
            `above threshold: ${this.attachmentsAboveThreshold}, below threshold: ${this.attachmentsBelowThreshold}, ` +
            `skipped(nothing to do): ${this.documentsSkippedNothingToDo}, skipped(deleted): ${this.documentsSkippedDeleted}, ` +
            `skipped(key-collision): ${this.documentsSkippedKeyCollision}, skipped(invalid-lastUpdated): ${this.documentsSkippedInvalidLastUpdated}, ` +
            `skipped attachments(mixed): ${this.attachmentsSkippedMixed}, empty _file_id removed: ${this.attachmentsEmptyFileIdRemoved}, too-large: ${this.documentsTooLarge}, gridfs-missing: ${this.attachmentsGridFsMissing}, ` +
            `version-conflict-retries: ${this.documentsVersionConflictRetries}, orphan-cleanups: ${this.orphanCleanups}, ` +
            `failed: ${this.documentsFailed}, bytes moved: ${this.bytesMoved}, ` +
            `last processed _id: ${this.lastProcessedId}, last processed _uuid: ${this.lastProcessedUuid}. ` +
            `To resume after this batch: ${this._resumeArguments(ctx.kind).join(' ')} ` +
            `(Action form: ${this._resumeArguments(ctx.kind).join(',')})`
        );
        this.batchCount += 1;
    }

    async _runPassAsync (kind, client, clientConfig, mainDb) {
        const session = client.startSession();
        try {
            const sessionId = session.serverSession.id;
            const db = client.db(clientConfig.db_name);
            const collection = db.collection(kind === KIND_HISTORY ? HISTORY_COLLECTION : LIVE_COLLECTION);
            const ctx = this.buildPassContext(kind, collection, mainDb);
            this.adminLogger.logInfo(`Starting the ${kind} pass over ${collection.collectionName}`, { session_id: sessionId });

            const foundUuids = this.uuids ? new Set() : null;
            let cursor = collection.find(this._buildQuery(kind), { session })
                .sort({ _id: 1 })
                .maxTimeMS(CURSOR_MAX_TIME_MS)
                .batchSize(this.batchSize)
                .addCursorFlag('noCursorTimeout', true);
            const countIsSet = this.count !== undefined && this.count !== null;
            if (countIsSet && this.count > 0) {
                cursor = cursor.limit(this.count);
            }

            // between cursor reads the session is refreshed here; the time spent on a batch is covered by the timer
            // in `_keepSessionAliveAsync`
            let refreshTimestamp = moment();
            while (!(countIsSet && this.count === 0) && await cursor.hasNext()) {
                if (moment().diff(refreshTimestamp, 'seconds') > CURSOR_LOOP_REFRESH_AFTER_SECONDS) {
                    await db.admin().command({ refreshSessions: [sessionId] });
                    refreshTimestamp = moment();
                }
                const doc = await cursor.next();
                if (!doc) {
                    this.adminLogger.logError('error in getting next document from cursor');
                    break;
                }
                this.currentBatch.push(doc);
                this.lastProcessedId = doc._id;
                const uuid = kind === KIND_HISTORY && doc.resource ? doc.resource._uuid : doc._uuid;
                this.lastProcessedUuid = uuid;
                if (foundUuids) {
                    foundUuids.add(uuid);
                }
                if (this.currentBatch.length >= this.batchSize) {
                    await this._keepSessionAliveAsync(db, sessionId, () => this.processBatch(ctx));
                }
            }
            if (this.currentBatch.length > 0) {
                await this._keepSessionAliveAsync(db, sessionId, () => this.processBatch(ctx));
            }
            if (foundUuids) {
                const notFound = this.uuids.filter((u) => !foundUuids.has(u));
                if (notFound.length) {
                    this.adminLogger.logError(
                        `The following requested _uuid(s) had nothing to migrate in the ${kind} pass: ${notFound.join(', ')}`
                    );
                }
            }
            this.adminLogger.logInfo(`Finished the ${kind} pass. Last processed _id: ${this.lastProcessedId}`);
        } finally {
            try {
                await session.endSession();
            } catch (cleanupErr) {
                this.adminLogger.logError(`Failed to end Mongo session: ${cleanupErr.message}`);
            }
        }
    }

    /** Same condition as HistoryReadRouter.readsFromClickHouse('DocumentReference'). */
    _historyIsReadFromClickHouse () {
        return Boolean(this.configManager.kafkaV2EnableEvents) &&
            this.configManager.resourceHistoryKafkaResources.includes('DocumentReference');
    }

    async processAsync () {
        const clients = [];
        try {
            this.adminLogger.logInfo(
                `Parameters: collection ${this.collection}, thresholdKB ${this.thresholdKB}, dryRun ${this.dryRun}, ` +
                `batchSize ${this.batchSize}, concurrency ${this.concurrency}, startId ${this.startId}, endId ${this.endId}, ` +
                `count ${this.count}, fromDate ${this.fromDate}, toDate ${this.toDate}, ids ${this.uuids ? this.uuids.length : 0}`
            );
            if (!this.dryRun && !this.configManager.enableBase64FieldCloudStorageForDocumentReference) {
                throw new Error(
                    'The DocumentReference cloud storage flags are off (BASE64_FIELD_CLOUD_STORAGE_ENABLED and ' +
                    'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED). Turn both on before a real run: with them off ' +
                    'the server does not read the attachments this script moves to cloud storage. A dry run does not need them.'
                );
            }
            if (PASSES[this.collection].includes(KIND_HISTORY) && this._historyIsReadFromClickHouse()) {
                const message =
                    'DocumentReference history is read from ClickHouse (ENABLE_EVENTS_KAFKA_V2 is on and DocumentReference is in ' +
                    'RESOURCE_HISTORY_KAFKA_RESOURCES). This script rewrites only the MongoDB history, so the versions the server ' +
                    'reads would keep pointing at GridFS.';
                if (!this.dryRun) {
                    throw new Error(`${message} Use --collection live, or migrate the ClickHouse rows first.`);
                }
                this.adminLogger.logError(`WARNING: ${message} A real run of the history pass is refused in this environment.`);
            }
            const clientConfig = await this.mongoDatabaseManager.getClientConfigAsync();
            const mainClient = await this.mongoDatabaseManager.createClientAsync(clientConfig);
            clients.push(mainClient);
            const mainDb = mainClient.db(clientConfig.db_name);

            for (const kind of PASSES[this.collection]) {
                if (kind === KIND_LIVE) {
                    await this._runPassAsync(KIND_LIVE, mainClient, clientConfig, mainDb);
                } else {
                    const historyConfig = await this.mongoDatabaseManager.getResourceHistoryConfigAsync();
                    // without a connection of its own the history lives in the main database, as the server reads it
                    let historyClient = mainClient;
                    if (historyConfig.connection) {
                        historyClient = await this.mongoDatabaseManager.createClientAsync(historyConfig);
                        clients.push(historyClient);
                    }
                    await this._runPassAsync(KIND_HISTORY, historyClient, historyConfig, mainDb);
                }
            }
            this.adminLogger.logInfo('Finished script');
            const outcome = this.dryRun
                ? `Would migrate ${this.documentsMigrated} documents (${this.attachmentsAboveThreshold} attachments above the threshold, ` +
                  `${this.attachmentsBelowThreshold} below)`
                : `Migrated ${this.documentsMigrated} documents (${this.attachmentsToCloudStorage} attachments to cloud storage, ` +
                  `${this.attachmentsInlined} inline)`;
            this.adminLogger.logInfo(
                `${outcome}, failed ${this.documentsFailed}, too large ${this.documentsTooLarge}, ` +
                `gridfs missing ${this.attachmentsGridFsMissing}, bytes moved: ${this.bytesMoved}, ` +
                `skipped: nothing to do ${this.documentsSkippedNothingToDo}, key collision ${this.documentsSkippedKeyCollision}, ` +
                `invalid lastUpdated ${this.documentsSkippedInvalidLastUpdated}, mixed attachments ${this.attachmentsSkippedMixed}, ` +
                `empty _file_id removed ${this.attachmentsEmptyFileIdRemoved}`
            );
            if (this.documentsFailed > 0) {
                this.adminLogger.logError(
                    `${this.documentsFailed} documents failed and still have their _file_id. A run with --startId does not ` +
                    'pick them up again: run the same command once more without --startId.'
                );
            }
            const staying =
                this.documentsSkippedKeyCollision +
                this.documentsTooLarge +
                this.documentsSkippedInvalidLastUpdated +
                this.attachmentsSkippedMixed +
                this.attachmentsGridFsMissing;
            if (!this.dryRun && staying > 0) {
                this.adminLogger.logError(
                    `${staying} documents or attachments stay as they are and a run again does not move them (key collision, ` +
                    'too large, gridfs missing, invalid lastUpdated, mixed attachments: see the lines above). The exit code does ' +
                    'not show them. Look at them by hand before the GridFS data is removed.'
                );
            }
            await this.shutdown();
            return {
                documentsFailed: this.documentsFailed,
                documentsSkippedKeyCollision: this.documentsSkippedKeyCollision,
                documentsTooLarge: this.documentsTooLarge
            };
        } catch (e) {
            this.adminLogger.logError(`ERROR: ${e}`);
            throw new RethrownError({
                message: `Error migrating DocumentReference GridFS attachments: ${e.message}`,
                error: e,
                source: 'MigrateDocumentReferenceGridFsAttachmentsRunner.processAsync'
            });
        } finally {
            for (const client of clients) {
                try {
                    await this.mongoDatabaseManager.disconnectClientAsync(client);
                } catch (cleanupErr) {
                    this.adminLogger.logError(`Failed to disconnect Mongo client: ${cleanupErr.message}`);
                }
            }
        }
    }
}

/**
 * The exit code of a script run: 1 when a document failed, so a job that shows success has had no failure.
 * A failed document keeps its _file_id and moves on a run again. A key collision or a document that is too
 * large does not clear on a run again; both are counted on the closing line, and neither changes the exit code.
 * @param {{documentsFailed: number, documentsSkippedKeyCollision: number, documentsTooLarge: number}} result
 * @returns {number}
 */
function exitCodeOf (result) {
    return result.documentsFailed > 0 ? 1 : 0;
}

module.exports = { MigrateDocumentReferenceGridFsAttachmentsRunner, exitCodeOf };
