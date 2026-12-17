const deepcopy = require('deepcopy');
const httpContext = require('express-http-context');
const { assertTypeEquals } = require('../utils/assertType');
const { RETRIEVE } = require('../constants').GRIDFS;
const { SKIP_ACCESS_LOG_BODY } = require('../constants');
const { ConfigManager } = require('../utils/configManager');
const { logInfo, logWarn, logError } = require('../operations/common/logging');
const metrics = require('../utils/metrics');
const { AttachmentScanError, ATTACHMENT_SCAN_CODES } = require('./attachmentScanError');
const { ConcurrencyLimiter } = require('./concurrencyLimiter');
const { collectLeavesAsync, listLeaves, decodeLeaf, SCANNED_RESOURCE_TYPES } = require('./attachmentLeafCollector');

/** How attachment scanning is configured to run. */
const ScanMode = Object.freeze({ OFF: 'off', SHADOW: 'shadow', ENFORCE: 'enforce' });

/** What a scan, or the decision not to scan, came to. */
const ScanOutcome = Object.freeze({
    CLEAN: 'clean',
    INVALID: 'invalid',
    UNAVAILABLE: 'unavailable',
    TOO_LARGE: 'too_large',
    TIMEOUT: 'timeout',
    DROPPED: 'dropped',
    SKIPPED: 'skipped',
    NOT_APPLICABLE: 'not_applicable'
});

/** The only outcome that lets a write go on. A write that is not scanned never reaches a verdict. */
const ACCEPTED_OUTCOMES = Object.freeze([ScanOutcome.CLEAN]);

/** A scan id the scanner returned is logged only when it looks like an id. */
const SAFE_SCAN_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Shadow scans that may wait at once, as a multiple of the scans that may run at once. */
const SHADOW_PENDING_FACTOR = 2;

/**
 * Callers with no identity at all share this fairness key, so together they get one per-user
 * share of the scan slots instead of none.
 */
const UNIDENTIFIED_CALLER_KEY = 'unidentified-caller';

/**
 * Peak memory of one scan as a multiple of the decoded size: the base64 text, the whitespace-stripped
 * copy, the padded copy and the decoded buffer can be alive together.
 */
const SCAN_MEMORY_FACTOR = 4;

/**
 * Decides whether a write has to be scanned and has the scanner clear its attachment bytes before
 * anything is stored. In `enforce` mode a result other than clean throws an AttachmentScanError; in
 * `shadow` mode the scan runs in the background after the write, never rejects and is only counted.
 */
class AttachmentScanManager {
    /**
     * @param {Object} params
     * @param {ConfigManager} params.configManager
     * @param {{scanAsync: function(Object): Promise<Object>}} params.attachmentScanner
     * @param {import('../dataLayer/databaseAttachmentManager').DatabaseAttachmentManager} [params.databaseAttachmentManager]
     *        reads a stored attachment back from GridFS so unchanged bytes are not scanned again;
     *        without it such bytes are scanned
     */
    constructor ({ configManager, attachmentScanner, databaseAttachmentManager = null }) {
        assertTypeEquals(configManager, ConfigManager);
        this.attachmentScanner = attachmentScanner;
        this.databaseAttachmentManager = databaseAttachmentManager;
        this.pendingShadowScans = 0;
        this.pendingShadowBytes = 0;
        // An invalid value is only an error when scanning is on, so a deployment that leaves the
        // feature off never needs a scanner setting.
        const mode = configManager.attachmentScanMode;
        /** @type {Readonly<Object>|null} */
        this.config = mode === ScanMode.OFF ? null : configManager.attachmentScanConfig;
        this.mode = this.config ? this.config.mode : ScanMode.OFF;
        const scope = this.config ? this.config.scope : configManager.attachmentScanScope;
        // Reading stored attachments back from GridFS (to skip unchanged bytes) holds their bytes in memory;
        // bound how many of those reads run at once, in total and per caller, like the scans themselves.
        this.hydrationLimiter = this.config
            ? new ConcurrencyLimiter({
                max: this.config.maxConcurrent,
                maxPerKey: Math.min(this.config.maxConcurrentPerUser, this.config.maxConcurrent),
                maxQueued: this.config.maxQueued,
                maxQueuedPerKey: Math.min(this.config.maxQueuedPerUser, this.config.maxQueued)
            })
            : null;
        metrics.setAttachmentScanMode({ mode: this.mode, scope });
        logInfo('Attachment scanning configured', {
            mode: this.mode,
            scope,
            scannerHost: this.config ? new URL(this.config.url).host : undefined,
            modeSetExplicitly: process.env.ATTACHMENT_SCAN_MODE !== undefined,
            // sizing aid: the most memory scans can hold at once, from the configured caps
            worstCaseScanMemoryBytes: this.config
                ? this.config.maxConcurrent * this.config.maxResourceBytes * SCAN_MEMORY_FACTOR
                : undefined
        });
    }

