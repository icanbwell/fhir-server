const deepEqual = require('fast-deep-equal');
const deepcopy = require('deepcopy');
const { assertTypeEquals } = require('../utils/assertType');
const { ConfigManager } = require('../utils/configManager');
const { RequestSpecificCache } = require('../utils/requestSpecificCache');
const { PreSaveManager } = require('../preSaveHandlers/preSave');
const { PreSaveOptions } = require('../preSaveHandlers/preSaveOptions');
const { RethrownError } = require('../utils/rethrownError');
const httpContext = require('express-http-context');
const { BLOB_OP, BINARY_DATA_VALUE_PLACEHOLDER, REQUEST_ID_TYPE } = require('../constants');
const { logError, logInfo, logWarn } = require('../operations/common/logging');
const base64DataResources = require('./base64DataResources.json');
const { CloudStorageClient } = require('../utils/cloudStorageClient');
const { computeContentHashAsync } = require('../utils/contentHash');
const { BSON } = require('mongodb');
const { codecFor } = require('./leafCodec');
const { HydrateBudget } = require('./hydrateBudget');
const { PayloadTooLargeError, ServiceUnavailableError } = require('../utils/httpErrors');
const { ServerError } = require('../middleware/fhir/utils/server.error');
const { trace, SpanStatusCode } = require('@opentelemetry/api');
const {
    recordResourceOffload, recordResourceHydrateDuration, recordResourceHydrateProblem
} = require('../utils/metrics');

const BYTES_PER_KIB = 1024;
/** Size recorded in the sidecar (`rawSize`) and charged against the hydrate budget: whole KiB, rounded up. */
const sizeInKiB = (bytes) => Math.ceil(bytes / BYTES_PER_KIB);

// Request-scoped stash of the bytes uploaded by INSERT, so transformHistoryAsync can mirror them to
// the history bucket without re-fetching from S3. `changed` marks whether this write uploaded new
// content or reused an existing object.
const ORIGINAL_DATA_CACHE_NAME = 'base64DataManager.originalData';
const HYDRATE_BUDGET_CACHE_NAME = 'base64DataManager.hydrateBudget';

// Request-scoped stash of the existing DB bytes + hash captured by RETRIEVE, so a later INSERT can
// detect an unchanged payload and reuse the existing history object.
const CURRENT_DATA_CACHE_NAME = 'base64DataManager.currentData';

// Request-scoped marker: a leaf explicitly determined to be untouched this request (an omitted
// `$merge` field under smartMerge, or a PATCH that never touches a configured path at all) — no
// bytes are available and none are needed; _processEntry must skip it rather than infer a removal
// from mere absence.
const UNCHANGED_LEAF_CACHE_NAME = 'base64DataManager.unchangedLeaf';

// Request-scoped record of each resource as this request first read it (its live keys and
// `meta.lastUpdated`), so the post-commit cleanup keeps the objects a concurrent reader of that
// version still needs.
const FIRST_READ_CACHE_NAME = 'base64DataManager.firstRead';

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
 *              timestamp `{Type}_4_0_0/{uuid}/{lastUpdatedMs}`, with the content hash before the
 *              timestamp for a leaf inside an array (`_buildLiveKey`). The key is claimed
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
 *            without re-fetching from S3: originalData `{ hash, content?, changed, dataChanged? }`
 *            (INSERT; a retry re-stash keeps in `dataChanged` whether the caller changed the data,
 *            as `changed` then means this request uploaded the object) and currentData
 *            `{ content, hash }` (RETRIEVE).
 *
 *            Every entry point is a no-op when the feature is disabled or the resource type has no
 *            configured paths, so callers may invoke it unconditionally.
 */
const tracer = trace.getTracer('fhir-server.base64DataManager');

