const { assertTypeEquals } = require('../utils/assertType');
const { ConfigManager } = require('../utils/configManager');
const { RequestSpecificCache } = require('../utils/requestSpecificCache');
const { PreSaveManager } = require('../preSaveHandlers/preSave');
const { PreSaveOptions } = require('../preSaveHandlers/preSaveOptions');
const { RethrownError } = require('../utils/rethrownError');
const { BLOB_OP, BINARY_DATA_VALUE_PLACEHOLDER } = require('../constants');
const { logError, logInfo, logWarn } = require('../operations/common/logging');
const base64DataResources = require('./base64DataResources.json');
const { CloudStorageClient } = require('../utils/cloudStorageClient');
const { computeContentHashAsync } = require('../utils/contentHash');
const {
    InvalidLiveObjectPathError,
    createLiveObjectKeys,
    resolveLeafPath
} = require('../utils/liveObjectKey');
const { Base64LeafConflict } = require('../utils/base64LeafConflict');
const deepEqual = require('fast-deep-equal');
const deepcopy = require('deepcopy');

// Request-scoped stash of the bytes uploaded by INSERT, so transformHistoryAsync can mirror them to
// the history bucket without re-fetching from S3. `changed` marks whether this write uploaded new
// content or reused an existing object.
const ORIGINAL_DATA_CACHE_NAME = 'base64DataManager.originalData';

// Request-scoped index of that stash: uuid -> its keys, so the leaves of one resource are found
// without going through those of every other resource of the request (a $merge of many)
const ORIGINAL_DATA_INDEX_CACHE_NAME = 'base64DataManager.originalDataIndex';

// Request-scoped stash of the existing DB bytes + hash captured by RETRIEVE, so a later INSERT can
// detect an unchanged payload and reuse the existing history object.
const CURRENT_DATA_CACHE_NAME = 'base64DataManager.currentData';

// Request-scoped marker: a leaf explicitly determined to be untouched this request (an omitted
// `$merge` field under smartMerge, or a PATCH that never touches a configured path at all) — no
// bytes are available and none are needed; _processEntry must skip it rather than infer a removal
// from mere absence.
const UNCHANGED_LEAF_CACHE_NAME = 'base64DataManager.unchangedLeaf';

// Request-scoped fingerprints of the array elements of the version a PUT read, by position, so a
// retry can tell whether another writer moved an attachment (see _refuseMovedArrayLeavesAsync)
const READ_ELEMENT_CACHE_NAME = 'base64DataManager.readElement';

// The scope of a listing that is deleted from: every key of a resource, which only deleting the
// resource itself asks for. Anything else names the one attachment (or the earlier key form) whose
// keys may go, as `{ path }`.
const WHOLE_RESOURCE = Object.freeze({ wholeResource: true });

/**
 * @classdesc Offloads large base64 payloads (e.g. `Binary.data`) out of MongoDB into cloud storage
 *            so documents stay small. The fields to externalize are driven by
 *            `base64DataResources.json` (`resourceType -> [{ dataPath, blobMetaPath }]`), so
 *            onboarding a field is config-only.
 *
 *            When a field's base64 string exceeds `base64FieldDataThresholdKB`, the inline value is
 *            stripped and replaced with a `_blobMeta` sidecar `{ hash, rawSize, lastUpdated }` (a
 *            plain object; the `BlobMeta` FHIR class only wraps it on the class write path).
 *            `lastUpdated` doubles as the live-bucket key's timestamp. Two buckets hold the bytes:
 *            - live (`base64FieldCloudStorageClient`): the current version, keyed by a per-change
 *              timestamp `{Type}_4_0_0/{uuid}/{lastUpdatedMs}` (`_buildLiveKey`). The key is claimed
 *              via `If-None-Match` and never regenerated once superseded. A superseding write keeps
 *              the version that was in Mongo when the request first read it (and anything newer),
 *              so a reader holding the immediately previous `_blobMeta` still finds its object, and
 *              sweeps only keys strictly older than that. A reader two or more versions behind can
 *              still miss; its read degrades to `data` omitted, never an error.
 *            - history (`historyResourceCloudStorageClient`): every version, keyed by content hash
 *              `{Type}_4_0_0_History/{uuid}/{hash}` (`_buildHistoryKey`).
 *
 *            Flows (detailed on each method): INSERT (`transformAsync` + `BLOB_OP.INSERT`) uploads
 *            over-threshold leaves and writes the sidecar; RETRIEVE downloads bytes back onto `data`
 *            for serialization/diffing/patch; HISTORY (`transformHistoryAsync`) mirrors the version
 *            to the history bucket and placeholders raw payloads in patch diagnostics; the update
 *            managers call `resolveWriteForExternalizedDataChange` to reconcile this request's data
 *            (by hash, since the sidecar is invisible to the merge diff) against the version being
 *            written over.
 *
 *            Two request-scoped stashes keyed by `{uuid}|{resolved-path}` coordinate these steps
 *            without re-fetching from S3: originalData `{ hash, content?, changed }` (INSERT) and
 *            currentData `{ content, hash }` (RETRIEVE).
 *
 *            Every entry point is a no-op when the feature is disabled or the resource type has no
 *            configured paths, so callers may invoke it unconditionally.
 */
class Base64DataManager {
    /**
     * @param {Object} deps
     * @param {import('../utils/cloudStorageClient').CloudStorageClient|null} deps.base64FieldCloudStorageClient
     *        Live-bucket client (current-version bytes). Non-null only when the feature is enabled.
     * @param {import('../utils/cloudStorageClient').CloudStorageClient|null} deps.historyResourceCloudStorageClient
     *        History-bucket client (per-version bytes). Non-null only when the feature is enabled.
     * @param {ConfigManager} deps.configManager Supplies `enableBase64FieldCloudStorage` and
     *        `base64FieldDataThresholdKB`.
     * @param {RequestSpecificCache} deps.requestSpecificCache Backs the two per-request stashes.
     * @param {PreSaveManager} deps.preSaveManager Populates `_uuid` before a key is built on paths
     *        where preSave hasn't run yet (INSERT).
     */
    constructor ({ base64FieldCloudStorageClient, historyResourceCloudStorageClient, configManager, requestSpecificCache, preSaveManager }) {
        assertTypeEquals(configManager, ConfigManager);
        assertTypeEquals(requestSpecificCache, RequestSpecificCache);
        assertTypeEquals(preSaveManager, PreSaveManager);
        this.enableBase64FieldCloudStorage = configManager.enableBase64FieldCloudStorage;
        this.base64FieldDataThresholdKB = configManager.base64FieldDataThresholdKB;

        if (this.enableBase64FieldCloudStorage) {
            assertTypeEquals(base64FieldCloudStorageClient, CloudStorageClient)
            assertTypeEquals(historyResourceCloudStorageClient, CloudStorageClient)
        }
        this.base64FieldCloudStorageClient = base64FieldCloudStorageClient;
        this.historyResourceCloudStorageClient = historyResourceCloudStorageClient;
        this.requestSpecificCache = requestSpecificCache;
        this.preSaveManager = preSaveManager;
        // Every configured path. Whatever protects a `_blobMeta` pointer already in a stored
        // document (merge, reconcile, cleanup, history, delete) works on this set, whatever
        // the flag.
        this.resourcePaths = base64DataResources;
        // The paths new data is externalized on and read back from (INSERT, RETRIEVE, search
        // projection). DocumentReference is in it only when its own flag is on; otherwise it stays
        // on GridFS and its pointers are kept but not followed.
        this.externalizationPaths = configManager.enableBase64FieldCloudStorageForDocumentReference
            ? base64DataResources
            : Object.fromEntries(
                Object.entries(base64DataResources).filter(([type]) => type !== 'DocumentReference')
            );
    }

    /**
     * The key builders for `resourcePaths`, with the shapes of the paths built once; built again
     * only when `resourcePaths` is replaced.
     * @returns {ReturnType<typeof createLiveObjectKeys>}
     */
    get liveObjectKeys () {
        if (this._liveObjectKeysPaths !== this.resourcePaths) {
            this._liveObjectKeys = createLiveObjectKeys(this.resourcePaths);
            this._liveObjectKeysPaths = this.resourcePaths;
        }
        return this._liveObjectKeys;
    }

    /**
     * Walk the configured base64 fields on `resource`; direction depends on `operation`:
     *  - `BLOB_OP.INSERT`: upload each over-threshold leaf to the live bucket, strip it, and write
     *    the `_blobMeta` sidecar. Bytes are stashed for `transformHistoryAsync`.
     *  - `BLOB_OP.RETRIEVE`: download each sidecar's bytes back onto `data` so merge/patch/response
     *    flows see real content (accurate patches, correct no-op short-circuits).
     *  - `BLOB_OP.DELETE`: ensure the history bucket holds this version's bytes (checking there
     *    first, only fetching the live bucket if missing) and leave the resource `_blobMeta`-only,
     *    ahead of the delete-caused history write.
     * No-op when disabled, the resource type has no configured paths, or nothing matches.
     * @param {Object} resource - mutated in place and returned.
     * @param {string} operation - `BLOB_OP.INSERT` / `BLOB_OP.RETRIEVE` / `BLOB_OP.DELETE`; any
     *        other value is a no-op.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} [requestInfo] - enables the preSave
     *        `_uuid` step (INSERT) and the per-request stashes; RETRIEVE still works without it.
     * @param {{alwaysCreateNew?: boolean, historyRead?: boolean}} [options] - `alwaysCreateNew: true`
     *        (INSERT; PUT/PATCH, which have no version check) always uploads a fresh live object
     *        instead of skipping on unchanged content (superseded-key cleanup is recorded on any
     *        rotation). `historyRead: true` (RETRIEVE; history/version reads) hydrates each version's
     *        bytes from the history bucket keyed by `_blobMeta.hash`, bypassing the live bucket and
     *        the per-request stash.
     * @returns {Promise<Object>} the same `resource`.
     */
    async transformAsync (resource, operation, requestInfo, options = {}) {
        if (!resource || !this.enableBase64FieldCloudStorage) {
            return resource;
        }
        const entries = this.resourcePaths[resource.resourceType];
        if (!entries) {
            return resource;
        }
        // Absent when the type is configured but not externalized (DocumentReference, flag off)
        const externalizationEntries = this.externalizationPaths[resource.resourceType];
        if (operation === BLOB_OP.INSERT) {
            if (!externalizationEntries) {
                this._dropReplacedPointers(resource, entries);
                return resource;
            }
            // Keys are derived from `_uuid`; on create/update paths preSave hasn't populated it yet.
            // preSave is idempotent, so running it here (and again later) is safe.
            if (!resource._uuid && requestInfo) {
                await this.preSaveManager.preSaveAsync({
                    resource,
                    options: PreSaveOptions.fromRequestInfo(requestInfo)
                });
            }
            for (const entry of externalizationEntries) {
                await this._processEntry(resource, entry, requestInfo, options.alwaysCreateNew);
            }
        } else if (operation === BLOB_OP.RETRIEVE) {
            for (const entry of externalizationEntries || []) {
                await this._processRetrieveEntry(resource, entry, requestInfo, options.historyRead === true);
            }
        } else if (operation === BLOB_OP.DELETE) {
            for (const entry of entries) {
                await this._processDeleteEntry(resource, entry, !!externalizationEntries);
            }
        }
        return resource;
    }