    /**
     * Scans the inline attachment bytes of a resource that is about to be written.
     * @param {Object} params
     * @param {Object} params.resource the incoming resource
     * @param {Object} [params.storedResource] the stored version, so unchanged bytes are not rescanned
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} params.requestInfo
     * @returns {Promise<void>}
     * @throws {AttachmentScanError} in enforce mode when an attachment is not cleared
     */
    async scanAsync ({ resource, storedResource, requestInfo }) {
        if (!this._applies({ resource, requestInfo })) {
            return;
        }
        if (requestInfo?.skipAttachmentScan === true) {
            // an internal job with no caller token to forward: said so on the request, and counted
            logWarn('Attachment scan skipped: the write is marked as an internal job without a caller token', {
                requestId: requestInfo.requestId
            });
            metrics.recordAttachmentScan({
                outcome: ScanOutcome.SKIPPED, mode: this.mode, resourceType: resource.resourceType, durationMs: 0, bytes: 0
            });
            return;
        }
        if (this.mode === ScanMode.SHADOW) {
            this._startShadowScan({ resource, storedResource, requestInfo });
            return;
        }
        // one time budget covers reading the stored attachments back and the scans
        const started = Date.now();
        const leaves = await this._collectOrFailClosedAsync({ resource, storedResource, requestInfo });
        if (leaves.length === 0) {
            return;
        }
        const result = await this._scanLeavesAsync({
            leaves, context: this._contextFor({ resource, requestInfo }), started
        });
        if (!ACCEPTED_OUTCOMES.includes(result.outcome)) {
            const error = AttachmentScanError.fromOutcome(result.outcome, { retryAfterSeconds: result.retryAfterSeconds });
            metrics.recordAttachmentScanRejected(error.issue[0].details.coding[0].code);
            // The rejected request carries the attachment bytes; do not keep them in the access log.
            httpContext.set(SKIP_ACCESS_LOG_BODY, true);
            throw error;
        }
    }

    /**
     * Collects the leaves for an enforce scan. Reading the stored version can fail (for example a
     * missing GridFS file); that is a scan that could not be done, so it is counted and fails closed
     * with SCANNER_UNAVAILABLE instead of surfacing as a raw 500.
     * @returns {Promise<Array<{path: string, base64: string}>>}
     * @throws {AttachmentScanError}
     */
    async _collectOrFailClosedAsync ({ resource, storedResource, requestInfo }) {
        try {
            return await this._collectAsync({
                resource, storedResource, fairnessKey: this._fairnessKey(requestInfo)
            });
        } catch (e) {
            logError('Attachment scan could not collect the attachments', {
                requestId: requestInfo?.requestId, error: `${e.name}: ${e.message}`
            });
            metrics.recordAttachmentScan({
                outcome: ScanOutcome.UNAVAILABLE, mode: this.mode, resourceType: resource.resourceType, durationMs: 0, bytes: 0,
                reason: 'collect_failed'
            });
            metrics.recordAttachmentScanRejected(ATTACHMENT_SCAN_CODES.SCANNER_UNAVAILABLE);
            httpContext.set(SKIP_ACCESS_LOG_BODY, true);
            throw AttachmentScanError.fromOutcome(ScanOutcome.UNAVAILABLE);
        }
    }