/**
 * Runs `fn` in a span. Attributes are the resource type, the size in KB and the key prefix
 * (`{ResourceType}_4_0_0/`) only, never the uuid or any content.
 * @template T
 * @param {string} name
 * @param {Object<string, string|number>} attributes
 * @param {function(): Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withSpanAsync (name, attributes, fn) {
    return await tracer.startActiveSpan(name, { attributes }, async (span) => {
        try {
            return await fn();
        } catch (err) {
            span.setStatus({ code: SpanStatusCode.ERROR });
            throw err;
        } finally {
            span.end();
        }
    });
}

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
        this.enableForDocumentReference = configManager.enableBase64FieldCloudStorageForDocumentReference;
        this.enableCompositionSectionOffload = configManager.enableCompositionSectionOffload;
        this.compositionSectionOffloadThresholdBytes = configManager.compositionSectionOffloadThresholdBytes;
        this.compositionSectionHydrateBudgetBytes = configManager.compositionSectionHydrateBudgetBytes;
        this.compositionSectionHydrateHeapFactor = configManager.compositionSectionHydrateHeapFactor;
        if (configManager.base64FieldCloudStorageDocumentReferenceFlag && !this.enableBase64FieldCloudStorage) {
            logWarn(
                'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED is ignored because ' +
                'BASE64_FIELD_CLOUD_STORAGE_ENABLED is off; DocumentReference attachments stay on GridFS',
                { source: 'Base64DataManager' }
            );
        }

        if (this.enableBase64FieldCloudStorage) {
            assertTypeEquals(base64FieldCloudStorageClient, CloudStorageClient)
            assertTypeEquals(historyResourceCloudStorageClient, CloudStorageClient)
        }
        this.base64FieldCloudStorageClient = base64FieldCloudStorageClient;
        this.historyResourceCloudStorageClient = historyResourceCloudStorageClient;
        this.requestSpecificCache = requestSpecificCache;
        this.preSaveManager = preSaveManager;
        this.resourcePaths = base64DataResources;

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
     * @param {{alwaysCreateNew?: boolean, historyRead?: boolean, hydrateBudget?: HydrateBudget}} [options] - `alwaysCreateNew: true`
     *        (INSERT; PUT/PATCH, which have no version check) always uploads a fresh live object
     *        instead of skipping on unchanged content (superseded-key cleanup is recorded on any
     *        rotation). `historyRead: true` (RETRIEVE; history/version reads) hydrates each version's
     *        bytes from the history bucket keyed by `_blobMeta.hash`, bypassing the live bucket and
     *        the per-request stash. `hydrateBudget` (RETRIEVE): the request-scoped memory budget the caller
     *        owns; a leaf that holds a structure is charged to it before it is downloaded. Without one,
     *        the budget of the request (see `requestHydrateBudget`) is used.
     * @returns {Promise<Object>} the same `resource`.
     */
    async transformAsync (resource, operation, requestInfo, options = {}) {
        if (resource && !this.enableBase64FieldCloudStorage && operation === BLOB_OP.INSERT) {
            // turned off after writing with it on: as for a type that is not enabled, only inside
            // arrays, so a plain field (Binary `/data`) is written as before
            for (const entry of this.resourcePaths[resource.resourceType] || []) {
                if (this._parseJsonPointer(entry.dataPath).includes('[]')) {
                    this._dropReplacedPointers(resource, entry);
                }
            }
        }
        if (!resource || !this.enableBase64FieldCloudStorage) {
            return resource;
        }
        const entries = this.resourcePaths[resource.resourceType];
        if (!entries) {
            return resource;
        }
        const typeEnabled = this.isResourceTypeEnabled(resource.resourceType);
        if (operation === BLOB_OP.INSERT && !typeEnabled) {
            for (const entry of entries) {
                this._dropReplacedPointers(resource, entry);
            }
        } else if (operation === BLOB_OP.INSERT) {
            // Keys are derived from `_uuid`; on create/update paths preSave hasn't populated it yet.
            // preSave is idempotent, so running it here (and again later) is safe.
            if (!resource._uuid && requestInfo) {
                await this.preSaveManager.preSaveAsync({
                    resource,
                    options: PreSaveOptions.fromRequestInfo(requestInfo)
                });
            }
            for (const entry of entries) {
                await this._processEntry(resource, entry, requestInfo, options.alwaysCreateNew);
            }
        } else if (operation === BLOB_OP.RETRIEVE && typeEnabled) {
            if (options.historyRead !== true) {
                this._stashFirstRead(requestInfo, resource);
            }
            const { hydrateBudget } = options;
            for (const entry of entries) {
                await this._processRetrieveEntry(
                    resource, entry, requestInfo, options.historyRead === true, hydrateBudget
                );
            }
        } else if (operation === BLOB_OP.DELETE) {
            for (const entry of entries) {
                await this._processDeleteEntry(resource, entry, typeEnabled);
            }
        }
        return resource;
    }

    /**
     * A new request-scoped hydrate budget from the configured limit and heap factor.
     * @returns {HydrateBudget}
     */
    newHydrateBudget () {
        return new HydrateBudget({
            limitBytes: this.compositionSectionHydrateBudgetBytes,
            heapFactor: this.compositionSectionHydrateHeapFactor
        });
    }

    /**
     * The hydrate budget shared by everything one request reads: the request is the one in
     * `requestInfo`, else the one of the current HTTP context, so a search, `$everything`, `$graph`
     * or export request is bounded as a whole whichever code reads its documents. Without a
     * request (a script) each call gets its own budget.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} [requestInfo]
     * @returns {HydrateBudget}
     */
    requestHydrateBudget (requestInfo) {
        const requestId = (requestInfo && requestInfo.requestId) ||
            httpContext.get(REQUEST_ID_TYPE.SYSTEM_GENERATED_REQUEST_ID);
        if (!requestId) {
            return this.newHydrateBudget();
        }
        const budgets = this.requestSpecificCache.getMap({ requestId, name: HYDRATE_BUDGET_CACHE_NAME });
        if (!budgets.has('budget')) {
            budgets.set('budget', this.newHydrateBudget());
        }
        return budgets.get('budget');
    }

    /**
     * Whether `resourceType`'s configured leaves are externalized on write and hydrated on read.
     * DocumentReference also needs its own flag. The global flag is checked by each entry point.
     * With the DocumentReference flag off, the methods that keep a stored `_blobMeta` pointer
     * consistent (hash matching, reconcile, history, delete) still run, so the pointer is kept and
     * turning the flag on again serves the same data.
     * @param {string} resourceType
     * @returns {boolean}
     */
    isResourceTypeEnabled (resourceType) {
        return resourceType !== 'DocumentReference' || this.enableForDocumentReference;
    }

    /**
     * Write for a resource type that is not enabled: nothing is uploaded, but a leaf that carries
     * new content (inline `data`, or the GridFS `_file_id` written for it) drops its `_blobMeta`,
     * so the old pointer can't shadow the new content. The old live object is left in place.
     * @param {Object} resource - mutated in place.
     * @param {{dataPath: string, blobMetaPath: string}} entry
     * @returns {void}
     * @private
     */
    _dropReplacedPointers (resource, entry) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
        this._processPathsSync(resource, dataSegments, [], ({ parent, value }) => {
            if (parent && parent[blobMetaLeaf] && (typeof value === 'string' || parent._file_id)) {
                this._clearField(parent, blobMetaLeaf);
            }
        });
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
     * True if `resource` has a `_blobMeta` pointer on a configured path inside an array, whatever
     * the flags: only then does `reconcileLeavesAsync` read the merged document instead of the
     * incoming one, to let each pointer follow its element.
     * @param {Object} resource
     * @returns {boolean}
     */
    hasPointerInArray (resource) {
        for (const entry of (resource && this.resourcePaths[resource.resourceType]) || []) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            if (!dataSegments.includes('[]')) {
                continue;
            }
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            let found = false;
            this._processPathsSync(resource, dataSegments, [], ({ parent }) => {
                found = found || Boolean(parent && parent[blobMetaLeaf] && parent[blobMetaLeaf].hash);
            });
            if (found) {
                return true;
            }
        }
        return false;
    }

    /**
     * Mutates `view` — a plain-object diff snapshot (e.g. a `.toJSON()` copy), NEVER
     * `currentResource` itself — deleting each configured leaf key wherever `currentResource` has
     * it externalized (`_blobMeta` present). Lets the generic diff run without ever seeing the leaf,
     * so it needs no help understanding hash/presence semantics. No-op for a leaf that's still
     * inline (never externalized) — the generic diff already handles that correctly with real
     * values, at zero download cost — and for a leaf that also has `_file_id`: its data is the
     * GridFS file's (written with the global flag off next to the old pointer).
     * @param {Object} view - mutated in place.
     * @param {Object} currentResource
     * @returns {void}
     */
    excludeExternalizedLeaves (view, currentResource) {
        if (!view || !this.enableBase64FieldCloudStorage) {
            return;
        }
        const entries = this.resourcePaths[currentResource.resourceType];
        if (!entries) {
            return;
        }
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const leafKey = dataSegments[dataSegments.length - 1];
            this._processPathsSync(currentResource, dataSegments, [], ({ parent, indices }) => {
                const blobMeta = parent ? parent[blobMetaLeaf] : undefined;
                if (!blobMeta || !blobMeta.hash || parent._file_id) {
                    return;
                }
                const viewParent = this._parentAt(view, dataSegments, indices);
                if (viewParent) {
                    this._clearField(viewParent, leafKey);
                }
            });
        }
    }

    /**
     * True if `resource` has a configured JSON leaf (`Composition.section`) held in cloud storage.
     * @param {Object} resource
     * @returns {boolean}
     */
    hasExternalizedJsonLeaf (resource) {
        if (!resource || !this.enableBase64FieldCloudStorage) {
            return false;
        }
        return (this.resourcePaths[resource.resourceType] || []).some((entry) => {
            if (codecFor(resource.resourceType, entry.dataPath).kind !== 'json') {
                return false;
            }
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMeta = resource[blobMetaSegments[blobMetaSegments.length - 1]];
            return Boolean(blobMeta && blobMeta.hash);
        });
    }

    /**
     * For a partial `$merge` (`smartMerge`): puts the stored value of each JSON leaf that is held in
     * cloud storage onto `currentCopy`, the merge base, when `resourceToMerge` brings that leaf, so
     * the array merge keeps the stored elements, appends the new ones and honours `-delete`. Only
     * the merged result is offloaded afterwards. A leaf the request does not bring is not
     * downloaded: a merge keeps it as stored. Fails like a read: 503 on a download failure, 500 for a
     * missing object, 413 over the hydrate budget.
     * @param {Object} currentCopy - a deep copy of the stored document, mutated in place.
     * @param {Object} resourceToMerge
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} [requestInfo]
     * @param {HydrateBudget} [hydrateBudget]
     * @returns {Promise<void>}
     */
    async hydrateStoredJsonLeavesAsync (currentCopy, resourceToMerge, requestInfo, hydrateBudget) {
        if (!currentCopy || !resourceToMerge || !this.enableBase64FieldCloudStorage) {
            return;
        }
        for (const entry of this.resourcePaths[currentCopy.resourceType] || []) {
            const codec = codecFor(currentCopy.resourceType, entry.dataPath);
            if (codec.kind !== 'json') {
                continue;
            }
            const leafKey = this._parseJsonPointer(entry.dataPath).slice(-1)[0];
            const incoming = resourceToMerge[leafKey];
            if (incoming === undefined || incoming === null) {
                continue;
            }
            await this._processRetrieveJsonEntry(
                currentCopy, entry, requestInfo, false, hydrateBudget, codec
            );
        }
    }

    /**
     * Prepares `currentCopy` — a deep copy of the stored document used only as the merge base,
     * NEVER `currentResource` itself — for the array merge: a stored leaf with `_blobMeta` whose
     * hash equals the hash of an incoming `data` on the same configured path gets that `data`
     * instead of its `_blobMeta`, so `mergeArrays` sees the two elements as equal and does not
     * append the incoming one again. Nothing is downloaded. Only paths inside an array: for a
     * plain field (Binary `/data`) deepmerge takes the incoming value anyway.
     * @param {Object} currentCopy - mutated in place.
     * @param {Object} resourceToMerge
     * @returns {Promise<void>}
     */
    async fillDataFromIncomingByHashAsync (currentCopy, resourceToMerge) {
        if (!currentCopy || !resourceToMerge || !this.enableBase64FieldCloudStorage) {
            return;
        }
        const entries = this.resourcePaths[currentCopy.resourceType];
        if (!entries) {
            return;
        }
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            if (!dataSegments.includes('[]')) {
                continue;
            }
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const leafKey = dataSegments[dataSegments.length - 1];
            const storedParents = [];
            this._processPathsSync(currentCopy, dataSegments, [], ({ parent }) => {
                if (parent && parent[blobMetaLeaf] && parent[blobMetaLeaf].hash) {
                    storedParents.push(parent);
                }
            });
            if (storedParents.length === 0) {
                continue;
            }
            const incomingValues = [];
            this._processPathsSync(resourceToMerge, dataSegments, [], ({ value }) => {
                if (typeof value === 'string') {
                    incomingValues.push(value);
                }
            });
            const incomingByHash = new Map();
            for (const value of incomingValues) {
                incomingByHash.set(await computeContentHashAsync(value), value);
            }
            for (const parent of storedParents) {
                const value = incomingByHash.get(parent[blobMetaLeaf].hash);
                if (value !== undefined) {
                    parent[leafKey] = value;
                    this._clearField(parent, blobMetaLeaf);
                }
            }
        }
    }

    /**
     * For a resource type that is not enabled, or with the global flag off (turned off after writing
     * with it on): a read returns an attachment from the live bucket with neither `data` nor
     * `_blobMeta`, so a client that sends the document it read back through `$merge` sends elements that
     * `mergeArrays` never finds equal to the stored ones (those keep `_blobMeta`) and appends them
     * again, and through PUT sends elements `reconcileLeavesAsync` cannot tell apart. An incoming
     * array element without `data` that equals a stored element apart from that element's
     * `_blobMeta` gets the same `_blobMeta`, so the merge keeps the stored element and the pointer
     * follows its element. Each stored element is matched once. Only paths inside an array.
     * @param {Object} resourceToMerge - not mutated.
     * @param {Object} currentCopy - the merge base, after `fillDataFromIncomingByHashAsync`.
     * @returns {Object} `resourceToMerge`, or a copy of it with those pointers added.
     */
    addStoredPointersToResentElements (resourceToMerge, currentCopy) {
        if (!resourceToMerge || !currentCopy ||
            (this.enableBase64FieldCloudStorage && this.isResourceTypeEnabled(currentCopy.resourceType))) {
            return resourceToMerge;
        }
        let result = resourceToMerge;
        for (const entry of this.resourcePaths[currentCopy.resourceType] || []) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const lastArray = dataSegments.lastIndexOf('[]');
            if (lastArray < 0) {
                continue;
            }
            // `_parentAt` stops one segment short, so these reach the array element itself
            const elementSegments = dataSegments.slice(0, lastArray + 2);
            const leafInElement = dataSegments.slice(lastArray + 1);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const stored = [];
            this._processPathsSync(currentCopy, dataSegments, [], ({ parent, indices }) => {
                if (parent && parent[blobMetaLeaf] && parent[blobMetaLeaf].hash) {
                    const element = deepcopy(this._parentAt(currentCopy, elementSegments, indices));
                    this._clearField(this._parentAt(element, leafInElement, []), blobMetaLeaf);
                    stored.push({ element, blobMeta: parent[blobMetaLeaf] });
                }
            });
            if (stored.length === 0) {
                continue;
            }
            if (result === resourceToMerge) {
                result = deepcopy(resourceToMerge);
            }
            this._processPathsSync(result, dataSegments, [], ({ parent, value, indices }) => {
                if (typeof value === 'string') {
                    return;
                }
                const element = this._parentAt(result, elementSegments, indices);
                const match = stored.findIndex((candidate) => deepEqual(candidate.element, element));
                if (match >= 0) {
                    parent[blobMetaLeaf] = { ...stored[match].blobMeta };
                    stored.splice(match, 1);
                }
            });
        }
        return result;
    }

    /**
     * For the merge of a retry after a version conflict, which compares whole array elements with their
     * `_blobMeta`: a concurrent PATCH or PUT uploads an unchanged attachment again under a new key, so this
     * request's element differs from the stored one only in `_blobMeta.lastUpdated` and `mergeArrays`
     * would append it a second time. An element of `resourceToMerge` that has a pointer and no `data`, and
     * equals a stored element apart from `_blobMeta` with the same hash, gets the stored `_blobMeta`.
     * Each stored element is matched once. Only paths inside an array.
     * @param {Object} resourceToMerge - not mutated.
     * @param {Object} currentResource - the version being written over.
     * @returns {Object} `resourceToMerge`, or a copy of it with those pointers replaced.
     */
    useStoredPointersForSameData (resourceToMerge, currentResource) {
        let result = resourceToMerge;
        for (const entry of this.resourcePaths[currentResource.resourceType] || []) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const lastArray = dataSegments.lastIndexOf('[]');
            if (lastArray < 0) {
                continue;
            }
            // `_parentAt` stops one segment short, so these reach the array element itself
            const elementSegments = dataSegments.slice(0, lastArray + 2);
            const leafInElement = dataSegments.slice(lastArray + 1);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const withoutPointer = (resource, indices) => {
                const element = deepcopy(this._parentAt(resource, elementSegments, indices));
                this._clearField(this._parentAt(element, leafInElement, []), blobMetaLeaf);
                return element;
            };
            const stored = [];
            this._processPathsSync(currentResource, dataSegments, [], ({ parent, indices }) => {
                if (parent && parent[blobMetaLeaf] && parent[blobMetaLeaf].hash) {
                    stored.push({ element: withoutPointer(currentResource, indices), blobMeta: parent[blobMetaLeaf] });
                }
            });
            if (stored.length === 0) {
                continue;
            }
            if (result === resourceToMerge) {
                result = deepcopy(resourceToMerge);
            }
            this._processPathsSync(result, dataSegments, [], ({ parent, value, indices }) => {
                const blobMeta = parent && parent[blobMetaLeaf];
                if (typeof value === 'string' || !blobMeta || !blobMeta.hash) {
                    return;
                }
                const element = withoutPointer(result, indices);
                const match = stored.findIndex((candidate) => candidate.blobMeta.hash === blobMeta.hash &&
                    deepEqual(candidate.element, element));
                if (match >= 0) {
                    parent[blobMetaLeaf] = { ...stored[match].blobMeta };
                    stored.splice(match, 1);
                }
            });
        }
        return result;
    }

    /**
     * Explicitly clears one configured leaf's sidecar on `finalResource` — the same stash-and-clear
     * `_processEntry`'s "below threshold, clear the stale sidecar" branch already performs, invoked
     * directly for a write that's known for certain to remove this leaf (never inferred from mere
     * absence). Stashes `previousLastUpdated` so the live object gets cleaned up post-commit, same
     * as today. Only the leaf at `indices` is cleared, never the other leaves of the same path.
     * @param {Object} finalResource - mutated in place.
     * @param {{dataPath: string, blobMetaPath: string}} entry
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {number[]} [indices] - array indices of the leaf; none for a path without an array.
     * @returns {void}
     */
    clearExternalizedLeaf (finalResource, entry, requestInfo, indices = []) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
        const parent = this._parentAt(finalResource, dataSegments, indices);
        const blobMeta = parent ? parent[blobMetaLeaf] : undefined;
        if (!blobMeta) {
            return;
        }
        if (blobMeta.lastUpdated) {
            this._stashOriginalData(requestInfo, finalResource._uuid, dataSegments, indices, {
                changed: false, previousLastUpdated: blobMeta.lastUpdated
            });
        }
        this._clearField(parent, blobMetaLeaf);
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
     * @param {Object} mergedResource - the merged document before its internal fields are removed
     *        (with `smartMerge: false`, the incoming one); each leaf's value is read at the stored
     *        leaf's position. With `smartMerge`, or for a type that is not enabled (also with the
     *        global flag off, when only the array paths are reconciled, without S3), inside an array,
     *        at each position of `finalResource` instead: a stored element keeps its `_blobMeta`
     *        here, so its pointer follows it when a `-delete` or a PUT shifts the array.
     * @param {boolean} smartMerge - true: deepmerge semantics (omission keeps the old value); false:
     *        literal-replace semantics (omission means removal).
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @returns {Promise<Array<{op: string, path: string, value?: *}>>}
     */
    async reconcileLeavesAsync (finalResource, currentResource, mergedResource, smartMerge, requestInfo) {
        if (!finalResource) {
            return [];
        }
        // With the global flag off nothing is uploaded, but a pointer inside an array still has to
        // follow its element, or turning the flag on again serves another attachment's bytes.
        const entries = (this.resourcePaths[currentResource.resourceType] || [])
            .filter((entry) => this.enableBase64FieldCloudStorage || entry.dataPath.includes('[]'));
        if (entries.length === 0) {
            return [];
        }
        const typeEnabled = this.enableBase64FieldCloudStorage && this.isResourceTypeEnabled(currentResource.resourceType);
        this._stashFirstRead(requestInfo, currentResource, true);
        const patches = [];
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            const leafKey = dataSegments[dataSegments.length - 1];
            const codec = codecFor(currentResource.resourceType, entry.dataPath);
            const jsonCodec = codec.kind === 'json' ? codec : null;
            // finalResource is the stored document patched by the generic diff, which never sees
            // `_blobMeta`: after a `-delete`, or a PUT that removes or moves elements, its array
            // positions hold other elements than stored.
            const followElements = dataSegments.includes('[]') && (smartMerge || !typeEnabled);
            const storedPointers = [];
            this._processPathsSync(currentResource, dataSegments, [], ({ parent }) => {
                if (parent && parent[blobMetaLeaf] && parent[blobMetaLeaf].hash) {
                    storedPointers.push(parent[blobMetaLeaf]);
                }
            });
            if (followElements && storedPointers.length === 0) {
                continue;
            }
            await this._processPaths(followElements ? finalResource : currentResource, dataSegments, [], async ({ indices }) => {
                const storedParent = this._parentAt(currentResource, dataSegments, indices);
                let blobMeta = storedParent ? storedParent[blobMetaLeaf] : undefined;
                const incomingParent = this._parentAt(mergedResource, dataSegments, indices);
                if (followElements && typeof (incomingParent && incomingParent[leafKey]) !== 'string') {
                    blobMeta = this._putOwnPointerAt(finalResource, entry, indices, {
                        carried: incomingParent ? incomingParent[blobMetaLeaf] : undefined,
                        positional: blobMeta,
                        storedPointers,
                        patches,
                        requestInfo
                    });
                }
                if (!blobMeta || !blobMeta.hash) {
                    return; // not externalized — nothing to reconcile
                }
                const incomingValue = incomingParent ? incomingParent[leafKey] : undefined;
                const resolvedPath = `/${this._substituteIndices(dataSegments, indices)}`;
                if (await this._reconcileIncomingLeafAsync({
                    jsonCodec, incomingValue, blobMeta, finalResource, dataSegments, indices, leafKey,
                    resolvedPath, patches
                })) {
                    return;
                }
                // Omitted: no literal value anywhere to hand _processEntry. For a type that is not
                // enabled a read returns no data, so an omitted leaf is kept, not removed.
                if (!smartMerge && typeEnabled) {
                    this.clearExternalizedLeaf(finalResource, entry, requestInfo, indices);
                    patches.push({ op: 'remove', path: resolvedPath });
                    return;
                }
                // smartMerge: true — deepmerge keeps the old value. Leave the leaf untouched, but
                // keep the history-object TTL refresh alive without downloading anything: mark it
                // so _processEntry skips it, and stash the same {hash, changed:false} entry
                // _processEntry's own unchanged branch would have written.
                this._stashUnchangedLeaf(requestInfo, finalResource._uuid, dataSegments, indices);
                this._stashOriginalData(requestInfo, finalResource._uuid, dataSegments, indices, {
                    hash: blobMeta.hash, changed: false
                });
            });
        }
        return patches;
    }

    /**
     * Reconciles a leaf the incoming resource brought a value for against the stored pointer: puts the
     * value on the final resource and appends a replace patch when its hash differs from the stored one.
     * A JSON leaf (`jsonCodec`) takes any non-null value and patches in the offload placeholder; a string
     * leaf takes a string and patches in the string itself.
     * @param {Object} params
     * @param {{serialize: function(*): string}|null} params.jsonCodec - null for a string leaf.
     * @param {*} params.incomingValue
     * @param {{hash: string}} params.blobMeta - the stored pointer.
     * @param {Object} params.finalResource - mutated in place.
     * @param {string[]} params.dataSegments
     * @param {number[]} params.indices
     * @param {string} params.leafKey
     * @param {string} params.resolvedPath
     * @param {Array<{op: string, path: string, value?: *}>} params.patches - appended to.
     * @returns {Promise<boolean>} true when the incoming resource brought a value and it was handled
     * @private
     */
    async _reconcileIncomingLeafAsync ({
        jsonCodec, incomingValue, blobMeta, finalResource, dataSegments, indices, leafKey, resolvedPath, patches
    }) {
        const brought = jsonCodec
            ? incomingValue !== undefined && incomingValue !== null
            : typeof incomingValue === 'string';
        if (!brought) {
            return false;
        }
        const finalParent = this._parentAt(finalResource, dataSegments, indices);
        if (finalParent) {
            finalParent[leafKey] = incomingValue;
        }
        const hash = await computeContentHashAsync(jsonCodec ? jsonCodec.serialize(incomingValue) : incomingValue);
        if (hash !== blobMeta.hash) {
            patches.push({
                op: 'replace', path: resolvedPath, value: jsonCodec ? BINARY_DATA_VALUE_PLACEHOLDER : incomingValue
            });
        }
        return true;
    }

    /**
     * Gives the element at `indices` of `finalResource` its own pointer, for `reconcileLeavesAsync`
     * inside an array with `smartMerge` or for a type that is not enabled, when the element brought
     * no `data`. Its own pointer is the `_blobMeta` it brought from the stored document
     * (`carried`), accepted only when it is one of `storedPointers` (same hash and ms). The pointer
     * at this position (`positional`) is replaced when it is another one, and cleared when the
     * element brought none. Appends a patch for each change to `patches`.
     * @param {Object} finalResource - mutated in place.
     * @param {{dataPath: string, blobMetaPath: string}} entry
     * @param {number[]} indices
     * @param {Object} options
     * @param {Object|undefined} options.carried - the `_blobMeta` of the element in the merged document.
     * @param {Object|undefined} options.positional - the stored `_blobMeta` at this position.
     * @param {Object[]} options.storedPointers - every `_blobMeta` of the stored document on this path.
     * @param {Array<{op: string, path: string, value?: *}>} options.patches - appended to.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} options.requestInfo
     * @returns {Object|undefined} the element's own pointer; undefined when it has none.
     * @private
     */
    _putOwnPointerAt (finalResource, entry, indices, { carried, positional, storedPointers, patches, requestInfo }) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
        const samePointer = (a, b) => a.hash === b.hash &&
            this._toEpochMs(a.lastUpdated) === this._toEpochMs(b.lastUpdated);
        const own = carried && storedPointers.find((stored) => samePointer(stored, carried));
        if (own && !(positional && samePointer(own, positional))) {
            this._parentAt(finalResource, dataSegments, indices)[blobMetaLeaf] = { ...own };
            patches.push({ op: 'replace', path: `/${this._substituteIndices(blobMetaSegments, indices)}`, value: own });
        } else if (!own && positional && positional.hash) {
            // the stored pointer at this position belongs to another element
            this.clearExternalizedLeaf(finalResource, entry, requestInfo, indices);
            patches.push({ op: 'remove', path: `/${this._substituteIndices(dataSegments, indices)}` });
        }
        return own || undefined;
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
        await this._deleteLiveKeysAsync(resourceType, uuid, (keyMs) => keyMs <= ms);
    }

    async _sweepSupersededLiveObjectsAsync (resourceType, uuid, initialLastUpdated, committedLastUpdated, referencedKeys = new Set()) {
        if (!this.enableBase64FieldCloudStorage || !initialLastUpdated) { return; }
        const initialMs = this._toEpochMs(initialLastUpdated);
        if (!initialMs) { return; }
        const committedMs = committedLastUpdated ? this._toEpochMs(committedLastUpdated) : null;
        await this._deleteLiveKeysAsync(
            resourceType, uuid,
            (keyMs, key) => keyMs < initialMs && keyMs !== committedMs && !referencedKeys.has(key)
        );
    }

    async _deleteLiveKeysAsync (resourceType, uuid, isDeletable) {
        const prefix = this._buildLiveFolderKey(resourceType, uuid);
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
            const keyMs = this._parseLiveKeyTimestamp(key, prefix);
            return keyMs !== null && isDeletable(keyMs, key);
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
        const codec = codecFor(resource.resourceType, entry.dataPath);

        await this._processPaths(resource, dataSegments, [], async ({ parent, key, value: leafValue, indices }) => {
            if (this._readUnchangedLeafMarker(requestInfo, resource._uuid, dataSegments, indices)) {
                return; // explicitly marked untouched this request — see reconcileLeavesAsync /
                         // prepareForPatchAsync. No value to act on, and none needed.
            }
            /**
             * The bytes of the leaf as stored: the string itself, or the canonical JSON of a structure.
             * @type {string|undefined}
             */
            let value;
            let byteLength = 0;
            let shouldExternalize = false;
            let bsonBytes;
            if (codec.sticky) {
                const stored = this._storedStickyLeaf({ resource, key, leafValue, priorPointer: parent[blobMetaLeaf], codec });
                if (stored) {
                    ({ value, byteLength, bsonBytes } = stored);
                    shouldExternalize = value !== undefined;
                }
            } else {
                value = leafValue;
                byteLength = typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
                shouldExternalize = byteLength > thresholdBytes;
            }
            if (!shouldExternalize) {
                if (codec.sticky) {
                    recordResourceOffload(resource.resourceType, 'inline', { bsonBytes });
                }
                // Below threshold: keep inline, clear any stale sidecar. If a prior version was
                // externalized, its live object is now orphaned — stash the prior key for the
                // post-commit cleanup (deleting here would strand it if the Mongo write then failed).
                const priorBlobMeta = parent[blobMetaLeaf];
                if (priorBlobMeta !== undefined && priorBlobMeta !== null) {
                    if (priorBlobMeta.lastUpdated) {
                        this._stashOriginalData(requestInfo, resource._uuid, dataSegments, indices, {
                            changed: false, previousLastUpdated: priorBlobMeta.lastUpdated
                        });
                    }
                    this._clearField(parent, blobMetaLeaf);
                }
                return;
            }
            const hash = await computeContentHashAsync(value);
            const priorBlobMeta = parent[blobMetaLeaf];
            let selfHeal = false;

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
                    const priorKey = this._buildLiveKey(
                        resource.resourceType, resource._uuid, priorMs, this._liveKeyHash(dataSegments, hash)
                    );
                    logInfo('S3 exists', {
                        source: 'Base64DataManager', resourceType: resource.resourceType,
                        uuid: resource._uuid, key: priorKey
                    });
                    const stillExists = await this.base64FieldCloudStorageClient.existsAsync(priorKey);
                    if (stillExists) {
                        recordResourceOffload(resource.resourceType, 'unchanged', { bsonBytes });
                        // True no-op: strip the inline `data` (Mongo keeps only the sidecar) and stash
                        // our key info so a later conflict reconciliation can reuse it.
                        this._stashOriginalData(requestInfo, resource._uuid, dataSegments, indices, {
                            hash, content: value, changed: false,
                            lastUpdated: priorBlobMeta.lastUpdated, rawSize: priorBlobMeta.rawSize
                        });
                        this._clearField(parent, key);
                        return;
                    }
                    // else fall through to upload — self-heal under a fresh key.
                    selfHeal = true;
                } else if (unchanged) {
                    // Unchanged with no sidecar to self-heal against — true no-op.
                    recordResourceOffload(resource.resourceType, 'unchanged', { bsonBytes });
                    this._stashOriginalData(requestInfo, resource._uuid, dataSegments, indices, { hash, changed: false });
                    return;
                }
            }
            // alwaysCreateNew (PUT/PATCH): update.js/patch.js only call when a real change is being
            // persisted, so upload unconditionally.

            const candidateMs = await this._uploadFreshLiveObjectAsync(
                resource, value, entry.dataPath, this._liveKeyHash(dataSegments, hash)
            );
            const rawSize = sizeInKiB(byteLength);
            recordResourceOffload(resource.resourceType, 'offloaded', { bsonBytes, storedBytes: byteLength });

            // Stash our key info + bytes so conflict reconciliation can reuse or re-upload without
            // copying the whole incoming resource. `previousLastUpdated` records the superseded live
            // key so the post-commit cleanup deletes it
            // A self-heal re-uploads the committed bytes: the caller did not change the data.
            this._stashOriginalData(requestInfo, resource._uuid, dataSegments, indices, {
                hash, content: value, changed: true, dataChanged: !selfHeal,
                lastUpdated: new Date(candidateMs), rawSize,
                previousLastUpdated: priorBlobMeta ? priorBlobMeta.lastUpdated : undefined
            });
            // Plain sidecar object, never a `BlobMeta`: the $merge flow uses plain objects, and the
            // class flow's `_blobMeta` setter wraps this into a `BlobMeta` itself.
            parent[blobMetaLeaf] = { hash, rawSize, lastUpdated: new Date(candidateMs) };
            this._clearField(parent, key);
        });
    }

    /**
     * Decides whether a sticky structured leaf goes to cloud storage and, if so, returns its stored
     * bytes. A leaf already in cloud storage stays there whatever its size; otherwise only a new
     * offload is subject to the flag and the BSON size gate (what MongoDB counts). Refuses a leaf a
     * read could never hydrate: a stored section is charged its size (in whole KiB, as the read
     * charges it) times the heap factor against the budget, so one over it would answer 413 forever.
     * @param {Object} params
     * @param {Object} params.resource
     * @param {string} params.key - the leaf's property name
     * @param {*} params.leafValue
     * @param {{hash?: string}|undefined} params.priorPointer - the stored `_blobMeta`
     * @param {{serialize: function(*): string}} params.codec
     * @returns {{value: (string|undefined), byteLength: number, bsonBytes: number}|null} `value` is
     *          undefined when the leaf stays inline; null when there is no leaf
     * @throws {PayloadTooLargeError} when the leaf could not be hydrated within the budget
     * @private
     */
    _storedStickyLeaf ({ resource, key, leafValue, priorPointer, codec }) {
        if (leafValue === undefined || leafValue === null) {
            return null;
        }
        const alreadyExternalized = Boolean(priorPointer && priorPointer.hash);
        const bsonBytes = BSON.calculateObjectSize({ [key]: leafValue });
        const newOffload = this.enableCompositionSectionOffload &&
            bsonBytes >= this.compositionSectionOffloadThresholdBytes;
        if (!alreadyExternalized && !newOffload) {
            return { value: undefined, byteLength: 0, bsonBytes };
        }
        const value = codec.serialize(leafValue);
        const byteLength = Buffer.byteLength(value, 'utf8');
        const chargedBytes = sizeInKiB(byteLength) * BYTES_PER_KIB * this.compositionSectionHydrateHeapFactor;
        if (chargedBytes > this.compositionSectionHydrateBudgetBytes) {
            throw new PayloadTooLargeError(new Error(
                `${resource.resourceType}.${key} is too large to store: it could not be read back within the memory limit.`
            ));
        }
        return { value, byteLength, bsonBytes };
    }

    /**
     * Upload `value`'s bytes to a fresh live key derived from the version timestamp
     * (`meta.lastUpdated`, else now), bumping the candidate ms on each `If-None-Match` collision.
     * Returns the epoch-ms it was stored under (recorded in `_blobMeta.lastUpdated`). Throws on a
     * real upload error or if no unique key is minted within the retry budget.
     * @param {Object} resource
     * @param {string} value - the base64 payload bytes
     * @param {string} dataPath - JSON-Pointer of the leaf, for error diagnostics
     * @param {string} [keyHash] - from `_liveKeyHash`; omitted for a path without an array.
     * @returns {Promise<number>} epoch-ms the object was stored under
     * @private
     */
    async _uploadFreshLiveObjectAsync (resource, value, dataPath, keyHash) {
        const normalizedStamp = this._normalizeStamp(resource.meta && resource.meta.lastUpdated);
        let candidateMs = normalizedStamp ? normalizedStamp.getTime() : Date.now();
        let liveKey = this._buildLiveKey(resource.resourceType, resource._uuid, candidateMs, keyHash);
        let uploadResponse;
        const MAX_ATTEMPTS = 5;
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
            logInfo('S3 upload', {
                source: 'Base64DataManager', resourceType: resource.resourceType,
                uuid: resource._uuid, key: liveKey
            });
            try {
                uploadResponse = await withSpanAsync('base64Data.upload', {
                    'resource.type': resource.resourceType,
                    'blob.size_kb': Math.ceil(Buffer.byteLength(value, 'utf8') / 1024),
                    'blob.key_prefix': `${resource.resourceType}_4_0_0/`
                }, async () => await this.base64FieldCloudStorageClient.uploadAsync({
                    filePath: liveKey, data: Buffer.from(value, 'utf8'), ifNoneMatch: true
                }));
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
            // For a hash key the earlier leaves of this write with the same data claimed the next
            // ms values too, so the first retry continues after the newest one.
            candidateMs = keyHash && attempt === 0
                ? Math.max(candidateMs, await this._newestLiveKeyMsAsync(resource, keyHash)) + 1
                : candidateMs + 1;
            liveKey = this._buildLiveKey(resource.resourceType, resource._uuid, candidateMs, keyHash);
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
     * Newest ms among the live keys `{Type}_4_0_0/{uuid}/{keyHash}/{ms}` of `resource`. Returns
     * -Infinity when there is none or the listing fails (the caller then just tries the next ms).
     * @param {Object} resource
     * @param {string} keyHash
     * @returns {Promise<number>}
     * @private
     */
    async _newestLiveKeyMsAsync (resource, keyHash) {
        const prefix = `${this._buildLiveFolderKey(resource.resourceType, resource._uuid)}${keyHash}/`;
        logInfo('S3 listObjects', { source: 'Base64DataManager', resourceType: resource.resourceType, uuid: resource._uuid });
        let keys;
        try {
            keys = await this.base64FieldCloudStorageClient.listObjectsAsync({ prefix });
        } catch (err) {
            logError(`Failed to list base64 live objects for ${resource.resourceType}/${resource._uuid}`, {
                err, source: 'Base64DataManager'
            });
            return -Infinity;
        }
        return keys.reduce((newest, key) => {
            const ms = this._parseLiveKeyTimestamp(key, prefix);
            return ms === null ? newest : Math.max(newest, ms);
        }, -Infinity);
    }

    /**
     * Sweep the live objects this write superseded: reads the `previousLastUpdated` stashed per leaf
     * (the `_blobMeta.lastUpdated` the resource had at this request's first read) and, if it differs
     * from the resource's post-write `_blobMeta`, deletes only keys strictly older than it — the
     * previous version and the new one are retained. Applies to any data change on an
     * already-externalized payload, including removal and the below-threshold transition. No-op when
     * nothing was stashed (unchanged data or a fresh create).
     * A key that the resulting document or the document as this request first read it references
     * is never deleted, so several attachments of one resource keep each other's objects. For a
     * path inside an array the boundary is that first read's `meta.lastUpdated`: a removed
     * attachment leaves no leaf to stash its own timestamp.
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
        const firstRead = this._readFirstRead(requestInfo, resource._uuid);
        const referencedKeys = new Set([...this._referencedLiveKeys(resource), ...(firstRead ? firstRead.keys : [])]);
        const sweptBoundaries = new Set();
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
                    const initialLastUpdated = dataSegments.includes('[]') && firstRead && firstRead.lastUpdated
                        ? firstRead.lastUpdated
                        : stashed.previousLastUpdated;
                    const initialMs = this._toEpochMs(initialLastUpdated);
                    if (sweptBoundaries.has(initialMs)) {
                        return;
                    }
                    sweptBoundaries.add(initialMs);
                    await this._sweepSupersededLiveObjectsAsync(
                        resource.resourceType, resource._uuid, initialLastUpdated,
                        currentBlobMeta ? currentBlobMeta.lastUpdated : undefined, referencedKeys
                    );
                }
            });
        }
    }

    /**
     * Live keys that `resource`'s configured leaves reference through `_blobMeta`.
     * @param {Object} resource
     * @returns {Set<string>}
     * @private
     */
    _referencedLiveKeys (resource) {
        const keys = new Set();
        for (const entry of this.resourcePaths[resource.resourceType] || []) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            this._processPathsSync(resource, dataSegments, [], ({ parent }) => {
                const blobMeta = parent[blobMetaLeaf];
                if (blobMeta && blobMeta.lastUpdated) {
                    keys.add(this._buildLiveKey(
                        resource.resourceType, resource._uuid, this._toEpochMs(blobMeta.lastUpdated),
                        this._liveKeyHash(dataSegments, blobMeta.hash)
                    ));
                }
            });
        }
        return keys;
    }

    /**
     * The GridFS file ids (`_file_id`) `resource` holds at its configured paths.
     * @param {Object} resource
     * @returns {Set<string>}
     * @private
     */
    _referencedFileIds (resource) {
        const fileIds = new Set();
        for (const entry of this.resourcePaths[resource.resourceType] || []) {
            this._processPathsSync(resource, this._parseJsonPointer(entry.dataPath), [], ({ parent }) => {
                if (parent && parent._file_id) {
                    fileIds.add(parent._file_id);
                }
            });
        }
        return fileIds;
    }

    getLiveObjectRefsOrResourceLastUpdated (resource, storedLastUpdated) {
        const refs = new Map();
        if (!resource || !this.enableBase64FieldCloudStorage) {
            return refs;
        }
        const entries = this.resourcePaths[resource.resourceType];
        if (!entries) {
            return refs;
        }
        const fallback = this._normalizeStamp(resource.meta && resource.meta.lastUpdated);
        // the deleted version's time, not the DELETE's: a later object belongs to a write racing the DELETE
        const arrayBound = storedLastUpdated ? this._normalizeStamp(storedLastUpdated) : fallback;
        for (const entry of entries) {
            const dataSegments = this._parseJsonPointer(entry.dataPath);
            const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
            const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
            this._processPathsSync(resource, dataSegments, [], ({ parent, indices }) => {
                const blobMeta = parent[blobMetaLeaf];
                const inArray = dataSegments.includes('[]');
                let lastUpdated = (blobMeta && blobMeta.lastUpdated) || (inArray ? arrayBound : fallback);
                // A write that only removes an array element starts no cleanup, so the removed
                // attachment's object can be newer than every pointer left: take the later bound.
                if (inArray && this._toEpochMs(arrayBound) > this._toEpochMs(lastUpdated)) {
                    lastUpdated = arrayBound;
                }
                if (lastUpdated) {
                    refs.set(this._substituteIndices(dataSegments, indices), lastUpdated);
                }
            });
        }
        return refs;
    }

    /**
     * Delete only the live objects THIS request uploaded for `resource` (per-leaf stash
     * `changed: true`), path-aware. Used on write failure to reclaim just-created orphans without
     * touching a leaf whose unchanged sidecar still points at a committed prior version. The key is
     * built from the stash, not from the pointer at that position: on a retry the stash follows the
     * elements of the merge result, so `resource` may hold another attachment there, or none. With
     * `currentResource` every stash entry of the uuid is read, except a key `currentResource` points
     * at: that one is committed (an earlier write of the same resource in this request, whose stash
     * entry stays). Never throws.
     * @param {Object} resource
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {Object|null} [currentResource] - the version last read for this write.
     * @returns {Promise<void>}
     */
    async deleteOwnUploadedLiveObjectsAsync (resource, requestInfo, currentResource) {
        if (!resource || !this.enableBase64FieldCloudStorage) {
            return;
        }
        const entries = this.resourcePaths[resource.resourceType];
        if (!entries) {
            return;
        }
        const held = new Set();
        for (const entry of entries) {
            this._processPathsSync(currentResource, this._parseJsonPointer(entry.blobMetaPath), [], ({ value }) => {
                if (value && value.hash) {
                    held.add(`${value.hash}|${this._toEpochMs(value.lastUpdated)}`);
                }
            });
        }
        const deleteIfOwn = async (dataSegments, stashed) => {
            if (stashed && stashed.changed && stashed.lastUpdated &&
                !held.has(`${stashed.hash}|${this._toEpochMs(stashed.lastUpdated)}`)) {
                await this._deleteExactLiveObjectAsync(
                    resource.resourceType, resource._uuid, stashed.lastUpdated,
                    this._liveKeyHash(dataSegments, stashed.hash)
                );
            }
        };
        const segmentsList = entries.map((entry) => this._parseJsonPointer(entry.dataPath));
        if (!currentResource || !requestInfo || !requestInfo.requestId) {
            for (const dataSegments of segmentsList) {
                await this._processPaths(resource, dataSegments, [], async ({ indices }) => {
                    await deleteIfOwn(dataSegments, this._readStashedOriginalData(requestInfo, resource._uuid, dataSegments, indices));
                });
            }
            return;
        }
        const prefix = `${resource._uuid}|`;
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: ORIGINAL_DATA_CACHE_NAME
        });
        for (const [key, stashed] of [...map]) {
            if (!key.startsWith(prefix)) {
                continue;
            }
            const path = key.slice(prefix.length).split('/');
            const dataSegments = segmentsList.find((segments) => segments.length === path.length &&
                segments.every((segment, i) => (segment === '[]' ? /^\d+$/.test(path[i]) : segment === path[i])));
            if (dataSegments) {
                await deleteIfOwn(dataSegments, stashed);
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
     * @param {string} [keyHash] - from `_liveKeyHash`; omitted for a path without an array.
     * @returns {Promise<void>}
     * @private
     */
    async _deleteExactLiveObjectAsync (resourceType, uuid, lastUpdated, keyHash) {
        if (!this.enableBase64FieldCloudStorage || !lastUpdated) { return; }
        const ms = this._toEpochMs(lastUpdated);
        if (!ms) { return; }
        const key = this._buildLiveKey(resourceType, uuid, ms, keyHash);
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
     *    (a fresh upload when the stash has them, else its own object if it still exists) and record
     *    the superseded key for cleanup. This is what makes a `$merge` retry re-assert the caller's
     *    `data` over a concurrent writer even though the original upload was hash-skipped.
     *  Inside an array (with `ownResource`) the element follows its own pointer as the merge carried it,
     *  so the data this request sent wins, as for inline data, also when it only resent what it read. An
     *  element whose data it did not send and whose object is gone takes the pointer of the current element
     *  with the same id (`_reconcileDivergedLeafAsync`).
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
     * @param {Object} [ownResource] - the document this request wrote, whose array positions key
     *        the stash. With it, a path inside an array follows its elements (`_followOwnElements`).
     * @param {Object} [mergedObject] - with `ownResource`: the merge of `ownResource` into `currentResource`
     *        before the internal fields are removed, so each element still has its own `_blobMeta`.
     * @param {boolean} [smartMerge] - the merge mode; false: `ownResource` replaced every element.
     * @returns {Promise<Object|null>} the resource
     *        to persist, or null.
     */
    async resolveWriteForExternalizedDataChange (mergeResult, currentResource, requestInfo, forceWriteFactory, ownResource, mergedObject, smartMerge) {
        // With the global flag off nothing is uploaded, but a pointer inside an array still has to
        // follow its element, as in reconcileLeavesAsync.
        if (!this.enableBase64FieldCloudStorage && !ownResource) {
            return mergeResult;
        }
        const entries = this.resourcePaths[currentResource.resourceType];
        if (!entries) {
            return mergeResult;
        }
        const inArray = (entry) => !!ownResource && this._parseJsonPointer(entry.dataPath).includes('[]');
        // Leaves where this request's data diverges (by hash) from the current version must win.
        // With the global flag off pointers only follow their elements: no S3 call, no re-upload.
        const diverged = this.enableBase64FieldCloudStorage
            ? this._collectDivergedLeaves(entries.filter((entry) => !inArray(entry)), currentResource, requestInfo)
            : [];
        const followed = entries.filter(inArray);
        const result = mergeResult || (followed.length > 0 ? forceWriteFactory(currentResource) : null);
        let moved = false;
        for (const entry of followed) {
            const own = this._followOwnElements(result, mergedObject, ownResource, currentResource, entry, requestInfo, smartMerge);
            moved = moved || own.moved;
            if (this.enableBase64FieldCloudStorage) {
                diverged.push(...own.diverged);
            }
        }

        if (!mergeResult) {
            if (diverged.length === 0 && !moved) {
                return null; // no field diff and data matches the current version → true no-op
            }
            mergeResult = result || forceWriteFactory(currentResource); // force this request's write through
        }
        for (const leaf of diverged) {
            await this._reconcileDivergedLeafAsync(mergeResult, leaf, requestInfo, currentResource);
        }
        return mergeResult;
    }

    /**
     * A copy of the document this request wrote, for `resolveWriteForExternalizedDataChange` on a
     * retry: the merge appends elements of `resourceToMerge` as they are and then removes their
     * `_blobMeta`. Null when no configured path of the type is inside an array, or when neither
     * document has a pointer inside an array and neither has inline data inside an array while the
     * other has a GridFS file there (such a write retries as before). Also with the global flag
     * off: the pointers inside an array still follow their elements.
     * @param {Object} resource
     * @param {Object} [currentResource] - the version being written over.
     * @returns {Object|null}
     */
    snapshotOwnDocument (resource, currentResource) {
        if (!resource) {
            return null;
        }
        const entries = this.resourcePaths[resource.resourceType] || [];
        if (!entries.some((entry) => this._parseJsonPointer(entry.dataPath).includes('[]'))) {
            return null;
        }
        if (!this.hasPointerInArray(resource) && !(currentResource && this.hasPointerInArray(currentResource)) &&
            !this._mixesInlineDataAndFile(resource, currentResource)) {
            return null;
        }
        return deepcopy(resource);
    }

    /**
     * Whether this request's inline data meets a stored GridFS file inside an array, or this
     * request's GridFS upload meets stored inline data: merged as before, the element would hold
     * both, and reads serve them concatenated.
     * @param {Object} resource
     * @param {Object} [currentResource]
     * @returns {boolean}
     */
    _mixesInlineDataAndFile (resource, currentResource) {
        if (!currentResource) {
            return false;
        }
        const storageOf = (doc) => {
            const storage = { data: false, fileIds: new Set() };
            for (const entry of this.resourcePaths[doc.resourceType] || []) {
                const dataSegments = this._parseJsonPointer(entry.dataPath);
                if (!dataSegments.includes('[]')) {
                    continue;
                }
                const leafKey = dataSegments[dataSegments.length - 1];
                this._processPathsSync(doc, dataSegments, [], ({ parent }) => {
                    storage.data = storage.data || (!!parent && parent[leafKey] !== undefined);
                    if (parent && parent._file_id) {
                        storage.fileIds.add(parent._file_id);
                    }
                });
            }
            return storage;
        };
        const own = storageOf(resource);
        const stored = storageOf(currentResource);
        return (own.data && stored.fileIds.size > 0) ||
            (stored.data && [...own.fileIds].some((fileId) => !stored.fileIds.has(fileId)));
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
                if (!stashed || !stashed.hash) {
                    return; // this leaf wasn't externalized by this request — nothing to reconcile
                }
                const currentBlobMeta = currentParent ? currentParent[blobMetaLeaf] : undefined;
                const currentHash = currentBlobMeta ? currentBlobMeta.hash : undefined;
                if (stashed.hash !== currentHash) {
                    diverged.push({
                        dataSegments, blobMetaLeaf, indices,
                        incomingHash: stashed.hash,
                        incomingLastUpdated: stashed.lastUpdated,
                        incomingRawSize: stashed.rawSize,
                        previousBlobMeta: currentBlobMeta,
                        initialLastUpdated: stashed.previousLastUpdated || (stashed.changed ? undefined : stashed.lastUpdated)
                    });
                }
            });
        }
        return diverged;
    }

    /**
     * For `resolveWriteForExternalizedDataChange` inside an array: the merge diff never sees
     * `_blobMeta`, so each position of `result` keeps the pointer the re-read version has at that
     * position, and the stash is keyed by the positions of `ownResource`. Each position of `result`
     * gets the pointer of the same position of `mergedObject`, which the merge carried with its
     * element; the element of `ownResource` with that pointer gives its stash. An element merged
     * by `id` from both sides can hold `data` from one side and `_blobMeta` from the other: the
     * side of `ownResource` wins, and when that cannot be told the element gets no pointer.
     * @param {Object} result - mutated in place.
     * @param {Object} mergedObject - the merge before the internal fields are removed, same positions as `result`.
     * @param {Object} ownResource - the document this request wrote.
     * @param {Object} currentResource - the version being written over.
     * @param {{dataPath: string, blobMetaPath: string}} entry
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {boolean} [smartMerge] - the merge mode; false: `ownResource` replaced every element.
     * @returns {{moved: boolean, diverged: Object[]}} `moved`: a pointer of `result` changed;
     *        `diverged`: leaves whose pointer `currentResource` does not hold, as `_collectDivergedLeaves` returns them.
     * @private
     */
    _followOwnElements (result, mergedObject, ownResource, currentResource, entry, requestInfo, smartMerge) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
        const leafKey = dataSegments[dataSegments.length - 1];
        const lastArray = dataSegments.lastIndexOf('[]');
        // `_parentAt` stops one segment short, so these reach the array element itself
        const elementSegments = dataSegments.slice(0, lastArray + 2);
        const uuid = ownResource._uuid;
        const samePointer = (a, b) => (!a && !b) || (!!a && !!b && a.hash === b.hash &&
            this._toEpochMs(a.lastUpdated) === this._toEpochMs(b.lastUpdated));
        const pointerOf = (parent) => (parent && parent[blobMetaLeaf] && parent[blobMetaLeaf].hash ? parent[blobMetaLeaf] : undefined);
        const own = [];
        this._processPathsSync(ownResource, dataSegments, [], ({ parent, indices }) => {
            own.push({
                indices,
                blobMeta: pointerOf(parent),
                hasData: !!parent && parent[leafKey] !== undefined,
                id: (this._parentAt(ownResource, elementSegments, indices) || {}).id,
                originalData: this._readStashedOriginalData(requestInfo, uuid, dataSegments, indices),
                currentData: this._readCurrentData(requestInfo, uuid, dataSegments, indices)
            });
        });
        for (const { indices } of own) {
            this._stashOriginalData(requestInfo, uuid, dataSegments, indices, undefined);
            this._stashCurrentData(requestInfo, uuid, dataSegments, indices, undefined);
        }
        const storedPointers = [];
        const storedFileIds = new Set();
        const storedFileIdById = new Map();
        const storedIds = new Set();
        const storedPairs = new Set();
        const pairOf = (fileId, pointer) => `${fileId}|${pointer.hash}|${this._toEpochMs(pointer.lastUpdated)}`;
        this._processPathsSync(currentResource, dataSegments, [], ({ parent, indices }) => {
            const pointer = pointerOf(parent);
            if (pointer) {
                storedPointers.push(pointer);
            }
            const fileId = parent && parent._file_id;
            const id = (this._parentAt(currentResource, elementSegments, indices) || {}).id;
            if (id !== undefined) {
                storedIds.add(id);
            }
            if (fileId) {
                storedFileIds.add(fileId);
                if (pointer) {
                    storedPairs.add(pairOf(fileId, pointer));
                }
                if (id !== undefined) {
                    storedFileIdById.set(id, fileId);
                }
            }
        });
        // The diff skips `_file_id` too, so it follows its element here: a file the current version
        // holds, or one the version this request first read did not hold (this request's own
        // upload); else, a file this request read, the current file of the element with the same id
        // (a concurrent change wins, also when it has none), and without an id the file read when
        // this request replaced every element (it sent that element again), else none. None when the
        // merged element has none. Next to a pointer only a file the current version holds next to
        // the same pointer, and none next to this request's own inline data: any other would shadow
        // them on read.
        const readFileIds = (this._readFirstRead(requestInfo, uuid) || {}).fileIds;
        if (readFileIds) {
            // the next retry must not take a file of this version for this request's own upload
            storedFileIds.forEach((fileId) => readFileIds.add(fileId));
        }
        const isOwnUpload = (fileId) => !!fileId && !storedFileIds.has(fileId) && !!readFileIds && !readFileIds.has(fileId);
        const fileIdOf = (mergedParent, element) => {
            const fileId = mergedParent ? mergedParent._file_id : undefined;
            if (!fileId || storedFileIds.has(fileId) || isOwnUpload(fileId)) {
                return fileId;
            }
            // without an id nothing tells which element now holds it: a full replace keeps the bytes
            // it sent, a merge gets no file rather than old bytes
            if (element.id === undefined) {
                return smartMerge === false ? fileId : undefined;
            }
            return storedIds.has(element.id) ? storedFileIdById.get(element.id) : fileId;
        };
        let moved = false;
        const diverged = [];
        this._processPathsSync(result, dataSegments, [], ({ parent, indices }) => {
            const mergedParent = mergedObject ? this._parentAt(mergedObject, dataSegments, indices) : undefined;
            let blobMeta = pointerOf(mergedParent);
            if (blobMeta && (mergedParent[leafKey] !== undefined || isOwnUpload(mergedParent._file_id))) {
                const element = this._parentAt(mergedObject, elementSegments, indices) || {};
                const sameId = element.id !== undefined ? own.find((candidate) => candidate.id === element.id) : undefined;
                if (!sameId || !samePointer(sameId.blobMeta, blobMeta)) {
                    blobMeta = undefined; // this request's inline data or GridFS upload, or a side that cannot be told
                }
            }
            // A stored pointer with the hash of this request's own upload for the element with the
            // same id (any element, without an id) gives way to that upload: the bytes are the same,
            // and the stored object may be the missing one a self-heal replaced.
            if (blobMeta && storedPointers.some((pointer) => samePointer(pointer, blobMeta))) {
                const element = this._parentAt(mergedObject, elementSegments, indices) || {};
                const upload = own.find((candidate) => (element.id === undefined || candidate.id === element.id) &&
                    candidate.originalData && candidate.originalData.changed &&
                    candidate.blobMeta && candidate.blobMeta.hash === blobMeta.hash &&
                    !samePointer(candidate.blobMeta, blobMeta));
                if (upload) {
                    blobMeta = upload.blobMeta;
                }
            }
            moved = moved || !samePointer(blobMeta, pointerOf(parent));
            const mergedElement = this._parentAt(mergedObject, elementSegments, indices) || {};
            const mergedFileId = fileIdOf(mergedParent, mergedElement);
            const ownData = !blobMeta && mergedElement.id !== undefined &&
                own.some((candidate) => candidate.id === mergedElement.id && candidate.hasData);
            const fileId = (blobMeta ? !storedPairs.has(pairOf(mergedFileId, blobMeta)) : ownData) ? undefined : mergedFileId;
            if (parent && parent._file_id !== fileId) {
                if (fileId) {
                    parent._file_id = fileId;
                } else {
                    this._clearField(parent, '_file_id');
                }
                moved = true;
            }
            if (!blobMeta && parent && isOwnUpload(fileId) && parent[leafKey] !== undefined) {
                this._clearField(parent, leafKey); // stored inline data that this request's upload replaced
                moved = true;
            }
            if (!blobMeta) {
                this._clearField(parent, blobMetaLeaf);
                return;
            }
            parent[blobMetaLeaf] = { ...blobMeta };
            moved = moved || parent[leafKey] !== undefined;
            this._clearField(parent, leafKey);
            const mine = own.find((candidate) => samePointer(candidate.blobMeta, blobMeta));
            if (!mine) {
                return;
            }
            const stashed = mine.originalData;
            this._stashOriginalData(requestInfo, uuid, dataSegments, indices, stashed || undefined);
            this._stashCurrentData(requestInfo, uuid, dataSegments, indices, mine.currentData || undefined);
            if (stashed && stashed.hash && !storedPointers.some((pointer) => samePointer(pointer, blobMeta))) {
                const ownPointer = blobMeta.hash === stashed.hash ? blobMeta : {};
                diverged.push({
                    dataSegments, blobMetaLeaf, indices,
                    incomingHash: stashed.hash,
                    incomingLastUpdated: stashed.lastUpdated || ownPointer.lastUpdated,
                    incomingRawSize: stashed.rawSize || ownPointer.rawSize,
                    previousBlobMeta: undefined,
                    initialLastUpdated: stashed.previousLastUpdated || (stashed.changed ? undefined : stashed.lastUpdated)
                });
            }
        });
        return { moved, diverged };
    }

    /**
     * Point one diverged leaf at a live object holding THIS request's bytes: a fresh upload when the
     * stash has them, else its own live object if it still exists. Sets the sidecar, strips inline
     * `data`, and re-stashes {bytes, key, superseded key} for the history write and cleanup.
     * @private
     */
    async _reconcileDivergedLeafAsync (docToWrite, leaf, requestInfo, currentResource) {
        const { dataSegments, blobMetaLeaf, indices, incomingHash, incomingLastUpdated, incomingRawSize, previousBlobMeta, initialLastUpdated } = leaf;
        const targetParent = this._parentAt(docToWrite, dataSegments, indices);
        if (!targetParent) {
            return;
        }
        const previousLastUpdated = initialLastUpdated || (previousBlobMeta ? previousBlobMeta.lastUpdated : undefined);
        // Bytes (for the re-upload and the history write) come from the stash — originalData for a
        // changed leaf, else the currentData captured at RETRIEVE.
        const bytes = this._readRequestContent(requestInfo, docToWrite._uuid, dataSegments, indices);
        const previous = this._readStashedOriginalData(requestInfo, docToWrite._uuid, dataSegments, indices);

        // With the bytes at hand upload a fresh object: a concurrent supersede may delete the
        // reused key after any check, and a key newer than every committed version is outside
        // its sweep. Without them reuse this request's own live object if it still exists.
        let lastUpdatedMs;
        let rawSize = incomingRawSize;
        const keyHash = this._liveKeyHash(dataSegments, incomingHash);
        // Data this request only resent and has no bytes for: its own object may be deleted by a
        // concurrent writer after any check, so the element follows the current one instead.
        if (!bytes && previous && !(previous.dataChanged ?? previous.changed) &&
            this._followCurrentElement(docToWrite, leaf, requestInfo, currentResource)) {
            return;
        }
        if (incomingLastUpdated && !bytes) {
            const incomingMs = this._toEpochMs(incomingLastUpdated);
            const incomingKey = this._buildLiveKey(docToWrite.resourceType, docToWrite._uuid, incomingMs, keyHash);
            logInfo('S3 exists', {
                source: 'Base64DataManager', resourceType: docToWrite.resourceType,
                uuid: docToWrite._uuid, key: incomingKey
            });
            if (await this.base64FieldCloudStorageClient.existsAsync(incomingKey)) {
                lastUpdatedMs = incomingMs;
            }
        }
        if (lastUpdatedMs === undefined) {
            if (!bytes) {
                throw new RethrownError({
                    message: `Cannot reconcile externalized data for ${docToWrite.resourceType}/${docToWrite.id}: bytes unavailable to re-upload`,
                    error: new Error('MissingBase64Bytes'), source: 'Base64DataManager',
                    args: { resourceType: docToWrite.resourceType, resourceId: docToWrite.id }
                });
            }
            lastUpdatedMs = await this._uploadFreshLiveObjectAsync(
                docToWrite, bytes, this._substituteIndices(dataSegments, indices), keyHash
            );
            rawSize = sizeInKiB(Buffer.byteLength(bytes, 'utf8'));
            // this request's own earlier upload, unless a version it committed before (an earlier batch) holds it
            const previousKeyHash = previous && this._liveKeyHash(dataSegments, previous.hash);
            if (previous && previous.changed && previous.lastUpdated && this._toEpochMs(previous.lastUpdated) !== lastUpdatedMs &&
                !this._referencedLiveKeys(currentResource).has(this._buildLiveKey(
                    docToWrite.resourceType, docToWrite._uuid, this._toEpochMs(previous.lastUpdated), previousKeyHash
                ))) {
                await this._deleteExactLiveObjectAsync(
                    docToWrite.resourceType, docToWrite._uuid, previous.lastUpdated, previousKeyHash
                );
            }
        }

        // Plain sidecar object (see `_processEntry`).
        targetParent[blobMetaLeaf] = { hash: incomingHash, rawSize, lastUpdated: new Date(lastUpdatedMs) };
        this._clearField(targetParent, dataSegments[dataSegments.length - 1]);
        // Re-stash: bytes for the history write, the new key, and the superseded key for cleanup.
        // Without bytes the reused object is this request's unchanged one: the history copy is refreshed.
        // `changed` now means this request uploaded the object; `dataChanged` keeps whether the
        // caller changed the data, for the next retry.
        this._stashOriginalData(requestInfo, docToWrite._uuid, dataSegments, indices, {
            hash: incomingHash, content: bytes || undefined, changed: !!bytes,
            dataChanged: previous ? (previous.dataChanged ?? previous.changed) : !!bytes,
            lastUpdated: new Date(lastUpdatedMs), rawSize, previousLastUpdated
        });
    }

    /**
     * Last resort for an array element whose data this request did not change: its own object is gone
     * and it holds no bytes to upload again. The element takes the pointer of the current element with
     * the same id, or none without an id. False, nothing done: outside an array, or no current element
     * with this id.
     * @param {Object} docToWrite
     * @param {Object} leaf - as `_collectDivergedLeaves` returns it.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {Object} currentResource
     * @returns {boolean}
     * @private
     */
    _followCurrentElement (docToWrite, leaf, requestInfo, currentResource) {
        const { dataSegments, blobMetaLeaf, indices } = leaf;
        if (indices.length === 0) {
            return false;
        }
        const elementSegments = dataSegments.slice(0, dataSegments.lastIndexOf('[]') + 2);
        const targetParent = this._parentAt(docToWrite, dataSegments, indices);
        const id = (this._parentAt(docToWrite, elementSegments, indices) || {}).id;
        let pointer;
        if (id !== undefined) {
            this._processPathsSync(currentResource, dataSegments, [], ({ parent, indices: at }) => {
                const element = this._parentAt(currentResource, elementSegments, at) || {};
                if (element.id === id && parent && parent[blobMetaLeaf] && parent[blobMetaLeaf].hash) {
                    pointer = parent[blobMetaLeaf];
                }
            });
        }
        if (id !== undefined && !pointer) {
            return false; // the element is gone from the current version: it comes back with its own object
        }
        if (pointer) {
            targetParent[blobMetaLeaf] = { ...pointer };
        } else {
            this._clearField(targetParent, blobMetaLeaf);
        }
        this._stashOriginalData(requestInfo, docToWrite._uuid, dataSegments, indices, undefined);
        this._stashCurrentData(requestInfo, docToWrite._uuid, dataSegments, indices, undefined);
        return true;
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
    async _processRetrieveEntry (resource, entry, requestInfo, historyRead = false, hydrateBudget = undefined) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];
        const codec = codecFor(resource.resourceType, entry.dataPath);
        if (codec.kind === 'json') {
            return await this._processRetrieveJsonEntry(
                resource, entry, requestInfo, historyRead, hydrateBudget, codec
            );
        }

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
                        : this._buildLiveKey(
                            resource.resourceType, resource._uuid, this._toEpochMs(blobMeta.lastUpdated),
                            this._liveKeyHash(dataSegments, blobMeta.hash)
                        );
                    const client = historyRead
                        ? this.historyResourceCloudStorageClient
                        : this.base64FieldCloudStorageClient;
                    let downloaded;
                    logInfo('S3 download', {
                        source: 'Base64DataManager', resourceType: resource.resourceType,
                        uuid: resource._uuid, key: s3Key
                    });
                    try {
                        downloaded = await client.downloadAsync(s3Key);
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
                        recordResourceHydrateProblem('missing', resource.resourceType);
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
     * RETRIEVE for a leaf that holds a structure (`Composition.section`). The cloud storage copy is
     * the source of truth: it replaces any inline value found beside the sidecar. A resource is never
     * returned without the leaf: a missing object fails the request with a 500, a download failure or
     * timeout with a retryable 503, and a request over its hydrate budget with a 413.
     * @param {Object} resource - mutated in place.
     * @param {{dataPath: string, blobMetaPath: string}} entry
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} [requestInfo]
     * @param {boolean} historyRead
     * @param {HydrateBudget} [hydrateBudget]
     * @param {{deserialize: function(string): *}} codec
     * @returns {Promise<void>}
     * @private
     */
    async _processRetrieveJsonEntry (resource, entry, requestInfo, historyRead, hydrateBudget, codec) {
        const dataSegments = this._parseJsonPointer(entry.dataPath);
        const blobMetaSegments = this._parseJsonPointer(entry.blobMetaPath);
        const blobMetaLeaf = blobMetaSegments[blobMetaSegments.length - 1];

        await this._processPaths(resource, dataSegments, [], async ({ parent, key, indices }) => {
            const blobMeta = parent[blobMetaLeaf];
            if (!blobMeta || !blobMeta.hash) {
                return;
            }
            const cached = historyRead
                ? null
                : this._readRequestContent(requestInfo, resource._uuid, dataSegments, indices);
            let content = cached;
            if (!content) {
                if (Array.isArray(parent[key]) && parent[key].length > 0) {
                    // the state "inline value beside a sidecar" is not supposed to exist
                    recordResourceHydrateProblem('inline_shadow', resource.resourceType);
                    logError('Inline value found beside an externalized pointer; the cloud storage copy wins', {
                        source: 'Base64DataManager', resourceType: resource.resourceType,
                        uuid: resource._uuid, dataPath: entry.dataPath
                    });
                }
                try {
                    (hydrateBudget || this.requestHydrateBudget(requestInfo)).charge((blobMeta.rawSize || 0) * BYTES_PER_KIB);
                } catch (budgetError) {
                    recordResourceHydrateProblem('budget_exceeded', resource.resourceType);
                    throw budgetError;
                }
                const s3Key = historyRead
                    ? this._buildHistoryKey(resource.resourceType, resource._uuid, blobMeta.hash)
                    : this._buildLiveKey(
                        resource.resourceType, resource._uuid, this._toEpochMs(blobMeta.lastUpdated),
                        this._liveKeyHash(dataSegments, blobMeta.hash)
                    );
                const client = historyRead
                    ? this.historyResourceCloudStorageClient
                    : this.base64FieldCloudStorageClient;
                logInfo('S3 download', {
                    source: 'Base64DataManager', resourceType: resource.resourceType,
                    uuid: resource._uuid, key: s3Key
                });
                let downloaded;
                const fetchStart = process.hrtime.bigint();
                try {
                    downloaded = await withSpanAsync('base64Data.download', {
                        'resource.type': resource.resourceType,
                        'blob.size_kb': blobMeta.rawSize || 0,
                        'blob.key_prefix': `${resource.resourceType}_4_0_0/`
                    }, async () => await client.downloadAsync(s3Key));
                } catch (err) {
                    recordResourceHydrateProblem('failed', resource.resourceType);
                    logError(`Failed to download externalized ${entry.dataPath} for ${resource.resourceType}/${resource.id}`, {
                        source: 'Base64DataManager', error: err.message, args: { key: s3Key }
                    });
                    throw new ServiceUnavailableError(
                        'The resource could not be read right now. Please retry.', { cause: err }
                    );
                }
                recordResourceHydrateDuration(
                    resource.resourceType, 's3_fetch', Number(process.hrtime.bigint() - fetchStart) / 1e9
                );
                if (downloaded === null || downloaded === undefined) {
                    recordResourceHydrateProblem('missing', resource.resourceType);
                    logError(`Externalized ${entry.dataPath} is missing in cloud storage for ${resource.resourceType}/${resource.id}`, {
                        source: 'Base64DataManager', args: { key: s3Key, dataPath: entry.dataPath }
                    });
                    throw new ServerError('The resource could not be read.', {
                        statusCode: 500,
                        issue: [{ severity: 'error', code: 'exception', details: { text: 'The resource could not be read.' } }]
                    });
                }
                content = downloaded;
            }
            const parseStart = process.hrtime.bigint();
            try {
                parent[key] = codec.deserialize(content);
            } catch (e) {
                logError('The stored content of an externalized leaf could not be parsed', {
                    source: 'Base64DataManager', resourceType: resource.resourceType,
                    uuid: resource._uuid, dataPath: entry.dataPath, error: e.message
                });
                throw new ServerError('The resource could not be read.', {
                    statusCode: 500,
                    issue: [{ severity: 'error', code: 'exception', details: { text: 'The resource could not be read.' } }]
                });
            }
            recordResourceHydrateDuration(
                resource.resourceType, 'parse', Number(process.hrtime.bigint() - parseStart) / 1e9
            );
            if (!historyRead) {
                this._stashCurrentData(requestInfo, resource._uuid, dataSegments, indices, {
                    content, hash: blobMeta.hash
                });
            }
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
     * @param {boolean} [externalizeInline] - false when the resource type is not enabled: a leaf
     *        that was never externalized stays inline, whatever its size.
     * @returns {Promise<void>}
     * @private
     */
    async _processDeleteEntry (resource, entry, externalizeInline = true) {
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
                    const liveKey = this._buildLiveKey(
                        resource.resourceType, resource._uuid, this._toEpochMs(blobMeta.lastUpdated),
                        this._liveKeyHash(dataSegments, blobMeta.hash)
                    );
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
            // the feature was disabled when this version was written.
            if (!externalizeInline) {
                return;
            }
            const byteLength = typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0;
            if (byteLength <= thresholdBytes) {
                return; // stays inline — unchanged from today's behavior
            }
            const hash = await computeContentHashAsync(value);
            await this._ensureHistoryObjectAsync(resource, entry, hash, async () => value);
            const rawSize = sizeInKiB(byteLength);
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
     * `{Type}_4_0_0/{uuid}/{ms}`, or `{Type}_4_0_0/{uuid}/{hash}/{ms}` for a leaf inside an array
     * (see `_liveKeyHash`).
     * @param {string} resourceType - e.g. "Binary".
     * @param {string} uuid - the resource `_uuid`.
     * @param {number} lastUpdatedMs - the content stamp (ms-since-epoch) this object was created under.
     * @param {string} [keyHash] - from `_liveKeyHash`; omitted for a path without an array.
     * @returns {string} the live-bucket object key.
     * @private
     */
    _buildLiveKey (resourceType, uuid, lastUpdatedMs, keyHash) {
        return keyHash
            ? `${resourceType}_4_0_0/${uuid}/${keyHash}/${lastUpdatedMs}`
            : `${resourceType}_4_0_0/${uuid}/${lastUpdatedMs}`;
    }

    /**
     * The hash segment of a leaf's live key: the content hash for a configured path inside an
     * array (several attachments of one resource never share a key prefix, whatever their array
     * index), none for a path without one (Binary keeps `{uuid}/{ms}`).
     * @param {string[]} dataSegments - the configured path pattern, with "[]" (not a resolved path).
     * @param {string|undefined} hash - the leaf's content hash.
     * @returns {string|undefined}
     * @private
     */
    _liveKeyHash (dataSegments, hash) {
        return dataSegments.includes('[]') ? hash : undefined;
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
        return `${resourceType}_4_0_0/${uuid}/`;
    }

    /**
     * Parse the trailing timestamp segment off a live-bucket key listed under a folder prefix:
     * `{ms}`, or `{hash}/{ms}` with a base64url content hash (see `_buildLiveKey`).
     * Returns null for anything else after the prefix — defends against a foreign key ever
     * landing under the same prefix; such a key is never deleted.
     * @param {string} key - a full object key returned by `listObjectsAsync`.
     * @param {string} prefix - the folder prefix (from `_buildLiveFolderKey`) this key was listed under.
     * @returns {number|null}
     * @private
     */
    _parseLiveKeyTimestamp (key, prefix) {
        if (!key.startsWith(prefix)) {
            return null;
        }
        const match = /^(?:[A-Za-z0-9_-]+\/)?(\d+)$/.exec(key.slice(prefix.length));
        if (!match) {
            return null;
        }
        const ms = parseInt(match[1], 10);
        return Number.isSafeInteger(ms) ? ms : null;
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
        const entries = this.resourcePaths[historyEntry.resource.resourceType];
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
        map.set(this._stashKey(uuid, dataSegments, indices), value);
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
     * Record `resource` (the stored document a write reads) the first time this request reads it:
     * its live keys and `meta.lastUpdated`. Later reads of the same resource in this request (a
     * retry re-reading a newer version, the response) keep the first record; only the GridFS file
     * ids of every merge add up. No-op without a requestId.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {Object} resource
     * @param {boolean} [withFileIds] - also add its GridFS file ids, on every merge: each stored
     *        document a merge reads still holds them (a read replaces them with the data).
     * @returns {void}
     * @private
     */
    _stashFirstRead (requestInfo, resource, withFileIds = false) {
        if (!requestInfo || !requestInfo.requestId || !resource._uuid) {
            return;
        }
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: FIRST_READ_CACHE_NAME
        });
        if (!map.has(resource._uuid)) {
            map.set(resource._uuid, {
                lastUpdated: resource.meta && resource.meta.lastUpdated,
                keys: this._referencedLiveKeys(resource)
            });
        }
        const record = map.get(resource._uuid);
        if (withFileIds) {
            // a file an earlier write of this request committed is never taken for its own upload
            record.fileIds = record.fileIds || new Set();
            this._referencedFileIds(resource).forEach((fileId) => record.fileIds.add(fileId));
        }
    }

    /**
     * Read the first-read record of a resource. Null on miss or without a requestId.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {string} uuid
     * @returns {{lastUpdated: Date|string|undefined, keys: Set<string>, fileIds?: Set<string>}|null}
     * @private
     */
    _readFirstRead (requestInfo, uuid) {
        if (!requestInfo || !requestInfo.requestId) {
            return null;
        }
        const map = this.requestSpecificCache.getMap({
            requestId: requestInfo.requestId,
            name: FIRST_READ_CACHE_NAME
        });
        return map.get(uuid) || null;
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