    /**
     * INSERT for a type that is not externalized (DocumentReference, flag off): nothing is
     * uploaded, but a leaf that now holds new content (a `data` string, or the GridFS `_file_id`
     * the attachment step gave it) no longer matches its pointer, so the pointer is removed.
     * Otherwise the leaf would hold both. The live object is not recorded for cleanup and stays
     * in place.
     * A pointer on a leaf with neither is the stored value kept, and stays.
     * @param {Object} resource - mutated in place.
     * @param {Array<{dataPath: string, blobMetaPath: string}>} entries
     * @returns {void}
     * @private
     */
    _dropReplacedPointers (resource, entries) {
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            this._processPathsSync(resource, dataSegments, [], ({ parent, key }) => {
                if (!parent || !parent[blobMetaLeaf]) {
                    return;
                }
                const holdsData = typeof parent[key] === 'string' && parent[key].length > 0;
                if (holdsData || parent._file_id) {
                    this._clearField(parent, blobMetaLeaf);
                }
            });
        }
    }

    /**
     * True if any configured leaf for `resource.resourceType` currently has `_blobMeta` set on
     * `resource` — i.e. is externalized. Used to decide whether a naive full-object equality check
     * is safe to run as-is (it isn't, once a leaf is externalized — see resourceMerger).
     * @param {Object} resource
     * @returns {boolean}
     */
    hasExternalizedLeaf (resource) {
        if (!resource || !this.enableBase64FieldCloudStorage) {
            return false;
        }
        const entries = this.resourcePaths[resource.resourceType];
        if (!entries) {
            return false;
        }
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            let found = false;
            this._processPathsSync(resource, dataSegments, [], ({ parent }) => {
                const blobMeta = parent ? parent[blobMetaLeaf] : undefined;
                if (blobMeta && blobMeta.hash) {
                    found = true;
                }
            });
            if (found) {
                return true;
            }
        }
        return false;
    }

    /**
     * Whether a merge of a request into `currentResource` should leave the pointers out: the
     * resource type is externalized (the flag of DocumentReference counts), keeps an attachment in
     * an array, and `currentResource` has one of them in S3. A value that is not in an array
     * (`Binary.data`) is not concerned.
     * @param {Object} currentResource
     * @returns {boolean}
     */
    canMergeWithoutPointers (currentResource) {
        if (!currentResource || !this.enableBase64FieldCloudStorage) {
            return false;
        }
        const entries = this.externalizationPaths[currentResource.resourceType];
        if (!entries || !entries.some(
            (entry) => this._parseJsonPointer(entry.dataPath).includes('[]')
        )) {
            return false;
        }
        return this.hasExternalizedLeaf(currentResource);
    }

    /**
     * A copy of `resource` with the pointer of every configured leaf taken out. The original is
     * not changed.
     * @param {Object} resource
     * @returns {Object}
     */
    copyWithoutPointers (resource) {
        const copy = deepcopy(resource);
        for (const entry of this.resourcePaths[resource.resourceType] || []) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            this._processPathsSync(copy, dataSegments, [], ({ parent }) => {
                if (parent && parent[blobMetaLeaf]) {
                    this._clearField(parent, blobMetaLeaf);
                }
            });
        }
        return copy;
    }

    /**
     * Mutates `view` — a plain-object diff snapshot (e.g. a `.toJSON()` copy), NEVER
     * `currentResource` itself — deleting each configured leaf key wherever `currentResource` has
     * it externalized (`_blobMeta` present). Lets the generic diff run without ever seeing the leaf,
     * so it needs no help understanding hash/presence semantics. No-op for a leaf that's still
     * inline (never externalized) — the generic diff already handles that correctly with real
     * values, at zero download cost.
     * @param {Object} view - mutated in place.
     * @param {Object} currentResource
     * @param {Map<string, {storedToFinal: Array<number|null>}>|null} [arrayIdentities] - what
     *        `captureArrayIdentitiesAsync` returned, for a `view` that is the merged result. In an
     *        array in it a stored attachment sits where `storedToFinal` says, so the leaf is taken
     *        out there; the position it had may now hold another attachment, whose data stays.
     * @returns {void}
     */
    excludeExternalizedLeaves (view, currentResource, arrayIdentities = null) {
        if (!view || !this.enableBase64FieldCloudStorage) {
            return;
        }
        const entries = this.resourcePaths[currentResource.resourceType];
        if (!entries) {
            return;
        }
        for (const [entryIndex, entry] of entries.entries()) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const leafKey = dataSegments[dataSegments.length - 1];
            const identity = arrayIdentities &&
                arrayIdentities.get(this._mergedLeafKey(entryIndex, []));
            this._processPathsSync(currentResource, dataSegments, [], ({ parent, indices }) => {
                const blobMeta = parent ? parent[blobMetaLeaf] : undefined;
                if (!blobMeta || !blobMeta.hash) {
                    return;
                }
                let viewIndices = indices;
                if (identity) {
                    const found = identity.storedToFinal[indices[0]];
                    if (found === null || found === undefined) {
                        return; // the stored attachment is not in the result
                    }
                    viewIndices = [found];
                }
                const viewParent = this._parentAt(view, dataSegments, viewIndices);
                if (viewParent) {
                    this._clearField(viewParent, leafKey);
                }
            });
        }
    }

    /**
     * Virtually hydrates `view` (a copy of the stored resource) for the array merge: for each
     * configured leaf inside an array that is externalized on `currentResource`, finds an element
     * of the same incoming array whose `data` hashes to the stored `_blobMeta.hash`, copies that
     * incoming `data` into the copy and drops the copy's `_blobMeta`. Nothing is downloaded. The
     * array merge then sees the stored element and the resent one as equal (as it does for an
     * inline or GridFS attachment) instead of appending a duplicate.
     *
     * Matching is by hash, not by position, and one incoming element can match several stored
     * ones. A stored leaf with no matching incoming element is left as it is. Scalar leaves (a
     * path with no "[]", e.g. `Binary.data`) are not touched.
     * @param {Object} view - a copy of `currentResource`; mutated in place.
     * @param {Object} currentResource - the stored resource; never mutated.
     * @param {Object} resourceToMerge - the incoming resource.
     * @returns {Promise<number>} how many stored leaves were hydrated.
     */
    async hydrateExternalizedLeavesFromIncomingAsync (view, currentResource, resourceToMerge) {
        if (!view || !currentResource || !resourceToMerge || !this.enableBase64FieldCloudStorage) {
            return 0;
        }
        const entries = this.resourcePaths[currentResource.resourceType];
        if (!entries) {
            return 0;
        }
        // hash of each incoming leaf, computed once however many stored leaves look at it
        const incomingHashes = new Map();
        // incoming elements already taken as the same element as a stored one (one for one)
        const usedElements = new Set();
        let hydrated = 0;
        for (const [entryIndex, entry] of entries.entries()) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const lastArraySegment = dataSegments.lastIndexOf('[]');
            if (lastArraySegment === -1) {
                continue;
            }
            const arraySegments = dataSegments.slice(0, lastArraySegment);
            const arrayDepth = arraySegments.filter((segment) => segment === '[]').length;
            const leafSegments = dataSegments.slice(lastArraySegment + 1);
            if (leafSegments.includes('[]')) {
                continue;
            }
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const leafKey = dataSegments[dataSegments.length - 1];
            const storedLeaves = [];
            this._processPathsSync(currentResource, dataSegments, [], ({ parent, indices }) => {
                const blobMeta = parent ? parent[blobMetaLeaf] : undefined;
                if (blobMeta && blobMeta.hash) {
                    storedLeaves.push({ hash: blobMeta.hash, indices });
                }
            });
            for (const { hash, indices } of storedLeaves) {
                const arrayIndices = indices.slice(0, arrayDepth);
                const incomingArray = this._parentAt(
                    resourceToMerge, [...arraySegments, '[]'], arrayIndices
                );
                if (!Array.isArray(incomingArray)) {
                    continue;
                }
                const incomingValue = await this._findIncomingValueByHashAsync({
                    incomingArray,
                    leafSegments,
                    hash,
                    hashCacheKey: `${entryIndex}|${arrayIndices.join(',')}`,
                    incomingHashes
                });
                if (incomingValue === undefined) {
                    // No element of the same hash. An incoming element without data, equal to
                    // this stored one apart from its pointer, is this element: leaving out a
                    // value keeps the previous one.
                    const sameElementIndex = this._findSameElementWithoutLeaf({
                        currentResource, arraySegments, arrayIndices,
                        elementIndex: indices[arrayDepth], incomingArray, leafSegments,
                        blobMetaLeaf, usedElements, entryIndex
                    });
                    const sameParent = sameElementIndex === -1
                        ? null
                        : this._parentAt(view, dataSegments, indices);
                    if (sameParent && sameParent[blobMetaLeaf]) {
                        this._clearField(sameParent, blobMetaLeaf);
                        hydrated += 1;
                    }
                    continue;
                }
                const viewParent = this._parentAt(view, dataSegments, indices);
                if (viewParent && viewParent[blobMetaLeaf]) {
                    viewParent[leafKey] = incomingValue;
                    this._clearField(viewParent, blobMetaLeaf);
                    hydrated += 1;
                }
            }
        }
        return hydrated;
    }

    /**
     * Position in `incomingArray` of the first element, not taken yet, that has no value at the
     * leaf and equals the stored element apart from its pointer; -1 when there is none. The match
     * is recorded in `usedElements`, so one incoming element stands for one stored element only.
     * @private
     */
    _findSameElementWithoutLeaf (
        {
            currentResource, arraySegments, arrayIndices, elementIndex, incomingArray, leafSegments,
            blobMetaLeaf, usedElements, entryIndex
        }
    ) {
        const storedArray = this._parentAt(currentResource, [...arraySegments, '[]'], arrayIndices);
        const storedElement = Array.isArray(storedArray) ? storedArray[elementIndex] : undefined;
        for (let position = 0; position < incomingArray.length; position++) {
            const usedKey = `${entryIndex}|${arrayIndices.join(',')}|${position}`;
            if (
                !usedElements.has(usedKey) &&
                this._equalsApartFromLeaf(
                    storedElement, incomingArray[position], leafSegments, blobMetaLeaf
                )
            ) {
                usedElements.add(usedKey);
                return position;
            }
        }
        return -1;
    }

    /**
     * Whether the incoming body still holds, at the index of a stored externalized leaf, the same
     * element: one with no value at the leaf that equals the stored element apart from the leaf and
     * its pointer. A leaf that is not in an array has no other element to be taken for, so it is
     * the same.
     * @private
     */
    _holdsStoredElementAt (
        { currentResource, resourceToMerge, dataSegments, indices, blobMetaLeaf }
    ) {
        const lastArraySegment = dataSegments.lastIndexOf('[]');
        const leafSegments = dataSegments.slice(lastArraySegment + 1);
        if (lastArraySegment === -1 || leafSegments.includes('[]')) {
            return true;
        }
        const arrayPath = [...dataSegments.slice(0, lastArraySegment), '[]'];
        const arrayDepth = arrayPath.filter((segment) => segment === '[]').length;
        const arrayIndices = indices.slice(0, arrayDepth - 1);
        const elementIndex = indices[arrayDepth - 1];
        const storedArray = this._parentAt(currentResource, arrayPath, arrayIndices);
        const incomingArray = this._parentAt(resourceToMerge, arrayPath, arrayIndices);
        return Array.isArray(storedArray) && Array.isArray(incomingArray) &&
            this._equalsApartFromLeaf(
                storedArray[elementIndex], incomingArray[elementIndex], leafSegments, blobMetaLeaf
            );
    }

    /**
     * True if `incomingElement` has no value at the leaf and equals `storedElement` apart from the
     * leaf and its pointer, on both sides: a body built from the stored document carries the stored
     * pointer, a client body does not, and the pointer does not tell elements apart. The one rule
     * behind "the same element" for an externalized leaf.
     * @private
     */
    _equalsApartFromLeaf (storedElement, incomingElement, leafSegments, blobMetaLeaf) {
        const isObject = (element) => element !== null && typeof element === 'object';
        if (!isObject(storedElement) || !isObject(incomingElement)) {
            return false;
        }
        let value = incomingElement;
        for (const segment of leafSegments) {
            value = value === null || value === undefined ? undefined : value[segment];
        }
        if (value !== undefined && value !== null) {
            return false;
        }
        const leafKey = leafSegments[leafSegments.length - 1];
        const withoutLeaf = (element) => {
            const copy = deepcopy(element);
            let parent = copy;
            for (const segment of leafSegments.slice(0, -1)) {
                parent = parent ? parent[segment] : undefined;
            }
            if (parent) {
                this._clearField(parent, leafKey);
                this._clearField(parent, blobMetaLeaf);
            }
            return copy;
        };
        return deepEqual(withoutLeaf(incomingElement), withoutLeaf(storedElement));
    }

    /**
     * First element of `incomingArray` whose leaf string hashes to `hash`; returns that string, or
     * undefined. Each incoming leaf is hashed once and the hash kept in `incomingHashes`.
     * @private
     */
    async _findIncomingValueByHashAsync (
        { incomingArray, leafSegments, hash, hashCacheKey, incomingHashes }
    ) {
        for (let position = 0; position < incomingArray.length; position++) {
            let value = incomingArray[position];
            for (const segment of leafSegments) {
                value = value === null || value === undefined ? undefined : value[segment];
            }
            if (typeof value !== 'string') {
                continue;
            }
            const cacheKey = `${hashCacheKey}|${position}`;
            if (!incomingHashes.has(cacheKey)) {
                incomingHashes.set(cacheKey, await computeContentHashAsync(value));
            }
            if (incomingHashes.get(cacheKey) === hash) {
                return value;
            }
        }
        return undefined;
    }

    /**
     * Explicitly clears one configured leaf's sidecar on `finalResource` — the same stash-and-clear
     * `_processEntry`'s "below threshold, clear the stale sidecar" branch already performs, invoked
     * directly for a write that's known for certain to remove this leaf (never inferred from mere
     * absence). Stashes `previousLastUpdated` so the live object gets cleaned up post-commit, same
     * as today.
     * @param {Object} finalResource - mutated in place.
     * @param {{dataPath: string, blobMetaPath: string}} entry
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {number[]} [leafIndices] - the array indices of the one leaf to clear (none for a
     *        leaf that is not in an array); every other leaf of the entry is left as it is
     * @returns {void}
     */
    clearExternalizedLeaf (finalResource, entry, requestInfo, leafIndices = []) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
        this._processPathsSync(finalResource, dataSegments, [], ({ parent, indices }) => {
            const blobMeta = parent ? parent[blobMetaLeaf] : undefined;
            if (!blobMeta || !this._sameIndices(indices, leafIndices)) {
                return;
            }
            if (blobMeta.lastUpdated) {
                this._stashOriginalData(requestInfo, finalResource._uuid, dataSegments, indices, {
                    changed: false, previousLastUpdated: blobMeta.lastUpdated,
                    previousPath: blobMeta.path
                });
            }
            this._clearField(parent, blobMetaLeaf);
        });
    }

    /**
     * Decides and directly performs whatever this write does to each configured leaf, entirely
     * outside the generic diff — hash-comparing the incoming value (if any) against the committed
     * `_blobMeta.hash`. Mutates `finalResource` directly for a changed or removed leaf; touches
     * nothing for an leaf that's unchanged or (`smartMerge: true`) omitted. Returns a plain
     * `{op, path, value?}` entry per leaf that actually changed or was removed, for the caller to
     * append to its returned `patches` (history diagnostics) — empty when nothing did.
     * @param {Object} finalResource - mutated in place.
     * @param {Object} currentResource
     * @param {Object} resourceToMerge
     * @param {boolean} smartMerge - true: deepmerge semantics (omission keeps the old value); false:
     *        literal-replace semantics (omission means removal).
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {Map<string, string|undefined>|null} [mergedLeafValues] - what
     *        `captureMergedLeafValues` returned. A leaf with an entry here takes its value from
     *        the merged result, not from `resourceToMerge` at the same index; a leaf with none (a
     *        scalar leaf, or an array the merge did not keep in place) takes it from
     *        `resourceToMerge`, as it always has.
     * @param {Map<string, {storedToFinal: Array<number|null>,
     *        finalValues: Array<string|undefined>}>|null} [arrayIdentities]
     *        - what `captureArrayIdentitiesAsync` returned. For an array in it,
     *        a stored attachment is the one at the position `storedToFinal` gives in the
     *        result (none: it is gone), takes its data from `finalValues`, and the pointers of
     *        that array in `finalResource` are put on the attachments they belong to. Any other
     *        array is read by position, as it always was.
     * @returns {Promise<Array<{op: string, path: string, value?: *}>>}
     */
    async reconcileLeavesAsync (
        finalResource, currentResource, resourceToMerge, smartMerge, requestInfo,
        mergedLeafValues = null, arrayIdentities = null
    ) {
        if (!finalResource || !this.enableBase64FieldCloudStorage) {
            return [];
        }
        const entries = this.resourcePaths[currentResource.resourceType];
        if (!entries) {
            return [];
        }
        // With the type not externalized (DocumentReference, flag off) nothing below uploads or
        // clears an object, so a pointer is only ever kept: an omitted value never removes it, and
        // data of the stored hash is no change and is not stored a second time.
        const externalizes = !!this.externalizationPaths[currentResource.resourceType];
        const patches = [];
        for (const [entryIndex, entry] of entries.entries()) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const leafKey = dataSegments[dataSegments.length - 1];
            const identity = arrayIdentities &&
                arrayIdentities.get(this._mergedLeafKey(entryIndex, []));
            if (identity) {
                this._placePointersByIdentity({
                    finalResource, currentResource, dataSegments, blobMetaLeaf, identity
                });
            }
            await this._processPaths(currentResource, dataSegments, [], async ({
                parent, indices: storedIndices
            }) => {
                const blobMeta = parent ? parent[blobMetaLeaf] : undefined;
                if (!blobMeta || !blobMeta.hash) {
                    return; // not externalized — nothing to reconcile
                }
                // where this attachment is in the result: at its own position, or (for an array
                // with an identity) where it was found; gone from the result when nowhere
                let indices = storedIndices;
                if (identity) {
                    const found = identity.storedToFinal[storedIndices[0]];
                    if (found === null || found === undefined) {
                        return;
                    }
                    indices = [found];
                }
                const mergedKey = this._mergedLeafKey(entryIndex, indices);
                let incomingValue;
                if (identity) {
                    incomingValue = identity.finalValues[indices[0]];
                } else if (mergedLeafValues && mergedLeafValues.has(mergedKey)) {
                    incomingValue = mergedLeafValues.get(mergedKey);
                } else {
                    const incomingParent = this._parentAt(resourceToMerge, dataSegments, indices);
                    incomingValue = incomingParent ? incomingParent[leafKey] : undefined;
                }
                const resolvedPath = `/${this._substituteIndices(dataSegments, indices)}`;
                if (typeof incomingValue === 'string') {
                    const hash = await computeContentHashAsync(incomingValue);
                    if (!externalizes && hash === blobMeta.hash) {
                        // same stash as the omitted-data branch: refreshes the history object
                        const uuid = finalResource._uuid;
                        this._stashUnchangedLeaf(requestInfo, uuid, dataSegments, indices);
                        this._stashOriginalData(requestInfo, uuid, dataSegments, indices, {
                            hash: blobMeta.hash, changed: false, omitted: true
                        });
                        return;
                    }
                    const finalParent = this._parentAt(finalResource, dataSegments, indices);
                    if (finalParent) {
                        finalParent[leafKey] = incomingValue;
                    }
                    if (hash !== blobMeta.hash) {
                        patches.push({ op: 'replace', path: resolvedPath, value: incomingValue });
                    }
                    return;
                }
                // Omitted: no literal value anywhere to hand _processEntry.
                if (!smartMerge && externalizes) {
                    this.clearExternalizedLeaf(finalResource, entry, requestInfo, indices);
                    patches.push({ op: 'remove', path: resolvedPath });
                    return;
                }
                // Flag off, PUT: the pointer stays only on the element the body still holds, equal
                // to the stored one apart from data and pointer. Another element must not inherit
                // it. The object is not recorded for cleanup and stays in storage.
                if (!smartMerge && !identity && !this._holdsStoredElementAt({
                    currentResource, resourceToMerge, dataSegments, indices, blobMetaLeaf
                })) {
                    const finalParent = this._parentAt(finalResource, dataSegments, indices);
                    if (finalParent) {
                        this._clearField(finalParent, blobMetaLeaf);
                    }
                    return;
                }
                // smartMerge: true — deepmerge keeps the old value. Leave the leaf untouched, but
                // keep the history-object TTL refresh alive without downloading anything: mark it
                // so _processEntry skips it, and stash the same {hash, changed:false} entry
                // _processEntry's own unchanged branch would have written.
                this._stashUnchangedLeaf(requestInfo, finalResource._uuid, dataSegments, indices);
                this._stashOriginalData(requestInfo, finalResource._uuid, dataSegments, indices, {
                    hash: blobMeta.hash, changed: false, omitted: true
                });
            });
        }
        return patches;
    }

    /**
     * @param {number[]} left
     * @param {number[]} right
     * @returns {boolean} true if both hold the same indices in the same order
     * @private
     */
    _sameIndices (left, right) {
        return left.length === right.length && left.every((index, at) => index === right[at]);
    }

    /**
     * For an array where a stored attachment can no longer be found at its own position, finds
     * each stored attachment in the merged array: first by the `id` of its element, else by the
     * fingerprint of its body (see `_fingerprintLeafElementAsync`), pairing alike bodies in their
     * order. Covered are an array that is not merged in place (a merge that takes an element out
     * by an id ending in -delete) and, with the DocumentReference flag off, the array of a PUT
     * (which keeps the pointers of attachments whose data it leaves out). With the flag on a PUT
     * carries the data of every attachment and is read by position. In a merge, alike bodies
     * whose stored bytes differ cannot be told apart: Base64LeafConflict.
     * @param {Object} mergedObject - the merged result, with the data of its elements
     * @param {Object} currentResource - the stored resource
     * @param {Object} resourceToMerge - the incoming resource
     * @param {boolean} smartMerge
     * @returns {Promise<Map<string, {storedToFinal: Array<number|null>,
     *          finalValues: Array<string|undefined>}>>} per array, keyed as `_mergedLeafKey` does
     */
    async captureArrayIdentitiesAsync ({
        mergedObject, currentResource, resourceToMerge, smartMerge
    }) {
        const identities = new Map();
        if (
            !mergedObject || !currentResource || !this.enableBase64FieldCloudStorage ||
            !this.resourcePaths[currentResource.resourceType]
        ) {
            return identities;
        }
        const externalizes = !!this.externalizationPaths[currentResource.resourceType];
        const isElement = (element) => element !== null && typeof element === 'object';
        for (const [entryIndex, entry] of
            this.resourcePaths[currentResource.resourceType].entries()) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const lastArraySegment = dataSegments.lastIndexOf('[]');
            const arraySegments = dataSegments.slice(0, lastArraySegment);
            if (lastArraySegment === -1 || arraySegments.includes('[]')) {
                continue; // not in an array, or in one inside another
            }
            const storedArray = this._parentAt(currentResource, [...arraySegments, 'array'], []);
            const mergedArray = this._parentAt(mergedObject, [...arraySegments, 'array'], []);
            if (!Array.isArray(storedArray) || !Array.isArray(mergedArray)) {
                continue;
            }
            const covered = smartMerge
                ? !this._isArrayMergedInPlace({
                    arraySegments, arrayIndices: [], mergedObject, currentResource, resourceToMerge
                })
                : !externalizes;
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const leafSegments = dataSegments.slice(lastArraySegment + 1);
            const pointerOf = (element) => {
                const holder = leafSegments.slice(0, -1).reduce(
                    (node, segment) => (node ? node[segment] : undefined), element
                );
                return holder ? holder[blobMetaLeaf] : undefined;
            };
            if (
                !covered ||
                !storedArray.some((element) => isElement(element) && pointerOf(element))
            ) {
                continue;
            }
            const fingerprints = async (resource, array) => {
                const found = [];
                for (let index = 0; index < array.length; index++) {
                    found.push(isElement(array[index])
                        ? await this._fingerprintLeafElementAsync(
                            resource, dataSegments, [index], blobMetaLeaf
                        )
                        : null);
                }
                return found;
            };
            const storedPrints = await fingerprints(currentResource, storedArray);
            const mergedPrints = await fingerprints(mergedObject, mergedArray);
            const storedToFinal = storedArray.map(() => null);
            const taken = new Set();
            const hasId = (element) => isElement(element) && typeof element.id === 'string';
            mergedArray.forEach((element, finalIndex) => {
                if (!hasId(element)) {
                    return;
                }
                const storedIndex = storedArray.findIndex((stored, index) =>
                    !taken.has(index) && hasId(stored) && stored.id === element.id);
                if (storedIndex !== -1) {
                    taken.add(storedIndex);
                    storedToFinal[storedIndex] = finalIndex;
                }
            });
            const waiting = new Map();
            mergedArray.forEach((element, finalIndex) => {
                if (isElement(element) && !hasId(element) && !storedToFinal.includes(finalIndex)) {
                    waiting.set(mergedPrints[finalIndex], [
                        ...(waiting.get(mergedPrints[finalIndex]) || []), finalIndex
                    ]);
                }
            });
            for (const [fingerprint, finalIndexes] of waiting) {
                const storedIndexes = storedArray.map((_, index) => index).filter((index) =>
                    !taken.has(index) && storedPrints[index] === fingerprint);
                const pointers = storedIndexes.map((index) => pointerOf(storedArray[index]));
                if (smartMerge && storedIndexes.length > 1 &&
                    !pointers.every((pointer) => pointer && pointer.hash === pointers[0].hash)) {
                    throw new Base64LeafConflict(
                        'Attachments of the stored version with the same body cannot be told apart',
                        { resourceType: currentResource.resourceType, reason: 'AlikeBodies' }
                    );
                }
                finalIndexes.slice(0, storedIndexes.length).forEach((finalIndex, at) => {
                    storedToFinal[storedIndexes[at]] = finalIndex;
                });
            }
            const leafOf = (element) => {
                const value = leafSegments.reduce(
                    (node, segment) => (node ? node[segment] : undefined), element
                );
                return typeof value === 'string' ? value : undefined;
            };
            identities.set(this._mergedLeafKey(entryIndex, []), {
                storedToFinal, finalValues: mergedArray.map(leafOf)
            });
        }
        return identities;
    }

    /**
     * Puts the pointers of an array of `finalResource` on the attachments they belong to: every
     * pointer of the array is taken off, then each stored pointer is put on the element the
     * identity gives for it. A new element and an element whose stored attachment is gone have
     * none.
     * @private
     */
    _placePointersByIdentity ({
        finalResource, currentResource, dataSegments, blobMetaLeaf, identity
    }) {
        for (let finalIndex = 0; finalIndex < identity.finalValues.length; finalIndex++) {
            const parent = this._parentAt(finalResource, dataSegments, [finalIndex]);
            if (parent) {
                this._clearField(parent, blobMetaLeaf);
            }
        }
        identity.storedToFinal.forEach((finalIndex, storedIndex) => {
            const stored = this._parentAt(currentResource, dataSegments, [storedIndex]);
            const target = finalIndex === null
                ? null
                : this._parentAt(finalResource, dataSegments, [finalIndex]);
            if (stored && stored[blobMetaLeaf] && target) {
                target[blobMetaLeaf] = deepcopy(stored[blobMetaLeaf]);
            }
        });
    }

    /**
     * Captures, for each externalized leaf that sits in an array of `currentResource`, the value
     * the merged result holds at the same position, before `excludeExternalizedLeaves` removes it
     * from the merged result. The values are the strings themselves, nothing is copied. A stored
     * element the merge kept in place and did not hydrate has no `data` there, so its value is
     * `undefined` (omitted: keep it); one that was hydrated, or merged by id, holds the incoming
     * `data`.
     *
     * `smartMerge` keeps the stored elements of an array in place and appends the new ones, so a
     * position in the merged result is the same element as in `currentResource`. That does not
     * hold when the incoming array has an element with a `sequence` (it is inserted among the
     * stored ones) or an `id` that ends with `-delete` (it removes a stored one), or when the
     * merged array is shorter than the stored one. For such an array no entry is captured, so
     * `reconcileLeavesAsync` reads `resourceToMerge` by index, as it did before. Scalar leaves (a
     * path with no "[]") are not captured either.
     * @param {Object} mergedObject - the merged result; only read.
     * @param {Object} currentResource - the stored resource.
     * @param {Object} resourceToMerge - the incoming resource.
     * @returns {Map<string, string|undefined>} the value per leaf, keyed as `_mergedLeafKey` does.
     */
    captureMergedLeafValues (mergedObject, currentResource, resourceToMerge) {
        const values = new Map();
        if (
            !mergedObject || !currentResource || !resourceToMerge ||
            !this.enableBase64FieldCloudStorage
        ) {
            return values;
        }
        const entries = this.resourcePaths[currentResource.resourceType];
        if (!entries) {
            return values;
        }
        for (const [entryIndex, entry] of entries.entries()) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const lastArraySegment = dataSegments.lastIndexOf('[]');
            if (lastArraySegment === -1) {
                continue;
            }
            const arraySegments = dataSegments.slice(0, lastArraySegment);
            const arrayDepth = arraySegments.filter((segment) => segment === '[]').length;
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const leafKey = dataSegments[dataSegments.length - 1];
            const keptInPlace = new Map();
            this._processPathsSync(currentResource, dataSegments, [], ({ parent, indices }) => {
                const blobMeta = parent ? parent[blobMetaLeaf] : undefined;
                if (!blobMeta || !blobMeta.hash) {
                    return;
                }
                const arrayIndices = indices.slice(0, arrayDepth);
                const arrayId = arrayIndices.join(',');
                if (!keptInPlace.has(arrayId)) {
                    keptInPlace.set(arrayId, this._isArrayMergedInPlace({
                        arraySegments, arrayIndices, mergedObject, currentResource, resourceToMerge
                    }));
                }
                if (!keptInPlace.get(arrayId)) {
                    return;
                }
                const mergedParent = this._parentAt(mergedObject, dataSegments, indices);
                values.set(
                    this._mergedLeafKey(entryIndex, indices),
                    mergedParent ? mergedParent[leafKey] : undefined
                );
            });
        }
        return values;
    }

    /**
     * Whether the array at `arraySegments` (with `arrayIndices` for any outer "[]") was merged so
     * that each stored element is still at its own index: the merged array is not shorter than the
     * stored one, and the incoming array has no element that is inserted by `sequence` or that
     * removes a stored one with an `id` ending in `-delete`.
     * @private
     */
    _isArrayMergedInPlace (
        { arraySegments, arrayIndices, mergedObject, currentResource, resourceToMerge }
    ) {
        const arrayPath = [...arraySegments, '[]'];
        const storedArray = this._parentAt(currentResource, arrayPath, arrayIndices);
        const mergedArray = this._parentAt(mergedObject, arrayPath, arrayIndices);
        if (
            !Array.isArray(storedArray) || !Array.isArray(mergedArray) ||
            mergedArray.length < storedArray.length
        ) {
            return false;
        }
        const incomingArray = this._parentAt(resourceToMerge, arrayPath, arrayIndices);
        if (!Array.isArray(incomingArray)) {
            return true;
        }
        return !incomingArray.some((element) => element !== null && typeof element === 'object' &&
            ('sequence' in element ||
                (typeof element.id === 'string' && element.id.endsWith('-delete'))));
    }

    /**
     * Key of one leaf in the map `captureMergedLeafValues` returns: the configured path (by its
     * position in the resource type's entries) and the array indices.
     * @private
     */
    _mergedLeafKey (entryIndex, indices) {
        return `${entryIndex}|${indices.join(',')}`;
    }

    /**
     * Synchronous variant of `_processPaths`: descend `pathSegments` from `currentNode`, iterating
     * arrays at each "[]" segment, and call `visitLeaf` once per matched leaf.
     * @param {Object|Array|*} currentNode - node reached so far (resource root on the first call).
     * @param {string[]} pathSegments - remaining segments; "[]" means "iterate this array".
     * @param {number[]} indices - array indices resolved so far, so the visitor can rebuild the path.
     * @param {(ctx: {parent: Object, key: string, value: *, indices: number[]}) => void} visitLeaf
     * @returns {void}
     * @private
     */
    _processPathsSync (currentNode, pathSegments, indices, visitLeaf) {
        if (currentNode === null || currentNode === undefined || pathSegments.length === 0) {
            return;
        }
        const [head, ...rest] = pathSegments;
        if (head === '[]') {
            if (!Array.isArray(currentNode)) {
                return;
            }
            for (let i = 0; i < currentNode.length; i++) {
                this._processPathsSync(currentNode[i], rest, indices.concat(i), visitLeaf);
            }
            return;
        }
        if (rest.length === 0) {
            visitLeaf({ parent: currentNode, key: head, value: currentNode[head], indices });
            return;
        }
        this._processPathsSync(currentNode[head], rest, indices, visitLeaf);
    }

    /**
     * Best-effort delete of every live-bucket object for `{resourceType, uuid}` at or before
     * `lastUpdated`'s timestamp: lists everything under the uuid's live-folder prefix and deletes
     * each key whose parsed timestamp is <= the target ms. Once nothing remains under the prefix,
     * the folder (a virtual grouping of keys — S3 has no real folder object) stops appearing in any
     * listing.
     *
     * Used only by `removeHelper.js` (full resource DELETE), where sweeping the whole prefix is
     * unconditionally correct — the resource is gone, so no key under it is ever "still committed".
     * Do NOT call this for a supersede/rollback cleanup on a resource that still exists: supersede
     * cleanup goes through `_sweepSupersededLiveObjectsAsync` and rollback through
     * `_deleteExactLiveObjectAsync`. No-op on falsy `lastUpdated`; never throws.
     * @param {string} resourceType
     * @param {string} uuid
     * @param {Date|string|number|null|undefined} lastUpdated
     * @returns {Promise<void>}
     */
    async deleteLiveObjectAsync (resourceType, uuid, lastUpdated) {
        if (!this.enableBase64FieldCloudStorage || !lastUpdated) { return; }
        const ms = this._toEpochMs(lastUpdated);
        if (!ms) { return; }
        await this._deleteLiveKeysAsync(
            resourceType, uuid, (keyMs) => keyMs <= ms, WHOLE_RESOURCE
        );
    }

    /**
     * @param {string} resourceType
     * @param {string} uuid
     * @param {Date|string|number} initialLastUpdated - the replaced object's timestamp
     * @param {Date|string|number|undefined} committedLastUpdated - the object now committed
     * @param {string|null|undefined} path - the attachment the replaced object belonged to; null
     *        (or none) for the earlier key form (`{uuid}/{ms}`). Keys of any other attachment are
     *        never swept.
     * @param {Set<string>} [referencedKeys] - keys the written document points to; never swept
     * @returns {Promise<void>}
     * @private
     */
    async _sweepSupersededLiveObjectsAsync (
        resourceType, uuid, initialLastUpdated, committedLastUpdated, path, referencedKeys
    ) {
        if (!this.enableBase64FieldCloudStorage || !initialLastUpdated) { return; }
        const initialMs = this._toEpochMs(initialLastUpdated);
        if (!initialMs) { return; }
        const committedMs = committedLastUpdated ? this._toEpochMs(committedLastUpdated) : null;
        await this._deleteLiveKeysAsync(
            resourceType, uuid, (keyMs) => keyMs < initialMs && keyMs !== committedMs,
            { path: path === undefined ? null : path }, referencedKeys
        );
    }

    /**
     * Lists the live keys of a resource and deletes those `isDeletable` accepts, by timestamp.
     * @param {string} resourceType
     * @param {string} uuid
     * @param {(ms: number) => boolean} isDeletable
     * @param {{wholeResource: true}|{path: string|null}} scope - `WHOLE_RESOURCE`: every key of
     *        the resource (it is being deleted); `{ path: null }`: only keys of the earlier form
     *        `{uuid}/{ms}`; `{ path }`: only the keys of that attachment. Anything else deletes
     *        nothing.
     * @param {Set<string>} [protectedKeys] - keys that are never deleted
     * @returns {Promise<void>}
     * @private
     */
    async _deleteLiveKeysAsync (resourceType, uuid, isDeletable, scope, protectedKeys) {
        const wholeResource = scope === WHOLE_RESOURCE;
        const path = wholeResource || !scope ? undefined : scope.path;
        if (!wholeResource && path !== null && typeof path !== 'string') {
            logWarn('A live object listing has no scope; nothing is deleted', {
                resourceType, uuid, reason: 'NoScope'
            });
            return;
        }
        let prefix;
        try {
            prefix = typeof path === 'string'
                ? this.liveObjectKeys.buildAttachmentFolderKey({ resourceType, uuid, path })
                : this._buildLiveFolderKey(resourceType, uuid);
        } catch (err) {
            if (!(err instanceof InvalidLiveObjectPathError)) {
                throw err;
            }
            logWarn('No live object folder can be built; nothing is deleted', {
                resourceType, uuid, reason: err.message,
                path: typeof path === 'string' ? path.slice(0, 100) : undefined
            });
            return;
        }
        let keys;
        logInfo('S3 listObjects', { source: 'Base64DataManager', resourceType, uuid, prefix });
        try {
            keys = await this.base64FieldCloudStorageClient.listObjectsAsync({ prefix });
        } catch (err) {
            logError(`Failed to list base64 live objects for ${resourceType}/${uuid}`, {
                err, source: 'Base64DataManager', prefix
            });
            return;
        }
        const keysToDelete = keys.filter((key) => {
            const parsed = this._parseLiveKey(key, resourceType, uuid);
            return parsed !== null && (wholeResource || parsed.path === path) &&
                !(protectedKeys && protectedKeys.has(key)) && isDeletable(parsed.ms);
        });
        if (keysToDelete.length === 0) {
            return;
        }
        logInfo('S3 deleteObjects', { source: 'Base64DataManager', resourceType, uuid, keys: keysToDelete });
        try {
            const { errors } = await this.base64FieldCloudStorageClient.deleteObjectsAsync({
                filePaths: keysToDelete
            });
            for (const error of errors) {
                logError(`Failed to delete base64 live object for ${resourceType}/${uuid}`, {
                    err: error, source: 'Base64DataManager', key: error.Key
                });
            }
        } catch (err) {
            logError(`Failed to delete base64 live objects for ${resourceType}/${uuid}`, {
                err, source: 'Base64DataManager', keys: keysToDelete
            });
        }
    }

    /**
     * Process one config entry on a write: walk `dataPath`, upload each over-threshold leaf, and
     * replace it with a `_blobMeta` sidecar.
     * @param {Object} resource - mutated in place.
     * @param {{dataPath: string, blobMetaPath: string}} entry - JSON-Pointers to the base64 field and its sidecar.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} [requestInfo] - keys the per-request stashes.
     * @param {boolean} [alwaysCreateNew] - PUT/PATCH mode: skip the hash-unchanged/self-heal branch and
     *        always upload. (The upload branch records the superseded key for cleanup regardless.)
     * @returns {Promise<void>}
     * @private
     */
    async _processEntry (resource, entry, requestInfo, alwaysCreateNew = false) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
        const thresholdBytes = this.base64FieldDataThresholdKB * 1024;

        await this._processPaths(resource, dataSegments, [], async ({ parent, key, value, indices }) => {
            // where an object uploaded now is stored: the attachment, not a position that a later
            // write may move it from (null for a value that is not in an array)
            const leafPath = resolveLeafPath(dataSegments, indices);
            if (this._readUnchangedLeafMarker(requestInfo, resource._uuid, dataSegments, indices)) {
                return; // explicitly marked untouched this request — see reconcileLeavesAsync /
                         // prepareForPatchAsync. No value to act on, and none needed.
            }
            const byteLength = typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
            const exceedsThreshold = byteLength > thresholdBytes;
            if (!exceedsThreshold) {
                // Below threshold: keep inline, clear any stale sidecar. If a prior version was
                // externalized, its live object is now orphaned — stash the prior key for the
                // post-commit cleanup (deleting here would strand it if the Mongo write then failed).
                const priorBlobMeta = parent[blobMetaLeaf];
                if (priorBlobMeta !== undefined && priorBlobMeta !== null) {
                    if (priorBlobMeta.lastUpdated) {
                        this._stashOriginalData(requestInfo, resource._uuid, dataSegments, indices, {
                            changed: false, previousLastUpdated: priorBlobMeta.lastUpdated,
                            previousPath: priorBlobMeta.path
                        });
                    }
                    this._clearField(parent, blobMetaLeaf);
                }
                return;
            }
            const hash = await computeContentHashAsync(value);
            const priorBlobMeta = parent[blobMetaLeaf];
            // what the attachment is, apart from its bytes and its pointer: a retry over another
            // version finds it again by this, wherever it sits then
            const bodyFingerprint = await this._fingerprintLeafElementAsync(
                resource, dataSegments, indices, blobMetaLeaf
            );

            if (!alwaysCreateNew) {
                // $merge path: hash-skip unchanged content, self-healing a missing live object.
                // Compares directly against the committed sidecar's hash — the ground truth for
                // "what's currently committed" whether or not a download happened, since nothing else
                // touches _blobMeta between currentResource and this document.
                const unchanged = !!priorBlobMeta && priorBlobMeta.hash === hash;

                if (unchanged && priorBlobMeta && priorBlobMeta.lastUpdated) {
                    // Content unchanged, but confirm the live object our sidecar references still
                    // exists — a stale read can look "unchanged" after another writer superseded it.
                    const priorMs = this._toEpochMs(priorBlobMeta.lastUpdated);
                    // a stored path that is not one gives no key: the object is taken as gone
                    const priorKey = this._buildLiveKeyOrNull(
                        resource.resourceType, resource._uuid, priorMs, priorBlobMeta.path
                    );
                    if (priorKey !== null) {
                        logInfo('S3 exists', {
                            source: 'Base64DataManager', resourceType: resource.resourceType,
                            uuid: resource._uuid, key: priorKey
                        });
                    }
                    const stillExists = priorKey !== null &&
                        await this.base64FieldCloudStorageClient.existsAsync(priorKey);
                    if (stillExists) {
                        // True no-op: strip the inline `data` (Mongo keeps only the sidecar) and stash
                        // our key info so a later conflict reconciliation can reuse it.
                        this._stashOriginalData(requestInfo, resource._uuid, dataSegments, indices, {
                            hash, content: value, changed: false,
                            lastUpdated: priorBlobMeta.lastUpdated, rawSize: priorBlobMeta.rawSize,
                            path: priorBlobMeta.path, bodyFingerprint
                        });
                        this._clearField(parent, key);
                        return;
                    }
                    // else fall through to upload — self-heal under a fresh key.
                } else if (unchanged) {
                    // Unchanged with no sidecar to self-heal against — true no-op.
                    // with the bytes: a retry after a concurrent change re-asserts them
                    this._stashOriginalData(requestInfo, resource._uuid, dataSegments, indices, {
                        hash, content: value, changed: false, bodyFingerprint
                    });
                    return;
                }
            }
            // alwaysCreateNew (PUT/PATCH): update.js/patch.js only call when a real change is being
            // persisted, so upload unconditionally.

            const candidateMs = await this._uploadFreshLiveObjectAsync(
                resource, value, entry.dataPath, leafPath
            );
            const rawSize = Math.ceil(byteLength / 1024);

            // Stash our key info + bytes so conflict reconciliation can reuse or re-upload without
            // copying the whole incoming resource. `previousLastUpdated` records the superseded live
            // key so the post-commit cleanup deletes it
            this._stashOriginalData(requestInfo, resource._uuid, dataSegments, indices, {
                hash, content: value, changed: true, lastUpdated: new Date(candidateMs), rawSize,
                path: leafPath, bodyFingerprint,
                previousLastUpdated: priorBlobMeta ? priorBlobMeta.lastUpdated : undefined,
                previousPath: priorBlobMeta ? priorBlobMeta.path : undefined
            });
            // Plain sidecar object, never a `BlobMeta`: the $merge flow uses plain objects, and the
            // class flow's `_blobMeta` setter wraps this into a `BlobMeta` itself.
            parent[blobMetaLeaf] = this._buildBlobMeta({
                hash, rawSize, lastUpdated: new Date(candidateMs), path: leafPath
            });
            this._clearField(parent, key);
        });
    }

    /**
     * The sidecar of a leaf. `path` is where the object is stored (see `resolveLeafPath`) and is
     * left out for a value that is not in an array, so a Binary sidecar keeps its shape.
     * @param {{hash: string, rawSize: number, lastUpdated: Date, path: string|null|undefined}} meta
     * @returns {{hash: string, rawSize: number, lastUpdated: Date, path?: string}}
     * @private
     */
    _buildBlobMeta ({ hash, rawSize, lastUpdated, path }) {
        return path ? { hash, rawSize, lastUpdated, path } : { hash, rawSize, lastUpdated };
    }

    /**
     * Upload `value`'s bytes to a fresh live key derived from the version timestamp
     * (`meta.lastUpdated`, else now), bumping the candidate ms on each `If-None-Match` collision.
     * Returns the epoch-ms it was stored under (recorded in `_blobMeta.lastUpdated`). Throws on a
     * real upload error or if no unique key is minted within the retry budget.
     * @param {Object} resource
     * @param {string} value - the base64 payload bytes
     * @param {string} dataPath - JSON-Pointer of the leaf, for error diagnostics
     * @param {string|null} path - the attachment the object is stored for (null: not in an array).
     *        A collision is only with a key of the same path, so each attachment has its own
     *        retry budget.
     * @returns {Promise<number>} epoch-ms the object was stored under
     * @private
     */
    async _uploadFreshLiveObjectAsync (resource, value, dataPath, path) {
        const normalizedStamp = this._normalizeStamp(resource.meta && resource.meta.lastUpdated);
        let candidateMs = normalizedStamp ? normalizedStamp.getTime() : Date.now();
        let liveKey = this._buildLiveKey(resource.resourceType, resource._uuid, candidateMs, path);
        let uploadResponse;
        const MAX_ATTEMPTS = 5;
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            logInfo('S3 upload', {
                source: 'Base64DataManager', resourceType: resource.resourceType,
                uuid: resource._uuid, key: liveKey
            });
            try {
                uploadResponse = await this.base64FieldCloudStorageClient.uploadAsync({
                    filePath: liveKey, data: Buffer.from(value, 'utf8'), ifNoneMatch: true
                });
            } catch (err) {
                throw new RethrownError({
                    message: `Failed to upload base64 payload for ${resource.resourceType}/${resource.id} at ${dataPath}: ${err.message}`,
                    error: err, source: 'Base64DataManager',
                    args: { resourceType: resource.resourceType, resourceId: resource.id, dataPath, key: liveKey }
                });
            }
            if (uploadResponse !== null) {
                break; // created successfully — no collision.
            }
            // Collision: another writer claimed this exact millisecond for this uuid. Bump and retry.
            candidateMs += 1;
            liveKey = this._buildLiveKey(resource.resourceType, resource._uuid, candidateMs, path);
        }
        if (uploadResponse === null) {
            throw new RethrownError({
                message: `Exhausted retries creating a unique live-bucket key for ${resource.resourceType}/${resource.id} at ${dataPath}`,
                error: new Error('LiveKeyCollisionRetriesExhausted'), source: 'Base64DataManager',
                args: { resourceType: resource.resourceType, resourceId: resource.id, dataPath }
            });
        }
        return candidateMs;
    }

    /**
     * Sweep the live objects this write superseded: reads the `previousLastUpdated` stashed per leaf
     * (the `_blobMeta.lastUpdated` the resource had at this request's first read) and, if it differs
     * from the resource's post-write `_blobMeta`, deletes only keys strictly older than it — the
     * previous version and the new one are retained. Applies to any data change on an
     * already-externalized payload, including removal and the below-threshold transition. No-op when
     * nothing was stashed (unchanged data or a fresh create).
     * @param {Object} resource - the just-written
     *        doc, carrying this request's new `_blobMeta`.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo - keys the stash.
     * @returns {Promise<void>}
     */
    async cleanupPreviousLiveObjectAsync (resource, requestInfo) {
        if (!resource || !this.enableBase64FieldCloudStorage) {
            return;
        }
        const entries = this.resourcePaths[resource.resourceType];
        if (!entries) {
            return;
        }
        // An object an attachment of the written document points to is never swept, wherever the
        // attachment sits now: a pointer can follow an element to another position
        const referencedKeys = this._collectReferencedLiveKeys(resource);
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            await this._processPaths(resource, dataSegments, [], async ({ parent, indices }) => {
                const stashed = this._readStashedOriginalData(requestInfo, resource._uuid, dataSegments, indices);
                if (!stashed || !stashed.previousLastUpdated) {
                    return;
                }
                const currentBlobMeta = parent[blobMetaLeaf];
                const previousMs = this._toEpochMs(stashed.previousLastUpdated);
                const currentMs = currentBlobMeta ? this._toEpochMs(currentBlobMeta.lastUpdated) : null;
                if (previousMs !== currentMs) {
                    // Only the keys of the attachment the replaced object belonged to: those of
                    // another attachment are not superseded by this write. No path is the earlier
                    // key form.
                    await this._sweepSupersededLiveObjectsAsync(
                        resource.resourceType, resource._uuid, stashed.previousLastUpdated,
                        currentBlobMeta ? currentBlobMeta.lastUpdated : undefined,
                        stashed.previousPath === undefined ? null : stashed.previousPath,
                        referencedKeys
                    );
                }
            });
        }
    }

    /**
     * The live keys the pointers of `resource` lead to, every configured leaf.
     * @param {Object} resource
     * @returns {Set<string>}
     * @private
     */
    _collectReferencedLiveKeys (resource) {
        const referenced = new Set();
        for (const entry of this.resourcePaths[resource.resourceType] || []) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            this._processPathsSync(resource, dataSegments, [], ({ parent }) => {
                const blobMeta = parent ? parent[blobMetaLeaf] : undefined;
                if (blobMeta && blobMeta.lastUpdated) {
                    const key = this._buildLiveKeyOrNull(
                        resource.resourceType, resource._uuid, blobMeta.lastUpdated, blobMeta.path
                    );
                    if (key !== null) {
                        referenced.add(key);
                    }
                }
            });
        }
        return referenced;
    }

    getLiveObjectRefsOrResourceLastUpdated (resource) {
        const refs = new Map();
        if (!resource || !this.enableBase64FieldCloudStorage) {
            return refs;
        }
        const entries = this.resourcePaths[resource.resourceType];
        if (!entries) {
            return refs;
        }
        // A type that is not externalized has objects only where a pointer says so
        const fallback = this.externalizationPaths[resource.resourceType]
            ? this._normalizeStamp(resource.meta && resource.meta.lastUpdated)
            : null;
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            this._processPathsSync(resource, dataSegments, [], ({ parent, indices }) => {
                const blobMeta = parent[blobMetaLeaf];
                const lastUpdated = (blobMeta && blobMeta.lastUpdated) || fallback;
                if (lastUpdated) {
                    refs.set(this._substituteIndices(dataSegments, indices), lastUpdated);
                }
            });
        }
        return refs;
    }

    /**
     * Delete only the live objects THIS request uploaded for `resource` (per-leaf stash
     * `changed: true`), by the exact key in the stash. Used on write failure to reclaim
     * just-created orphans without touching a leaf whose unchanged sidecar still points at a
     * committed prior version. Never throws.
     * @param {Object} resource
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @returns {Promise<void>}
     */
    async deleteOwnUploadedLiveObjectsAsync (resource, requestInfo) {
        if (!resource || !this.enableBase64FieldCloudStorage) {
            return;
        }
        const entries = this.resourcePaths[resource.resourceType];
        if (!entries) {
            return;
        }
        // The key comes from the stash, not from the pointer at that position of `resource`: the
        // matching can move a stash to another position, where `resource` may hold the pointer of
        // an attachment sent unchanged, whose object is committed
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const stashedLeaves = this._stashedLeavesOf(requestInfo, resource._uuid, dataSegments);
            for (const { stashed } of stashedLeaves) {
                if (stashed.changed && stashed.lastUpdated) {
                    await this._deleteExactLiveObjectAsync(
                        resource.resourceType, resource._uuid, stashed.lastUpdated, stashed.path
                    );
                }
            }
        }
    }

    /**
     * Best-effort, unconditional delete of exactly the live object at `{uuid}/{epochMsOf(lastUpdated)}`
     * — no sweep of neighboring keys, no `listObjectsAsync` call. Used by
     * `deleteOwnUploadedLiveObjectsAsync` (write-failure rollback), which knows the one specific key
     * it uploaded and must never touch any other key under the same uuid prefix.
     * No-op on falsy `lastUpdated`; never throws.
     * @param {string} resourceType
     * @param {string} uuid
     * @param {Date|string|number|null|undefined} lastUpdated
     * @returns {Promise<void>}
     * @private
     */
    async _deleteExactLiveObjectAsync (resourceType, uuid, lastUpdated, path) {
        if (!this.enableBase64FieldCloudStorage || !lastUpdated) { return; }
        const ms = this._toEpochMs(lastUpdated);
        if (!ms) { return; }
        const key = this._buildLiveKeyOrNull(resourceType, uuid, ms, path);
        if (key === null) { return; }
        logInfo('S3 delete', { source: 'Base64DataManager', resourceType, uuid, key });
        try {
            await this.base64FieldCloudStorageClient.deleteAsync(key);
        } catch (err) {
            logError(`Failed to delete base64 live object for ${resourceType}/${uuid}`, {
                err, source: 'Base64DataManager', key
            });
        }
    }

    /**
     * Decide which resource a version-checked update should persist, reconciling THIS request's
     * externalized `data` against the version it is written on top of.
     *
     * The merge diff can't see a `data` change: `resourceMerger` diffs the public JSON view, which
     * excludes `_blobMeta` (and must — its patch output goes into history and the API response), so
     * it rebuilds its result from the current version's sidecar. This method reconciles by HASH
     * instead — per leaf, comparing this request's intended hash (from the INSERT stash) against
     * `currentResource`'s:
     *  - equal → data matches the current version; keep `mergeResult` as-is.
     *  - differ → this request's data must win: point the sidecar at a live object holding its bytes
     *    (reuse its own if it still exists, else re-upload from the stash) and record the superseded
     *    key for cleanup. This is what makes a `$merge` retry re-assert the caller's `data` over a
     *    concurrent writer even though the original upload was hash-skipped.
     *
     * Path-aware. Returns `mergeResult` (reconciled) when the diff saw a change; a version-bumped
     * copy via `forceWriteFactory` when the diff saw nothing but the data diverges; `null` when the
     * diff saw nothing and the data matches (true no-op).
     *
     * @param {Object|null} mergeResult - merge
     *        result; null means the diff saw no field change.
     * @param {Object} currentResource - the version
     *        being written over (re-read on a retry); its `_blobMeta.hash` is the comparison.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo - keys the per-leaf
     *        stash holding this request's intended hash, its own key stamp/size, and recoverable bytes.
     * @param {(currentResource: any) => any} forceWriteFactory - builds a version-bumped copy of
     *        `currentResource` for the null-diff case. Injected because the meta bump differs per
     *        manager (updateMeta vs fastUpdateMeta), keeping this class merger-agnostic.
     * @returns {Promise<Object|null>} the resource
     *        to persist, or null.
     */
    async resolveWriteForExternalizedDataChange (
        mergeResult, currentResource, requestInfo, forceWriteFactory, smartMerge = true
    ) {
        if (!this.enableBase64FieldCloudStorage) {
            return mergeResult;
        }
        const entries = this.resourcePaths[currentResource.resourceType];
        if (!entries) {
            return mergeResult;
        }
        if (!smartMerge) {
            await this._refuseMovedArrayLeavesAsync(entries, currentResource, requestInfo);
        }
        // Leaves where this request's data diverges (by hash) from the current version must win.
        // A leaf in an array is matched by what the attachment is, not by its position; it may
        // end in Base64LeafConflict, before anything is written.
        const matched = await this._matchRequestLeavesAsync(
            entries, mergeResult || currentResource, requestInfo
        );
        const diverged = [
            ...this._collectDivergedLeaves(entries, currentResource, requestInfo),
            ...matched.diverged
        ];

        if (!mergeResult) {
            if (diverged.length === 0) {
                // no field diff and data matches the current version → true no-op
                this._moveStashToMatches(requestInfo, matched.matches);
                return null;
            }
            mergeResult = forceWriteFactory(currentResource); // force this request's write through
        }
        // The bytes of every leaf are read before any leaf is re-stashed: a leaf is re-stashed at
        // its position in the document, which can be where the next leaf's bytes are stashed
        const leavesWithBytes = diverged.map((leaf) => ({
            ...leaf,
            bytes: this._readRequestContent(
                requestInfo, currentResource._uuid, leaf.dataSegments,
                leaf.stashIndices || leaf.indices
            )
        }));
        for (const leaf of leavesWithBytes) {
            await this._reconcileDivergedLeafAsync(mergeResult, leaf, requestInfo);
        }
        this._moveStashToMatches(requestInfo, matched.matches);
        return mergeResult;
    }

    /**
     * A PUT is merged by position, so the pointers of the version it meets stay where that version
     * has them. Where that version holds another attachment at the position of one this request
     * externalized (another writer moved, removed or replaced it), the write can not tell where
     * the attachment went: Base64LeafConflict, before anything is written. It is compared with
     * what the request read there (see rememberReadElementsAsync), not with what it sends: a
     * position the read version did not have can not have been moved.
     * @private
     */
    async _refuseMovedArrayLeavesAsync (entries, currentResource, requestInfo) {
        if (!requestInfo?.requestId) {
            return;
        }
        const read = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId, name: READ_ELEMENT_CACHE_NAME
        });
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const requestLeaves = this
                ._stashedLeavesOf(requestInfo, currentResource._uuid, dataSegments)
                .filter(({ stashed }) => stashed.hash && !stashed.omitted &&
                    stashed.bodyFingerprint);
            for (const { key, indices } of requestLeaves) {
                if (!read.has(key)) {
                    continue;
                }
                const found = await this._fingerprintLeafElementAsync(
                    currentResource, dataSegments, indices, blobMetaLeaf
                );
                if (found !== read.get(key)) {
                    throw new Base64LeafConflict(
                        'An attachment of this request is not where it was in the stored version',
                        { resourceType: currentResource.resourceType, reason: 'PositionChanged',
                            path: key.split('|')[1] }
                    );
                }
            }
        }
    }

    /**
     * Remember, for this request, the fingerprint of each array element of a configured path of
     * the version a PUT read, by position. No-op for a type that is not externalized
     * (DocumentReference, flag off) or without a requestId.
     * @param {Object} stored - the version the request read
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @returns {Promise<void>}
     */
    async rememberReadElementsAsync (stored, requestInfo) {
        const entries = this.externalizationPaths[stored.resourceType];
        if (!this.enableBase64FieldCloudStorage || !entries || !requestInfo?.requestId) {
            return;
        }
        const read = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId, name: READ_ELEMENT_CACHE_NAME
        });
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const lastArraySegment = dataSegments.lastIndexOf('[]');
            if (lastArraySegment === -1) {
                continue;
            }
            const positions = [];
            // each element of the last array, whatever it holds below it
            this._processPathsSync(
                stored, [...dataSegments.slice(0, lastArraySegment + 1), 'element'], [],
                ({ indices }) => positions.push(indices)
            );
            for (const indices of positions) {
                read.set(this._stashKey(stored._uuid, dataSegments, indices),
                    await this._fingerprintLeafElementAsync(
                        stored, dataSegments, indices, blobMetaLeaf
                    ));
            }
        }
    }

    /**
     * Per configured leaf, compare this request's intended hash (from the INSERT stash) against
     * `currentResource`'s. Returns the diverging leaves, each with resolved indices, this request's
     * own key stamp/size (for reuse), and the current sidecar (the superseded ref to clean up).
     * @returns {Array<{dataSegments, blobMetaLeaf, indices, incomingHash, incomingLastUpdated, incomingRawSize, previousBlobMeta}>}
     * @private
     */
    _collectDivergedLeaves (entries, currentResource, requestInfo) {
        const diverged = [];
        const uuid = currentResource._uuid;
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            this._processPathsSync(currentResource, dataSegments, [], ({ parent: currentParent, indices }) => {
                const stashed = this._readStashedOriginalData(requestInfo, uuid, dataSegments, indices);
                if (!stashed || !stashed.hash || stashed.omitted) {
                    // not externalized by this request, or kept without data of its own: there are
                    // no bytes to re-assert over what a concurrent writer put there
                    return;
                }
                if (stashed.bodyFingerprint && dataSegments.includes('[]')) {
                    return; // matched by what it is, see _matchRequestLeavesAsync
                }
                const currentBlobMeta = currentParent ? currentParent[blobMetaLeaf] : undefined;
                const currentHash = currentBlobMeta ? currentBlobMeta.hash : undefined;
                if (stashed.hash !== currentHash) {
                    diverged.push({
                        dataSegments, blobMetaLeaf, indices,
                        incomingHash: stashed.hash,
                        incomingLastUpdated: stashed.lastUpdated,
                        incomingPath: stashed.path,
                        incomingRawSize: stashed.rawSize,
                        previousBlobMeta: currentBlobMeta,
                        initialLastUpdated: stashed.previousLastUpdated ||
                            (stashed.changed ? undefined : stashed.lastUpdated),
                        initialPath: stashed.previousLastUpdated
                            ? stashed.previousPath
                            : (stashed.changed ? undefined : stashed.path)
                    });
                }
            });
        }
        return diverged;
    }

    /**
     * Point one diverged leaf at a live object holding THIS request's bytes: reuse its own live
     * object if it still exists, else re-upload the bytes from the stash. Sets the sidecar, strips
     * inline `data`, and re-stashes {bytes, key, superseded key} for the history write and cleanup.
     * @private
     */
    async _reconcileDivergedLeafAsync (docToWrite, leaf, requestInfo) {
        const {
            dataSegments, blobMetaLeaf, indices, incomingHash, incomingLastUpdated, incomingPath,
            incomingRawSize, previousBlobMeta, initialLastUpdated, initialPath, bodyFingerprint
        } = leaf;
        const targetParent = this._parentAt(docToWrite, dataSegments, indices);
        if (!targetParent) {
            return;
        }
        const previousLastUpdated = initialLastUpdated ||
            (previousBlobMeta ? previousBlobMeta.lastUpdated : undefined);
        // the path the superseded object sits under goes with its timestamp
        const previousPath = initialLastUpdated
            ? initialPath
            : (previousBlobMeta ? previousBlobMeta.path : undefined);
        // Bytes (for the re-upload and the history write) were read from the stash before any leaf
        // was re-stashed — originalData for a changed leaf, else the currentData captured at
        // RETRIEVE.
        const { bytes } = leaf;
        if (!bytes) {
            throw new RethrownError({
                message: `Cannot reconcile externalized data for ${docToWrite.resourceType}/${docToWrite.id}: bytes unavailable to re-upload`,
                error: new Error('MissingBase64Bytes'), source: 'Base64DataManager',
                args: { resourceType: docToWrite.resourceType, resourceId: docToWrite.id }
            });
        }

        // Reuse this request's own live object if it still exists; a hash-skip reused a prior
        // version's key that a concurrent supersede may have deleted.
        let lastUpdatedMs;
        let rawSize = incomingRawSize;
        // the object keeps the path it was stored under, wherever the leaf is now
        let storedPath = incomingPath;
        if (incomingLastUpdated) {
            const incomingMs = this._toEpochMs(incomingLastUpdated);
            const incomingKey = this._buildLiveKeyOrNull(
                docToWrite.resourceType, docToWrite._uuid, incomingMs, incomingPath
            );
            if (incomingKey !== null) {
                logInfo('S3 exists', {
                    source: 'Base64DataManager', resourceType: docToWrite.resourceType,
                    uuid: docToWrite._uuid, key: incomingKey
                });
            }
            if (incomingKey !== null &&
                await this.base64FieldCloudStorageClient.existsAsync(incomingKey)) {
                lastUpdatedMs = incomingMs;
            }
        }
        if (lastUpdatedMs === undefined) {
            storedPath = resolveLeafPath(dataSegments, indices);
            lastUpdatedMs = await this._uploadFreshLiveObjectAsync(
                docToWrite, bytes, this._substituteIndices(dataSegments, indices), storedPath
            );
            rawSize = Math.ceil(Buffer.byteLength(bytes, 'utf8') / 1024);
        }

        // Plain sidecar object (see `_processEntry`).
        targetParent[blobMetaLeaf] = this._buildBlobMeta({
            hash: incomingHash, rawSize, lastUpdated: new Date(lastUpdatedMs), path: storedPath
        });
        this._clearField(targetParent, dataSegments[dataSegments.length - 1]);
        // Re-stash: bytes for the history write, the new key, and the superseded key for cleanup.
        // The fingerprint goes with it: a write that meets yet another version matches this leaf
        // again by what the attachment is, not by its position
        this._stashOriginalData(requestInfo, docToWrite._uuid, dataSegments, indices, {
            hash: incomingHash, content: bytes, changed: true,
            lastUpdated: new Date(lastUpdatedMs), rawSize, path: storedPath,
            previousLastUpdated, previousPath,
            ...(bodyFingerprint ? { bodyFingerprint } : {})
        });
    }

    /**
     * What the attachment is, apart from its bytes and its pointer: the hash of the canonical JSON
     * of the array element that holds the leaf, without the leaf and its pointer. Two attachments
     * with the same fingerprint have the same metadata. Null for a leaf that is not in an array.
     * Done once per element, on the element itself (nothing is copied).
     * @param {Object} resource
     * @param {string[]} dataSegments - the parsed `dataPath`
     * @param {number[]} indices - the array indices of the leaf
     * @param {string} blobMetaLeaf - the key of the pointer next to the leaf
     * @returns {Promise<string|null>}
     * @private
     */
    async _fingerprintLeafElementAsync (resource, dataSegments, indices, blobMetaLeaf) {
        const lastArraySegment = dataSegments.lastIndexOf('[]');
        if (lastArraySegment === -1) {
            return null;
        }
        const element = this._parentAt(
            resource, [...dataSegments.slice(0, lastArraySegment + 1), 'element'], indices
        );
        if (element === null || element === undefined) {
            return null;
        }
        const leafSegments = dataSegments.slice(lastArraySegment + 1);
        const plain = typeof element.toJSON === 'function' ? element.toJSON() : element;
        return computeContentHashAsync(this._canonicalJson(
            plain, [], leafSegments.slice(0, -1).join('/'),
            [leafSegments[leafSegments.length - 1], blobMetaLeaf]
        ));
    }

    /**
     * JSON with the keys in order, a date as its ISO text, and `skipKeys` left out at the object
     * that is `skipAt` (a path below the element, '' for the element itself).
     * @private
     */
    _canonicalJson (node, path, skipAt, skipKeys) {
        if (node instanceof Date) {
            return JSON.stringify(node.toISOString());
        }
        if (node === null || typeof node !== 'object') {
            return JSON.stringify(node === undefined ? null : node);
        }
        if (Array.isArray(node)) {
            return `[${node
                .map((item) => this._canonicalJson(item, path, skipAt, skipKeys))
                .join(',')}]`;
        }
        const skipHere = path.join('/') === skipAt;
        const parts = [];
        for (const key of Object.keys(node).sort()) {
            if ((skipHere && skipKeys.includes(key)) || node[key] === undefined) {
                continue;
            }
            parts.push(`${JSON.stringify(key)}:${this._canonicalJson(
                node[key], [...path, key], skipAt, skipKeys
            )}`);
        }
        return `{${parts.join(',')}}`;
    }

    /**
     * What this request stashed for the leaves of one configured path: the stash is keyed by
     * `{uuid}|{path with the indices}`, so the indices come back out of the key.
     * @returns {Array<{key: string, indices: number[], stashed: Object}>}
     * @private
     */
    _stashedLeavesOf (requestInfo, uuid, dataSegments) {
        if (!requestInfo || !requestInfo.requestId) {
            return [];
        }
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: ORIGINAL_DATA_CACHE_NAME
        });
        const pattern = new RegExp(`^${dataSegments
            .map((segment) => (segment === '[]'
                ? '(\\d+)'
                : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
            .join('/')}$`);
        const prefix = `${uuid}|`;
        const found = [];
        const keys = this._stashIndexOf(requestInfo).get(uuid) || [];
        for (const key of keys) {
            const stashed = map.get(key);
            const match = stashed !== undefined ? pattern.exec(key.slice(prefix.length)) : null;
            if (match) {
                found.push({ key, indices: match.slice(1).map(Number), stashed });
            }
        }
        // by the indices as numbers, in document order (as text, 10 would come before 2)
        const byIndices = (left, right) => {
            for (let at = 0; at < Math.max(left.length, right.length); at++) {
                const difference = (left[at] ?? -1) - (right[at] ?? -1);
                if (difference !== 0) {
                    return difference;
                }
            }
            return 0;
        };
        return found.sort((left, right) => byIndices(left.indices, right.indices));
    }

    /**
     * @param {Object|undefined} pointer
     * @param {string|null|undefined} path
     * @param {Date|string|number|null|undefined} lastUpdated
     * @returns {boolean} true if `pointer` leads to the object stored under `path` at `lastUpdated`
     * @private
     */
    _pointsTo (pointer, path, lastUpdated) {
        const ms = this._toEpochMs(lastUpdated);
        return !!pointer && ms !== null && this._toEpochMs(pointer.lastUpdated) === ms &&
            (pointer.path || null) === (path || null);
    }

    /**
     * Matches each attachment this request wrote (in an array, with a fingerprint in the stash) to
     * an attachment of `docToWrite`, by these rules in this order:
     *  1. a pointer to the object of this request: it is ours, nothing to do;
     *  2. the pointer the request read, still on exactly one attachment: that one is edited;
     *  3. a copy of the attachment with no pointer and no data (the merge added what the request
     *     says): exactly one copy for each such attachment of the request gets the pointer, else
     *     Base64LeafConflict;
     *  4. by what the attachment is (fingerprint): none is a conflict; one other attachment with
     *     other bytes is written over when the request edits an attachment it had read, and is a
     *     conflict when the attachment of the request is new; several are no conflict only when
     *     all have the bytes of the request.
     * Throws Base64LeafConflict, before anything is written. Nothing is guessed.
     * @returns {Promise<{diverged: Object[], matches: Object[]}>} the leaves to put the bytes of
     *          the request on, and every match (to move what is stashed to the new position)
     * @private
     */
    async _matchRequestLeavesAsync (entries, docToWrite, requestInfo) {
        const diverged = [];
        const matches = [];
        const uuid = docToWrite._uuid;
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            if (!dataSegments.includes('[]')) {
                continue;
            }
            const requestLeaves = this._stashedLeavesOf(requestInfo, uuid, dataSegments).filter(
                ({ stashed }) => stashed.hash && !stashed.omitted && stashed.bodyFingerprint
            );
            if (requestLeaves.length === 0) {
                continue;
            }
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const leafKey = dataSegments[dataSegments.length - 1];
            const leaves = [];
            this._processPathsSync(docToWrite, dataSegments, [], ({ parent, indices }) => {
                const pointer = parent ? parent[blobMetaLeaf] : undefined;
                leaves.push({
                    indices, pointer: pointer && pointer.hash ? pointer : undefined,
                    hasData: !!parent && typeof parent[leafKey] === 'string' &&
                        parent[leafKey] !== ''
                });
            });
            for (const leaf of leaves) {
                leaf.fingerprint = await this._fingerprintLeafElementAsync(
                    docToWrite, dataSegments, leaf.indices, blobMetaLeaf
                );
            }
            const taken = new Set();
            const conflict = (reason, leaf) => new Base64LeafConflict(
                'An attachment of this request cannot be matched to one of the stored version',
                { resourceType: docToWrite.resourceType, reason, path: leaf.key.split('|')[1] }
            );
            const settle = (requestLeaf, target, act) => {
                const targetKey = target.indices.join();
                if (act && taken.has(targetKey)) {
                    throw conflict('TargetTaken', requestLeaf);
                }
                if (act) {
                    taken.add(targetKey);
                }
                matches.push({ dataSegments, requestLeaf, target, act });
                if (act) {
                    diverged.push({
                        dataSegments, blobMetaLeaf, indices: target.indices,
                        stashIndices: requestLeaf.indices,
                        bodyFingerprint: requestLeaf.stashed.bodyFingerprint,
                        incomingHash: requestLeaf.stashed.hash,
                        incomingLastUpdated: requestLeaf.stashed.lastUpdated,
                        incomingPath: requestLeaf.stashed.path,
                        incomingRawSize: requestLeaf.stashed.rawSize,
                        previousBlobMeta: target.pointer,
                        initialLastUpdated: requestLeaf.stashed.previousLastUpdated ||
                            (requestLeaf.stashed.changed
                                ? undefined
                                : requestLeaf.stashed.lastUpdated),
                        initialPath: requestLeaf.stashed.previousLastUpdated
                            ? requestLeaf.stashed.previousPath
                            : (requestLeaf.stashed.changed ? undefined : requestLeaf.stashed.path)
                    });
                }
            };
            const unresolved = [];
            for (const requestLeaf of requestLeaves) {
                const { stashed } = requestLeaf;
                const own = stashed.lastUpdated
                    ? leaves.find(
                        (leaf) => this._pointsTo(leaf.pointer, stashed.path, stashed.lastUpdated)
                    )
                    : undefined;
                if (own) {
                    settle(requestLeaf, own, false);
                    continue;
                }
                const read = stashed.previousLastUpdated
                    ? leaves.filter((leaf) => this._pointsTo(
                        leaf.pointer, stashed.previousPath, stashed.previousLastUpdated
                    ))
                    : [];
                if (read.length === 1) {
                    settle(requestLeaf, read[0], read[0].pointer.hash !== stashed.hash);
                    continue;
                }
                unresolved.push(requestLeaf);
            }
            const byFingerprint = new Map();
            for (const requestLeaf of unresolved) {
                const group = byFingerprint.get(requestLeaf.stashed.bodyFingerprint) || [];
                group.push(requestLeaf);
                byFingerprint.set(requestLeaf.stashed.bodyFingerprint, group);
            }
            for (const [fingerprint, group] of byFingerprint) {
                const copies = leaves.filter(
                    (leaf) => leaf.fingerprint === fingerprint && !leaf.pointer && !leaf.hasData
                );
                if (copies.length > 0) {
                    if (copies.length !== group.length) {
                        throw conflict('CopiesDoNotMatch', group[0]);
                    }
                    group.forEach((requestLeaf, at) => settle(requestLeaf, copies[at], true));
                    continue;
                }
                const candidates = leaves.filter(
                    (leaf) => leaf.fingerprint === fingerprint && leaf.pointer
                );
                for (const requestLeaf of group) {
                    const { stashed } = requestLeaf;
                    if (candidates.length === 0) {
                        throw conflict('NoAttachmentOfThatBody', requestLeaf);
                    }
                    if (candidates.every((leaf) => leaf.pointer.hash === stashed.hash)) {
                        settle(requestLeaf, candidates[0], false);
                        continue;
                    }
                    // an attachment of the request that kept its stored bytes, or replaced others,
                    // is one the request had read; any other is new
                    const hadPrior = !stashed.changed || !!stashed.previousLastUpdated;
                    if (!hadPrior || candidates.length !== 1) {
                        throw conflict(
                            hadPrior ? 'SeveralAttachmentsOfThatBody' : 'NewAttachmentIsNotUnique',
                            requestLeaf
                        );
                    }
                    settle(requestLeaf, candidates[0], true);
                }
            }
        }
        return { diverged, matches };
    }

    /**
     * After the matching: what this request stashed for a leaf moves to the position the leaf has
     * in the document that is written, because the history write and the clean-up look it up
     * there. What is stashed for a position no attachment of the request is matched to goes.
     * @private
     */
    _moveStashToMatches (requestInfo, matches) {
        if (!requestInfo || !requestInfo.requestId || matches.length === 0) {
            return;
        }
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: ORIGINAL_DATA_CACHE_NAME
        });
        const keyAt = (match, indices) => `${match.requestLeaf.key.split('|')[0]}|` +
            `${this._substituteIndices(match.dataSegments, indices)}`;
        // where the bytes of the request were put on a leaf, that leaf has its own stash entry now
        const owned = new Set(matches.filter((match) => match.act)
            .map((match) => keyAt(match, match.target.indices)));
        // What was stashed for the leaf when it was matched: the position it was stashed at may
        // since hold what another leaf of the request was re-stashed with
        const moves = matches.filter((match) => !match.act).map((match) => ({
            to: keyAt(match, match.target.indices),
            // a re-stash replaces the entry with a new object (map.set), so this reference is
            // still the one taken at the matching
            stashed: match.requestLeaf.stashed
        }));
        const index = this._stashIndexOf(requestInfo);
        const uuidOf = (key) => key.split('|')[0];
        for (const match of matches) {
            if (!owned.has(match.requestLeaf.key)) {
                map.delete(match.requestLeaf.key);
                const keys = index.get(uuidOf(match.requestLeaf.key));
                if (keys) {
                    keys.delete(match.requestLeaf.key);
                }
            }
        }
        for (const move of moves) {
            if (!owned.has(move.to)) {
                map.set(move.to, move.stashed);
                this._addToStashIndex(index, uuidOf(move.to), move.to);
            }
        }
    }

    /**
     * The index of the stash of a request: uuid -> the keys stashed for that resource.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @returns {Map<string, Set<string>>}
     * @private
     */
    _stashIndexOf (requestInfo) {
        return this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: ORIGINAL_DATA_INDEX_CACHE_NAME
        });
    }

    /**
     * @param {Map<string, Set<string>>} index
     * @param {string} uuid
     * @param {string} key
     * @private
     */
    _addToStashIndex (index, uuid, key) {
        if (!index.has(uuid)) {
            index.set(uuid, new Set());
        }
        index.get(uuid).add(key);
    }

    /**
     * Navigate to the object that holds the final segment of `dataSegments` on `node`, resolving
     * each `[]` against the next value in `indices`. Returns null if any step is missing.
     * @private
     */
    _parentAt (node, dataSegments, indices) {
        let cur = node;
        let idx = 0;
        for (let i = 0; i < dataSegments.length - 1; i++) {
            const seg = dataSegments[i];
            cur = seg === '[]' ? (cur && cur[indices[idx++]]) : (cur && cur[seg]);
            if (cur === null || cur === undefined) {
                return null;
            }
        }
        return cur;
    }

    /**
     * Reconstruct an externalized payload onto the resource: for each leaf with a `_blobMeta`
     * sidecar, download the bytes, set `data`, and leave the sidecar in place. Afterward the
     * resource looks freshly inlined, so resourceMerger can diff against real content.
     * @param {Object} resource - mutated in place.
     * @param {{dataPath: string, blobMetaPath: string}} entry - JSON-Pointers to the base64 field and its sidecar.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} [requestInfo] - keys the per-request stashes.
     * @param {boolean} [historyRead] - history/version read: fetch each version's bytes from the
     *        history bucket (keyed by `_blobMeta.hash`) and bypass the live bucket + per-request stash,
     *        so hydrating several versions of one resource in a single request never cross-contaminates.
     * @returns {Promise<void>}
     * @private
     */
    async _processRetrieveEntry (resource, entry, requestInfo, historyRead = false) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];

        await this._processPaths(resource, dataSegments, [], async ({ parent, key, indices }) => {
            const blobMeta = parent[blobMetaLeaf];
            if (!blobMeta) {
                return;
            }
            /**
             * @type {string} the resolved current content for this leaf
             */
            let content;
            // Already inlined (e.g. a prior RETRIEVE this request) — nothing to fetch.
            if (typeof parent[key] === 'string' && parent[key].length > 0) {
                content = parent[key];
            } else {
                // Stash hit (live reads only): reuse the bytes this request already has (INSERT or an
                // earlier RETRIEVE) instead of round-tripping S3. History reads skip the stash so each
                // version fetches its own bytes.
                const cached = historyRead
                    ? null
                    : this._readRequestContent(requestInfo, resource._uuid, dataSegments, indices);
                if (cached) {
                    content = cached;
                    parent[key] = content;
                } else {
                    // Live reads hit the live bucket (timestamp key); history/version reads hit the
                    // history bucket at the content-hash key `transformHistoryAsync` wrote.
                    const s3Key = historyRead
                        ? this._buildHistoryKey(resource.resourceType, resource._uuid, blobMeta.hash)
                        : this._buildLiveKeyOrNull(
                            resource.resourceType, resource._uuid, blobMeta.lastUpdated,
                            blobMeta.path
                        );
                    const client = historyRead
                        ? this.historyResourceCloudStorageClient
                        : this.base64FieldCloudStorageClient;
                    let downloaded = null;
                    if (s3Key !== null) {
                        logInfo('S3 download', {
                            source: 'Base64DataManager', resourceType: resource.resourceType,
                            uuid: resource._uuid, key: s3Key
                        });
                    }
                    try {
                        if (s3Key !== null) {
                            downloaded = await client.downloadAsync(s3Key);
                        }
                    } catch (err) {
                        throw new RethrownError({
                            message: `Failed to download base64 payload for ${resource.resourceType}/${resource.id} at ${entry.dataPath}: ${err.message}`,
                            error: err,
                            source: 'Base64DataManager',
                            args: {
                                resourceType: resource.resourceType,
                                resourceId: resource.id,
                                dataPath: entry.dataPath,
                                key: s3Key
                            }
                        });
                    }
                    if (downloaded === null || downloaded === undefined) {
                        // The object our sidecar references is gone (deleted out of band, TTL expired,
                        // or never persisted). Don't fail the request: log for observability and skip
                        // hydration for this leaf. On a WRITE that carries `data`, the diff then sees
                        // `data` as changed and the INSERT re-uploads it (self-heal); on a read, the
                        // response simply omits the unrecoverable payload rather than surfacing a 5xx.
                        logError(`Base64 payload missing in cloud storage for ${resource.resourceType}/${resource.id} at ${entry.dataPath}`, {
                            source: 'Base64DataManager',
                            args: {
                                resourceType: resource.resourceType,
                                resourceId: resource.id,
                                dataPath: entry.dataPath,
                                key: s3Key
                            }
                        });
                        return;
                    }
                    content = downloaded;
                    // Keep `_blobMeta` in place: INSERT's orphan-cleanup branch reads it to detect
                    // an existing live object, the read serializer drops it from responses, and a
                    // later INSERT overwrites it — so the lingering sidecar is never persisted or
                    // returned wrongly.
                    parent[key] = content;
                }
            }
            // Stash the current content + hash so a later INSERT this request can detect an unchanged
            // payload and reuse the history object. Live reads only — a history/version read must not
            // populate the live stash, or hydrating multiple versions in one request cross-contaminates.
            if (historyRead) {
                return;
            }
            this._stashCurrentData(requestInfo, resource._uuid, dataSegments, indices, {
                content, hash: blobMeta.hash
            });
        });
    }

    /**
     * BLOB_OP.DELETE processing for one config entry, called ahead of the resource being handed to
     * `insertOneHistoryAsync` for the delete-caused history entry. For a leaf that is or becomes
     * externalized, ensures the history bucket holds this version's bytes (see
     * `_ensureHistoryObjectAsync`) and strips the inline data field so the history snapshot ends up
     * `_blobMeta`-only — matching the shape a live Mongo document already has, whether or not the
     * caller (e.g. `$graph`/`$everything` delete) had pre-hydrated `data` for its own purposes. A
     * leaf that was never externalized and stays under the live-write threshold is left untouched.
     * @param {Object} resource - mutated in place.
     * @param {{dataPath: string, blobMetaPath: string}} entry - JSON-Pointers to the base64 field and its sidecar.
     * @param {boolean} [externalizeNew] - false for a type that is not externalized (flag off):
     *        only a leaf that already has a pointer is handled.
     * @returns {Promise<void>}
     * @private
     */
    async _processDeleteEntry (resource, entry, externalizeNew = true) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
        const thresholdBytes = this.base64FieldDataThresholdKB * 1024;

        await this._processPaths(resource, dataSegments, [], async ({ parent, key, value }) => {
            const blobMeta = parent[blobMetaLeaf];
            if (blobMeta && blobMeta.hash) {
                // Already externalized: bytes may already be inlined (graph/$everything
                // pre-hydration) or may need fetching from the live bucket (REST delete).
                const bytesProvider = async () => {
                    if (typeof value === 'string' && value.length > 0) {
                        return value;
                    }
                    const liveKey = this._buildLiveKeyOrNull(
                        resource.resourceType, resource._uuid, blobMeta.lastUpdated, blobMeta.path
                    );
                    if (liveKey === null) {
                        return null; // no key to read: the same as an object that is gone
                    }
                    logInfo('S3 download', {
                        source: 'Base64DataManager', resourceType: resource.resourceType,
                        uuid: resource._uuid, key: liveKey
                    });
                    return this.base64FieldCloudStorageClient.downloadAsync(liveKey);
                };
                await this._ensureHistoryObjectAsync(resource, entry, blobMeta.hash, bytesProvider);
                this._clearField(parent, key);
                return;
            }
            // Never externalized: only act if this content is over the live-write threshold — e.g.
            // the feature was disabled when this version was written. Not for a type that is not
            // externalized (DocumentReference, flag off): its large values stay as they are.
            if (!externalizeNew) {
                return;
            }
            const byteLength = typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
            if (byteLength <= thresholdBytes) {
                return; // stays inline — unchanged from today's behavior
            }
            const hash = await computeContentHashAsync(value);
            await this._ensureHistoryObjectAsync(resource, entry, hash, async () => value);
            const rawSize = Math.ceil(byteLength / 1024);
            parent[blobMetaLeaf] = {
                hash, rawSize, lastUpdated: this._normalizeStamp(resource.meta && resource.meta.lastUpdated)
            };
            this._clearField(parent, key);
        });
    }

    /**
     * Ensure the history bucket holds an object at `hash`'s key: refresh it via copy-onto-self if it
     * already exists (no payload transfer), else obtain bytes from `bytesProvider` and upload them.
     * Throws on any failure — unlike RETRIEVE, a delete cannot self-heal a lost payload by degrading
     * gracefully, so this must not swallow errors.
     * @param {Object} resource
     * @param {{dataPath: string, blobMetaPath: string}} entry - for error diagnostics.
     * @param {string} hash - the content hash driving the history key.
     * @param {() => Promise<string|null|undefined>} bytesProvider - resolves the bytes to upload,
     *        called only when the history bucket doesn't already have them. Resolving null/undefined
     *        means the source object is definitively gone (self-heal, see below); a thrown error
     *        means a real fetch failure (fail-closed, see below).
     * @returns {Promise<void>}
     * @private
     */
    async _ensureHistoryObjectAsync (resource, entry, hash, bytesProvider) {
        const historyKey = this._buildHistoryKey(resource.resourceType, resource._uuid, hash);
        try {
            logInfo('S3 copyObject', {
                source: 'Base64DataManager', resourceType: resource.resourceType,
                uuid: resource._uuid, key: historyKey
            });
            const refreshed = await this.historyResourceCloudStorageClient.copyObjectAsync({
                sourcePath: historyKey, filePath: historyKey
            });
            if (refreshed) {
                return;
            }
            const bytes = await bytesProvider();
            if (!bytes) {
                // The bytes are definitively gone (bytesProvider resolved null/undefined rather
                // than throwing) — e.g. externalized before this delete-time persistence existed,
                // and the live object already expired with no history copy ever made. Blocking the
                // delete wouldn't protect anything (the payload is already unrecoverable either
                // way), so self-heal like RETRIEVE: log and let the delete proceed rather than
                // stranding the resource forever.
                logError(`Base64 payload unrecoverable for delete-time history persist for ${resource.resourceType}/${resource.id} at ${entry.dataPath}`, {
                    source: 'Base64DataManager',
                    args: {
                        resourceType: resource.resourceType,
                        resourceId: resource.id,
                        dataPath: entry.dataPath,
                        key: historyKey
                    }
                });
                return;
            }
            logInfo('S3 upload', {
                source: 'Base64DataManager', resourceType: resource.resourceType,
                uuid: resource._uuid, key: historyKey
            });
            await this.historyResourceCloudStorageClient.uploadAsync({
                filePath: historyKey, data: Buffer.from(bytes, 'utf8')
            });
        } catch (err) {
            throw new RethrownError({
                message: `Failed to persist base64 delete history payload for ${resource.resourceType}/${resource.id} at ${entry.dataPath}: ${err.message}`,
                error: err,
                source: 'Base64DataManager',
                args: {
                    resourceType: resource.resourceType,
                    resourceId: resource.id,
                    dataPath: entry.dataPath,
                    key: historyKey
                }
            });
        }
    }

    /**
     * Clear a field on a FHIR-class instance or a plain object. On a class the setter nulls
     * `__data[key]` and `toJSONInternal` strips it; on a plain object `delete` removes it before the
     * bulk writer runs (assigning `undefined` alone would be stored as BSON null). Both are safe together.
     * @param {Object} parent - the object holding the field.
     * @param {string} key - the field name to clear.
     * @returns {void}
     * @private
     */
    _clearField (parent, key) {
        parent[key] = undefined;
        delete parent[key];
    }

    /**
     * Parse a JSON-Pointer-style path ("/content/[]/attachment/data") into segments.
     * Leading slash is dropped; "[]" markers stay so the walker knows where to iterate.
     * @param {string} jsonPointer - the configured path, e.g. "/content/[]/attachment/data".
     * @returns {string[]} the path segments, e.g. `["content", "[]", "attachment", "data"]`.
     * @private
     */
    _parseJsonPointer (jsonPointer) {
        return jsonPointer.split('/').filter(segment => segment !== '');
    }

    /**
     * Recursive async path walker: calls `visitLeaf({ parent, key, value, indices })` for each leaf
     * matched by `pathSegments`, iterating arrays at each "[]" segment. `indices` accumulates array
     * positions so the visitor can rebuild the concrete path. Awaits the visitor (sequential).
     * @param {Object|Array|*} currentNode - node reached so far (resource root on the first call).
     * @param {string[]} pathSegments - remaining segments; "[]" means "iterate this array".
     * @param {number[]} indices - array indices resolved so far.
     * @param {(ctx: {parent: Object, key: string, value: *, indices: number[]}) => Promise<void>} visitLeaf
     * @returns {Promise<void>}
     * @private
     */
    async _processPaths (currentNode, pathSegments, indices, visitLeaf) {
        if (currentNode === null || currentNode === undefined || pathSegments.length === 0) {
            return;
        }
        const [head, ...rest] = pathSegments;
        if (head === '[]') {
            if (!Array.isArray(currentNode)) {
                return;
            }
            for (let i = 0; i < currentNode.length; i++) {
                await this._processPaths(currentNode[i], rest, indices.concat(i), visitLeaf);
            }
            return;
        }
        if (rest.length === 0) {
            await visitLeaf({ parent: currentNode, key: head, value: currentNode[head], indices });
            return;
        }
        await this._processPaths(currentNode[head], rest, indices, visitLeaf);
    }

    /**
     * Live-bucket key: a per-content-change timestamp, never regenerated once superseded.
     * @param {string} resourceType - e.g. "Binary".
     * @param {string} uuid - the resource `_uuid`.
     * @param {number} lastUpdatedMs - the content stamp (ms-since-epoch) this object was created under.
     * @returns {string} the live-bucket object key.
     * @private
     */
    _buildLiveKey (resourceType, uuid, lastUpdatedMs, path) {
        return this.liveObjectKeys.buildLiveKey({ resourceType, uuid, path, ms: lastUpdatedMs });
    }

    /**
     * The key of the live object a `_blobMeta.lastUpdated` stands for, for a read: null, with a
     * warning, when no key can be built from it (no or unreadable timestamp), so that leaf is read
     * without its data as an object that is gone, and the rest of the resource is read as usual.
     * @param {string} resourceType
     * @param {string} uuid
     * @param {Date|string|number|null|undefined} lastUpdated - `_blobMeta.lastUpdated`
     * @param {string|null|undefined} [path] - `_blobMeta.path`; none is the earlier key form
     * @returns {string|null}
     * @private
     */
    _buildLiveKeyOrNull (resourceType, uuid, lastUpdated, path) {
        try {
            return this._buildLiveKey(resourceType, uuid, this._toEpochMs(lastUpdated), path);
        } catch (err) {
            if (!(err instanceof InvalidLiveObjectPathError)) {
                throw err;
            }
            logWarn('No live object key can be built for a base64 leaf; reading it without data', {
                source: 'Base64DataManager', resourceType, uuid, reason: err.message
            });
            return null;
        }
    }

    /**
     * Live-bucket folder prefix for a uuid: every live key for this resourceType/uuid shares this
     * prefix (see `_buildLiveKey`). S3 has no real folder object at this key — it's the prefix
     * `deleteLiveObjectAsync` lists and sweeps to clean up stray/superseded objects.
     * @param {string} resourceType - e.g. "Binary".
     * @param {string} uuid - the resource `_uuid`.
     * @returns {string} the live-bucket folder prefix.
     * @private
     */
    _buildLiveFolderKey (resourceType, uuid) {
        return this.liveObjectKeys.buildLiveFolderKey({ resourceType, uuid });
    }

    /**
     * Read a key listed under a resource's folder, in either form (`{uuid}/{ms}` or
     * `{uuid}/{path}/{ms}`). Null for anything else, including a key of another resource or a path
     * that is not configured: such a key is never deleted.
     * @param {string} key - a full object key returned by `listObjectsAsync`.
     * @param {string} resourceType
     * @param {string} uuid
     * @returns {{path: string|null, ms: number}|null}
     * @private
     */
    _parseLiveKey (key, resourceType, uuid) {
        return this.liveObjectKeys.parseLiveKey(key, { resourceType, uuid });
    }

    /**
     * Replace each "[]" in `segments` with the next `indices` value and join with '/'. Builds the
     * concrete resource path (also used as the per-leaf stash key).
     * @param {string[]} segments - parsed path segments.
     * @param {number[]} indices - one index per "[]" segment, left-to-right.
     * @returns {string} e.g. "content/0/attachment/data".
     * @private
     */
    _substituteIndices (segments, indices) {
        let idx = 0;
        return segments
            .map(segment => (segment === '[]' ? String(indices[idx++]) : segment))
            .join('/');
    }

    /**
     * Ensure the history bucket holds this version's payload. Per configured leaf whose sidecar
     * exists, builds the history key from `_blobMeta.hash` and uploads the bytes (changed) or
     * refreshes the existing object's TTL via copy-onto-self (unchanged, re-uploading only if it
     * expired).
     * @param {Object} historyDocument - the history bundle-entry snapshot (`.resource` snapshot).
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo - keys the byte stashes.
     * @returns {Promise<Object>} the same `historyDocument`.
     */
    async transformHistoryAsync (historyDocument, requestInfo) {
        if (!historyDocument || !historyDocument.resource || !this.enableBase64FieldCloudStorage) {
            return historyDocument;
        }
        const snapshot = historyDocument.resource;
        const entries = this.resourcePaths[snapshot.resourceType];
        if (!entries) {
            return historyDocument;
        }
        for (const entry of entries) {
            await this._processHistoryEntry(snapshot, entry, requestInfo);
        }
        return historyDocument;
    }

    /**
     * Per-entry history upload/refresh. Skips a leaf with no `_blobMeta` (or no `hash`), or when the
     * request stashed no content (a no-op that never went through INSERT).
     * @param {Object} snapshot - the history document's `.resource`.
     * @param {{dataPath: string, blobMetaPath: string}} entry - JSON-Pointers to the base64 field and its sidecar.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo - keys the content stashes.
     * @returns {Promise<void>}
     * @private
     */
    async _processHistoryEntry (snapshot, entry, requestInfo) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];

        await this._processPaths(snapshot, dataSegments, [], async ({ parent, indices }) => {
            const blobMeta = parent[blobMetaLeaf];
            if (!blobMeta || !blobMeta.hash) {
                return;
            }
            const stashed = this._readStashedOriginalData(
                requestInfo, snapshot._uuid, dataSegments, indices
            );
            if (!stashed) {
                // Cache miss — didn't go through INSERT this request; leave any existing object.
                return;
            }
            const historyKey = this._buildHistoryKey(snapshot.resourceType, snapshot._uuid, blobMeta.hash);
            // Bytes come from the changed or current-data stash — used only if an upload is needed.
            const content = this._readRequestContent(requestInfo, snapshot._uuid, dataSegments, indices);
            try {
                if (stashed.changed) {
                    if (!content) {
                        return;
                    }
                    logInfo('S3 upload', {
                        source: 'Base64DataManager', resourceType: snapshot.resourceType,
                        uuid: snapshot._uuid, key: historyKey
                    });
                    await this.historyResourceCloudStorageClient.uploadAsync({
                        filePath: historyKey,
                        data: Buffer.from(content, 'utf8')
                    });
                } else {
                    // Unchanged content: refresh the existing object's TTL. If it has
                    // already expired (copy reports the source missing), re-upload it.
                    logInfo('S3 copyObject', {
                        source: 'Base64DataManager', resourceType: snapshot.resourceType,
                        uuid: snapshot._uuid, key: historyKey
                    });
                    const refreshed = await this.historyResourceCloudStorageClient.copyObjectAsync({
                        sourcePath: historyKey,
                        filePath: historyKey
                    });
                    if (!refreshed && content) {
                        logInfo('S3 upload', {
                            source: 'Base64DataManager', resourceType: snapshot.resourceType,
                            uuid: snapshot._uuid, key: historyKey
                        });
                        await this.historyResourceCloudStorageClient.uploadAsync({
                            filePath: historyKey,
                            data: Buffer.from(content, 'utf8')
                        });
                    }
                }
            } catch (err) {
                throw new RethrownError({
                    message: `Failed to persist base64 history payload for ${snapshot.resourceType}/${snapshot.id} at ${entry.dataPath}: ${err.message}`,
                    error: err,
                    source: 'Base64DataManager',
                    args: {
                        resourceType: snapshot.resourceType,
                        resourceId: snapshot.id,
                        dataPath: entry.dataPath,
                        key: historyKey
                    }
                });
            }
        });
    }

    /**
     * History rows written before patch diagnostics were dropped store `<data_value>` in the patch
     * diagnostics of externalized versions to keep history docs small, but an API consumer should
     * see the same diagnostic shape whether the version was inline or externalized. After a
     * history read has hydrated `historyEntry.resource.data` from S3, walk the entry's JSON-Patch
     * diagnostics and replace each placeholder with the real value resolved off the now-inlined
     * resource. Operates IN PLACE, synchronously (no I/O). No-op when disabled, the resource type is
     * unconfigured, or nothing matches.
     * @param {Object} historyEntry - bundle entry with `.resource` and `.response.outcome.issue[]`.
     * @returns {void}
     */
    rehydrateHistoryDiagnostics (historyEntry) {
        if (!this.enableBase64FieldCloudStorage || !historyEntry || !historyEntry.resource) {
            return;
        }
        const entries = this.externalizationPaths[historyEntry.resource.resourceType];
        if (!entries) {
            return;
        }
        const issues = historyEntry.response
            && historyEntry.response.outcome
            && historyEntry.response.outcome.issue;
        if (!Array.isArray(issues) || issues.length === 0) {
            return;
        }
        const patchPathPatterns = entries.map(entry => this._buildPathPattern(entry.dataPath));
        const resource = historyEntry.resource;
        for (const issue of issues) {
            if (!issue || typeof issue.diagnostics !== 'string') {
                continue;
            }
            let patch;
            try {
                patch = JSON.parse(issue.diagnostics);
            } catch (e) {
                continue;
            }
            // Only touch the placeholder we ourselves wrote for a configured path.
            if (!patch || typeof patch.path !== 'string' || patch.value !== BINARY_DATA_VALUE_PLACEHOLDER) {
                continue;
            }
            if (!patchPathPatterns.some(pattern => pattern.test(patch.path))) {
                continue;
            }
            const resolvedValue = this._resolveSegments(resource, this._parseJsonPointer(patch.path));
            // The read path just inlined the real bytes, so this should resolve to a non-empty
            // string; if it doesn't, leave the placeholder rather than write garbage.
            if (typeof resolvedValue !== 'string' || resolvedValue.length === 0) {
                continue;
            }
            patch.value = resolvedValue;
            issue.diagnostics = JSON.stringify(patch);
        }
    }

    /**
     * Sync walker over concrete path segments; returns the resolved node or undefined. Distinct from
     * `_processPaths` (async, expands `[]`) — patch paths already carry concrete array indices, so a
     * straight property-chain walk suffices (`arr['0']` === `arr[0]`).
     * @param {Object} node
     * @param {string[]} segments
     * @returns {*}
     * @private
     */
    _resolveSegments (node, segments) {
        let current = node;
        for (const seg of segments) {
            if (current === null || current === undefined) {
                return undefined;
            }
            current = current[seg];
        }
        return current;
    }

    /**
     * Build a regex that matches the JSON-Pointer paths a JSON-Patch op could carry
     * for the configured dataPath. `[]` placeholders become `\d+` array indices and
     * literal segments are regex-escaped.
     * @param {string} dataPath - the configured path, e.g. "/content/[]/attachment/data".
     * @returns {RegExp} anchored matcher, e.g. `/^\/content\/\d+\/attachment\/data$/`.
     * @private
     */
    _buildPathPattern (dataPath) {
        const segments = this._parseJsonPointer(dataPath);
        const pattern = segments
            .map(s => (s === '[]' ? '\\d+' : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
            .join('/');
        return new RegExp(`^/${pattern}$`);
    }

    /**
     * History-bucket key: content-addressed, so identical content always lands at the same key,
     * deduplicating repeated versions.
     * @param {string} resourceType - e.g. "Binary".
     * @param {string} uuid - the resource `_uuid`.
     * @param {string} hash - the content hash (`_blobMeta.hash`), the version discriminator.
     * @returns {string} the history-bucket object key.
     * @private
     */
    _buildHistoryKey (resourceType, uuid, hash) {
        return `${resourceType}_4_0_0_History/${uuid}/${hash}`;
    }

    /**
     * Convert a Date instance or ISO string into ms-since-epoch. Returns null when the
     * value is missing or unparseable.
     * @param {Date|string|null|undefined} value - a Date or ISO-8601 string.
     * @returns {number|null} ms-since-epoch, or null if missing/unparseable.
     * @private
     */
    _toEpochMs (value) {
        if (!value) {
            return null;
        }
        const date = value instanceof Date ? value : new Date(value);
        const ms = date.getTime();
        return Number.isFinite(ms) ? ms : null;
    }

    /**
     * Normalize a version timestamp (Date or ISO string) into a Date for `_blobMeta.lastUpdated`
     * (stored as a BSON Date, matching `meta.lastUpdated`). Returns undefined if missing/unparseable.
     * @param {Date|string|null|undefined} value
     * @returns {Date|undefined}
     * @private
     */
    _normalizeStamp (value) {
        const ms = this._toEpochMs(value);
        return ms === null ? undefined : new Date(ms);
    }

    /**
     * Per-leaf stash key: `_uuid` + resolved data path, so leaves on the same resource don't collide.
     * @param {string} uuid - the resource `_uuid`.
     * @param {string[]} dataSegments - parsed dataPath segments.
     * @param {number[]} indices - resolved array indices for this leaf.
     * @returns {string} e.g. "{uuid}|content/0/attachment/data".
     * @private
     */
    _stashKey (uuid, dataSegments, indices) {
        return `${uuid}|${this._substituteIndices(dataSegments, indices)}`;
    }

    /**
     * Store the originalData stash entry for a leaf, later read by `transformHistoryAsync` and
     * `resolveWriteForExternalizedDataChange`. No-op without a requestId.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo - keys the cache by requestId.
     * @param {string} uuid - the resource `_uuid`.
     * @param {string[]} dataSegments - parsed dataPath segments.
     * @param {number[]} indices - resolved array indices for this leaf.
     * @param {{hash: string, content?: string, changed: boolean}} value - hash, bytes (only when
     *        changed), and whether this request changed them.
     * @returns {void}
     * @private
     */
    _stashOriginalData (requestInfo, uuid, dataSegments, indices, value) {
        if (!requestInfo || !requestInfo.requestId) {
            return;
        }
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: ORIGINAL_DATA_CACHE_NAME
        });
        const key = this._stashKey(uuid, dataSegments, indices);
        map.set(key, value);
        this._addToStashIndex(this._stashIndexOf(requestInfo), uuid, key);
    }

    /**
     * Read the originalData stash entry for a leaf. Null on miss or without a requestId.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo - keys the cache by requestId.
     * @param {string} uuid - the resource `_uuid`.
     * @param {string[]} dataSegments - parsed dataPath segments.
     * @param {number[]} indices - resolved array indices for this leaf.
     * @returns {{hash: string, content?: string, changed: boolean}|null}
     * @private
     */
    _readStashedOriginalData (requestInfo, uuid, dataSegments, indices) {
        if (!requestInfo || !requestInfo.requestId) {
            return null;
        }
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: ORIGINAL_DATA_CACHE_NAME
        });
        return map.get(this._stashKey(uuid, dataSegments, indices)) || null;
    }

    /**
     * Mark a leaf as explicitly untouched this request — no bytes available, none needed, and
     * `_processEntry` must not infer a removal from its absence. No-op without a requestId.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {string} uuid
     * @param {string[]} dataSegments
     * @param {number[]} indices
     * @returns {void}
     * @private
     */
    _stashUnchangedLeaf (requestInfo, uuid, dataSegments, indices) {
        if (!requestInfo || !requestInfo.requestId) {
            return;
        }
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: UNCHANGED_LEAF_CACHE_NAME
        });
        map.set(this._stashKey(uuid, dataSegments, indices), true);
    }

    /**
     * Read the "unchanged leaf" marker. False on miss or without a requestId.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {string} uuid
     * @param {string[]} dataSegments
     * @param {number[]} indices
     * @returns {boolean}
     * @private
     */
    _readUnchangedLeafMarker (requestInfo, uuid, dataSegments, indices) {
        if (!requestInfo || !requestInfo.requestId) {
            return false;
        }
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: UNCHANGED_LEAF_CACHE_NAME
        });
        return map.get(this._stashKey(uuid, dataSegments, indices)) === true;
    }

    /**
     * Store the currentData stash entry captured during RETRIEVE, so a later INSERT can detect an
     * unchanged payload and reuse the existing history object. No-op without a requestId.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo - keys the cache by requestId.
     * @param {string} uuid - the resource `_uuid`.
     * @param {string[]} dataSegments - parsed dataPath segments.
     * @param {number[]} indices - resolved array indices for this leaf.
     * @param {{content: string, hash: string}} value - the pre-existing DB bytes and their content hash.
     * @returns {void}
     * @private
     */
    _stashCurrentData (requestInfo, uuid, dataSegments, indices, value) {
        if (!requestInfo || !requestInfo.requestId) {
            return;
        }
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: CURRENT_DATA_CACHE_NAME
        });
        map.set(this._stashKey(uuid, dataSegments, indices), value);
    }

    /**
     * Read the currentData stash entry for a leaf. Null on miss or without a requestId.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo - keys the cache by requestId.
     * @param {string} uuid - the resource `_uuid`.
     * @param {string[]} dataSegments - parsed dataPath segments.
     * @param {number[]} indices - resolved array indices for this leaf.
     * @returns {{content: string, hash: string}|null}
     * @private
     */
    _readCurrentData (requestInfo, uuid, dataSegments, indices) {
        if (!requestInfo || !requestInfo.requestId) {
            return null;
        }
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: CURRENT_DATA_CACHE_NAME
        });
        return map.get(this._stashKey(uuid, dataSegments, indices)) || null;
    }

    /**
     * This request's content bytes for a leaf: the originalData stash if it changed the field, else
     * the currentData stash (byte-identical for an unchanged write). Lets the history write and
     * response hydration reuse in-memory bytes instead of an S3 GetObject. Null when neither has content.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo - keys both stashes.
     * @param {string} uuid - the resource `_uuid`.
     * @param {string[]} dataSegments - parsed dataPath segments.
     * @param {number[]} indices - resolved array indices for this leaf.
     * @returns {string|null}
     * @private
     */
    _readRequestContent (requestInfo, uuid, dataSegments, indices) {
        const original = this._readStashedOriginalData(requestInfo, uuid, dataSegments, indices);
        if (original && original.content) {
            return original.content;
        }
        const current = this._readCurrentData(requestInfo, uuid, dataSegments, indices);
        if (current && current.content) {
            return current.content;
        }
        return null;
    }
}

module.exports = {
    Base64DataManager
};