    _applies ({ resource, requestInfo }) {
        if (this.mode === ScanMode.OFF || !SCANNED_RESOURCE_TYPES.includes(resource?.resourceType)) {
            return false;
        }
        if (this.config.scope === 'all' || requestInfo?.isUser === true) {
            return true;
        }
        // a scanned resource type that the scope leaves out (a system or user/* caller under scope `patient`)
        metrics.recordAttachmentScan({
            outcome: ScanOutcome.NOT_APPLICABLE, mode: this.mode, resourceType: resource.resourceType,
            durationMs: 0, bytes: 0, reason: 'scope'
        });
        return false;
    }

    /**
     * @param {{resource: Object, storedResource: (Object|undefined), candidates: (Array<{path: string, base64: string}>|undefined), fairnessKey: string}} params
     * @returns {Promise<Array<{path: string, base64: string}>>}
     */
    async _collectAsync ({ resource, storedResource, candidates, fairnessKey }) {
        const started = Date.now();
        // stored bytes read back for this one write, so many changed attachments cannot add up past the cap
        let storedBytesRead = 0;
        const leaves = await collectLeavesAsync({
            resource,
            storedResource,
            candidates,
            maxBytes: this.config.maxBytes,
            maxLeaves: this.config.maxLeaves,
            hydrateStoredAsync: this.databaseAttachmentManager
                ? async (storedAttachment, stored) => {
                    // the stored file's size comes from GridFS metadata: bound the read before any download
                    const attachmentBytes = await this.databaseAttachmentManager.getStoredAttachmentBytesAsync(storedAttachment);
                    if (storedBytesRead + attachmentBytes > this.config.maxResourceBytes) {
                        logWarn('Stored attachments are too large to read back for comparison; scanning the incoming bytes', {
                            attachmentBytes, storedBytesRead, maxResourceBytes: this.config.maxResourceBytes
                        });
                        return null;
                    }
                    storedBytesRead += attachmentBytes;
                    // only this attachment is read, wrapped so the reader sees a resource of the stored type
                    const probe = await this.hydrationLimiter.run(
                        async () => (await this.databaseAttachmentManager.transformAttachments(
                            { resourceType: stored.resourceType, id: stored.id, probe: deepcopy(storedAttachment) },
                            RETRIEVE
                        )).probe,
                        fairnessKey,
                        this.config.timeoutMs
                    );
                    return probe;
                }
                : undefined
        });
        metrics.recordAttachmentScanStage({ stage: 'collect', durationMs: Date.now() - started });
        if (leaves.length > 0) {
            metrics.recordAttachmentScanBearingWrite({ mode: this.mode, resourceType: resource.resourceType });
        }
        return leaves;
    }

    /**
     * Whose share of the scan slots a write counts against: the user, else the alternate user id, else
     * the one key every caller with no identity shares.
     * @param {Object} requestInfo
     * @returns {string}
     */
    _fairnessKey (requestInfo) {
        return requestInfo?.user ?? requestInfo?.alternateUserId ?? UNIDENTIFIED_CALLER_KEY;
    }

    /**
     * @param {{resource: Object, requestInfo: Object}} params
     * @returns {{requestId: string, resourceType: string, fairnessKey: string, isUser: boolean,
     *            authorization: (string|undefined), traceparent: (string|undefined)}}
     */
    _contextFor ({ resource, requestInfo }) {
        return {
            requestId: requestInfo.requestId,
            resourceType: resource.resourceType,
            fairnessKey: this._fairnessKey(requestInfo),
            isUser: requestInfo?.isUser === true,
            authorization: this._authorization(requestInfo),
            traceparent: this._header(requestInfo, 'traceparent')
        };
    }

