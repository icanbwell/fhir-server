const deepcopy = require('deepcopy');
const { assertTypeEquals } = require('../utils/assertType');
const { RETRIEVE } = require('../constants').GRIDFS;
const { ConfigManager } = require('../utils/configManager');
const { logInfo, logWarn, logError } = require('../operations/common/logging');
const metrics = require('../utils/metrics');
const { AttachmentScanError, ATTACHMENT_SCAN_CODES } = require('./attachmentScanError');
const { collectLeavesAsync, decodeLeaf, SCANNED_RESOURCE_TYPES } = require('./attachmentLeafCollector');

/** Outcomes that let the write go on: scanned clean, or not scannable because the write has no caller token. */
const ACCEPTED_OUTCOMES = Object.freeze(['clean', 'skipped']);

/** A scan id the scanner returned is logged only when it looks like an id. */
const SAFE_SCAN_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Shadow scans that may wait at once, as a multiple of the scans that may run at once. */
const SHADOW_PENDING_FACTOR = 2;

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
        // An invalid value is only an error when scanning is on, so a deployment that leaves the
        // feature off never needs a scanner setting.
        const mode = configManager.attachmentScanMode;
        /** @type {Readonly<Object>|null} */
        this.config = mode === 'off' ? null : configManager.attachmentScanConfig;
        this.mode = this.config ? this.config.mode : 'off';
        const scope = this.config ? this.config.scope : configManager.attachmentScanScope;
        metrics.setAttachmentScanMode({ mode: this.mode, scope });
        logInfo('Attachment scanning configured', {
            mode: this.mode,
            scope,
            scannerHost: this.config ? new URL(this.config.url).host : undefined,
            modeSetExplicitly: process.env.ATTACHMENT_SCAN_MODE !== undefined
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
        const leaves = await collectLeavesAsync({
            resource,
            storedResource,
            hydrateStoredAsync: this.databaseAttachmentManager
                ? async (stored) => await this.databaseAttachmentManager.transformAttachments(
                    deepcopy(stored), RETRIEVE
                )
                : undefined
        });
        if (leaves.length === 0) {
            return;
        }
        const context = {
            requestId: requestInfo.requestId,
            resourceType: resource.resourceType,
            fairnessKey: requestInfo.user ?? requestInfo.clientId,
            isUser: requestInfo?.isUser === true,
            authorization: this._authorization(requestInfo),
            traceparent: this._header(requestInfo, 'traceparent')
        };
        if (this.mode === 'shadow') {
            // Pending shadow scans hold their attachment bytes after the response; bound them.
            if (this.pendingShadowScans >= SHADOW_PENDING_FACTOR * this.config.maxConcurrent) {
                metrics.recordAttachmentScan({
                    outcome: 'dropped', mode: this.mode, resourceType: context.resourceType, durationMs: 0, bytes: 0
                });
                return;
            }
            this.pendingShadowScans += 1;
            setImmediate(() => {
                this._scanShadowAsync({ leaves, context })
                    .catch((e) => {
                        logError('Attachment shadow scan failed', { requestId: context.requestId, error: e.message });
                    })
                    .finally(() => {
                        this.pendingShadowScans -= 1;
                    });
            });
            return;
        }
        const result = await this._scanLeavesAsync({ leaves, context });
        if (!ACCEPTED_OUTCOMES.includes(result.outcome)) {
            const error = AttachmentScanError.fromOutcome(result.outcome, { retryAfterSeconds: result.retryAfterSeconds });
            metrics.recordAttachmentScanRejected(error.issue[0].details.coding[0].code);
            throw error;
        }
    }

    _applies ({ resource, requestInfo }) {
        if (this.mode === 'off' || !SCANNED_RESOURCE_TYPES.includes(resource?.resourceType)) {
            return false;
        }
        return this.config.scope === 'all' || requestInfo?.isUser === true;
    }

    /**
     * The bearer token the request authenticated with: the Authorization header, else the `jwt`
     * cookie, else the `token` query parameter (the three places the server accepts one).
     * @param {Object} requestInfo
     * @returns {string|undefined} an Authorization header value
     */
    _authorization (requestInfo) {
        const header = this._header(requestInfo, 'authorization');
        if (header) {
            return header;
        }
        const cookie = (this._header(requestInfo, 'cookie') ?? '')
            .split(';')
            .map((part) => part.trim())
            .find((part) => part.startsWith('jwt='));
        if (cookie) {
            return `Bearer ${decodeURIComponent(cookie.slice('jwt='.length))}`;
        }
        let queryToken;
        try {
            queryToken = new URL(requestInfo?.originalUrl ?? '', 'http://localhost').searchParams.get('token');
        } catch {
            queryToken = null;
        }
        return queryToken ? `Bearer ${queryToken}` : undefined;
    }

    _header (requestInfo, name) {
        const headers = requestInfo?.headers ?? {};
        const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name);
        return key ? headers[key] : undefined;
    }

    async _scanShadowAsync ({ leaves, context }) {
        const result = await this._scanLeavesAsync({ leaves, context });
        if (!ACCEPTED_OUTCOMES.includes(result.outcome)) {
            metrics.recordAttachmentScanShadowWouldReject(result.outcome);
        }
    }

    /**
     * Checks the limits, then scans the leaves one after another within one time budget. Resolves
     * with the outcome of the first leaf that is not clean, or clean.
     * @returns {Promise<{outcome: string, retryAfterSeconds?: number}>}
     */
    async _scanLeavesAsync ({ leaves, context }) {
        const started = Date.now();
        let bytesScanned = 0;
        let result;
        try {
            result = await this._scanWithinLimitsAsync({ leaves, context, started, onBytes: (n) => { bytesScanned += n; } });
        } catch (e) {
            result = e instanceof AttachmentScanError
                ? { outcome: e.issue[0].details.coding[0].code === ATTACHMENT_SCAN_CODES.ATTACHMENT_INVALID ? 'invalid' : 'unavailable' }
                : { outcome: 'unavailable' };
            if (!(e instanceof AttachmentScanError)) {
                logError('Attachment scan failed unexpectedly', { requestId: context.requestId, error: e.message });
            }
        }
        const durationMs = Date.now() - started;
        metrics.recordAttachmentScan({
            outcome: result.outcome, mode: this.mode, resourceType: context.resourceType, durationMs, bytes: bytesScanned
        });
        const log = ACCEPTED_OUTCOMES.includes(result.outcome) ? logInfo : logWarn;
        log('Attachment scan finished', {
            requestId: context.requestId,
            resourceType: context.resourceType,
            outcome: result.outcome,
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
            return { outcome: 'too_large' };
        }
        if (!context.authorization) {
            if (!context.isUser) {
                // An internal job (for example a bulk import) writes with no caller token, and this
                // phase has no service credential to scan with: not scanned, and counted.
                logWarn('Attachment scan skipped: the write has no caller token', { requestId: context.requestId });
                return { outcome: 'skipped' };
            }
            logWarn('Attachment scan failed: the patient request has no bearer token', { requestId: context.requestId });
            return { outcome: 'unavailable' };
        }
        for (const leaf of leaves) {
            const remaining = timeoutMs - (Date.now() - started);
            if (remaining <= 0) {
                return { outcome: 'timeout' };
            }
            const { bytes, sha256 } = await decodeLeaf(leaf.base64);
            onBytes(bytes.length);
            const result = await this.attachmentScanner.scanAsync({
                bytes,
                sha256,
                requestId: context.requestId,
                traceparent: context.traceparent,
                fairnessKey: context.fairnessKey,
                authorization: context.authorization,
                timeoutMs: remaining
            });
            if (result.outcome !== 'clean') {
                return result;
            }
        }
        return { outcome: 'clean' };
    }
}

module.exports = { AttachmentScanManager };