    /**
     * Starts a shadow scan after the write. Collecting the leaves (including the read of stored
     * bytes) and parsing the caller's token happen in the background task, inside a try/catch, so a
     * failure there can neither fail nor slow the write.
     */
    _startShadowScan ({ resource, storedResource, requestInfo }) {
        // Pending shadow scans hold the request's attachment bytes after the response; bound them
        // by count here and by bytes once the leaves are known.
        if (this.pendingShadowScans >= SHADOW_PENDING_FACTOR * this.config.maxConcurrent) {
            this._recordDroppedShadowScan(resource.resourceType);
            return;
        }
        // The write goes on to change the resource (GridFS replaces `data` with a file id), so take the
        // leaf strings now: a cheap walk with no I/O. The task compares them with the stored version later.
        let candidates;
        try {
            candidates = listLeaves(resource);
        } catch (e) {
            // a shadow scan must never fail the write
            logError('Attachment shadow scan failed', { requestId: requestInfo?.requestId, error: e.message });
            metrics.recordAttachmentScan({
                outcome: 'error', mode: this.mode, resourceType: resource.resourceType, durationMs: 0, bytes: 0
            });
            return;
        }
        this.pendingShadowScans += 1;
        setImmediate(() => {
            this._runShadowScanAsync({ resource, storedResource, requestInfo, candidates })
                .catch((e) => {
                    logError('Attachment shadow scan failed', { requestId: requestInfo?.requestId, error: e.message });
                    metrics.recordAttachmentScan({
                        outcome: 'error', mode: this.mode, resourceType: resource.resourceType, durationMs: 0, bytes: 0
                    });
                })
                .finally(() => {
                    this.pendingShadowScans -= 1;
                });
        });
    }

    async _runShadowScanAsync ({ resource, storedResource, requestInfo, candidates }) {
        const leaves = await this._collectAsync({
            resource, storedResource, candidates, fairnessKey: this._fairnessKey(requestInfo)
        });
        if (leaves.length === 0) {
            return;
        }
        const bytes = leaves.reduce((sum, leaf) => sum + Math.floor((leaf.base64.length * 3) / 4), 0);
        if (this.pendingShadowBytes + bytes > this.config.maxConcurrent * this.config.maxResourceBytes) {
            this._recordDroppedShadowScan(resource.resourceType);
            return;
        }
        this.pendingShadowBytes += bytes;
        try {
            const result = await this._scanLeavesAsync({ leaves, context: this._contextFor({ resource, requestInfo }) });
            if (!ACCEPTED_OUTCOMES.includes(result.outcome)) {
                metrics.recordAttachmentScanShadowWouldReject(result.outcome);
            }
        } finally {
            this.pendingShadowBytes -= bytes;
        }
    }

    _recordDroppedShadowScan (resourceType) {
        metrics.recordAttachmentScan({
            outcome: ScanOutcome.DROPPED, mode: this.mode, resourceType, durationMs: 0, bytes: 0
        });
    }

    /**
     * The bearer token the request authenticated with: the Authorization header, else the `jwt`
     * cookie, else the `token` query parameter (the three places the server accepts one). Only a
     * `Bearer` header with a value, or a non-empty cookie or query token, counts.
     * @param {Object} requestInfo
     * @returns {string|undefined} an Authorization header value
     */
    _authorization (requestInfo) {
        const header = this._header(requestInfo, 'authorization');
        if (typeof header === 'string' && /^Bearer\s+\S+/i.test(header)) {
            return header;
        }
        const cookie = (this._header(requestInfo, 'cookie') ?? '')
            .split(';')
            .map((part) => part.trim())
            .find((part) => part.startsWith('jwt=') && part.length > 'jwt='.length);
        if (cookie) {
            const token = this._decodeComponent(cookie.slice('jwt='.length));
            if (token) {
                return `Bearer ${token}`;
            }
        }
        let queryToken;
        try {
            queryToken = new URL(requestInfo?.originalUrl ?? '', 'http://localhost').searchParams.get('token');
        } catch {
            queryToken = null;
        }
        return queryToken ? `Bearer ${queryToken}` : undefined;
    }

    /** @returns {string|undefined} the decoded value, or undefined when it is not valid percent-encoding */
    _decodeComponent (value) {
        try {
            return decodeURIComponent(value);
        } catch {
            return undefined;
        }
    }

    /**
     * @param {Object} requestInfo
     * @param {string} name lower-case header name
     * @returns {string|undefined}
     */
    _header (requestInfo, name) {
        const headers = requestInfo?.headers ?? {};
        const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
        return key ? headers[key] : undefined;
    }

    /**
     * Checks the limits, then scans the leaves one after another within one time budget. Resolves
     * with the outcome of the first leaf that is not clean, or clean.
     * @returns {Promise<{outcome: string, retryAfterSeconds?: number}>}
     */
    async _scanLeavesAsync ({ leaves, context, started = Date.now() }) {
        let bytesScanned = 0;
        let result;
        try {
            result = await this._scanWithinLimitsAsync({ leaves, context, started, onBytes: (n) => { bytesScanned += n; } });
        } catch (e) {
            const isScanError = e instanceof AttachmentScanError;
            result = {
                outcome: isScanError && e.issue[0].details.coding[0].code === ATTACHMENT_SCAN_CODES.ATTACHMENT_INVALID
                    ? ScanOutcome.INVALID
                    : ScanOutcome.UNAVAILABLE,
                reason: isScanError ? undefined : 'unexpected_error'
            };
            if (!isScanError) {
                logError('Attachment scan failed unexpectedly', { requestId: context.requestId, error: e.message });
            }
        }
        const durationMs = Date.now() - started;
        metrics.recordAttachmentScan({
            outcome: result.outcome, mode: this.mode, resourceType: context.resourceType, durationMs, bytes: bytesScanned,
            reason: result.reason
        });
        const log = ACCEPTED_OUTCOMES.includes(result.outcome) ? logInfo : logWarn;
        log('Attachment scan finished', {
            requestId: context.requestId,
            resourceType: context.resourceType,
            outcome: result.outcome,
            reason: result.reason,
            status: result.status,
            scanId: SAFE_SCAN_ID.test(result.scanId ?? '') ? result.scanId : undefined,
            durationMs,
            bytes: bytesScanned,
            mode: this.mode
        });
        return result;
    }

    async _scanWithinLimitsAsync ({ leaves, context, started, onBytes }) {
        const { maxLeaves, maxBytes, maxResourceBytes, timeoutMs } = this.config;
        // an estimate of the decoded size that makes no copy of the string; whitespace only
        // overstates it
        const estimates = leaves.map((leaf) => Math.floor((leaf.base64.length * 3) / 4));
        const total = estimates.reduce((sum, n) => sum + n, 0);
        if (leaves.length > maxLeaves || estimates.some((n) => n > maxBytes) || total > maxResourceBytes) {
            return { outcome: ScanOutcome.TOO_LARGE };
        }
        if (!context.authorization) {
            // There is no caller token to forward, so nothing can be scanned: fail closed. (A write
            // that is explicitly marked as an internal job never gets here.)
            logWarn('Attachment scan failed: the request has no bearer token', { requestId: context.requestId });
            return { outcome: ScanOutcome.UNAVAILABLE, reason: 'no_token' };
        }
        for (const leaf of leaves) {
            const remaining = timeoutMs - (Date.now() - started);
            if (remaining <= 0) {
                return { outcome: ScanOutcome.TIMEOUT, reason: 'budget_exhausted' };
            }
            const result = await this.attachmentScanner.scanAsync({
                // decoded once the scanner has given this scan a slot, so a scan that waits holds no copy
                decodeAsync: async () => {
                    const decodeStarted = Date.now();
                    const decoded = await decodeLeaf(leaf.base64);
                    onBytes(decoded.bytes.length);
                    metrics.recordAttachmentScanStage({ stage: 'decode', durationMs: Date.now() - decodeStarted });
                    return decoded;
                },
                requestId: context.requestId,
                traceparent: context.traceparent,
                fairnessKey: context.fairnessKey,
                authorization: context.authorization,
                timeoutMs: remaining
            });
            if (result.outcome !== ScanOutcome.CLEAN) {
                return result;
            }
        }
        return { outcome: ScanOutcome.CLEAN };
    }
}

module.exports = { AttachmentScanManager, ScanMode, ScanOutcome };
