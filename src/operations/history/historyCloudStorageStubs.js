/**
 * Some history entries are stubs: the whole entry is held in the history cloud storage bucket and only
 * `_ref` (its file id) and a few fields stay in the stored entry. These helpers find and download them.
 */
const { RESOURCE_CLOUD_STORAGE_PATH_KEY } = require('../../constants');
const { logWarn } = require('../common/logging');
const metrics = require('../../utils/metrics');
const { isUuid } = require('../../utils/uid.util');

/**
 * Characters a cloud storage path segment taken from a stored entry may hold
 */
const SAFE_PATH_SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * Whether history of the type is held in the history cloud storage bucket
 * (CLOUD_STORAGE_HISTORY_RESOURCES)
 * @param {Object} params
 * @param {{cloudStorageHistoryResources: string[]}} params.configManager
 * @param {string} params.resourceType
 * @return {boolean}
 */
function isCloudStorageHistoryEnabled({ configManager, resourceType }) {
    return configManager.cloudStorageHistoryResources.includes(resourceType);
}

/**
 * History-bucket prefix of a resource type's cloud-storage stubs (equal to its MongoDB history
 * collection name)
 * @param {string} resourceType
 * @return {string}
 */
function historyCloudStoragePrefix(resourceType) {
    return `${resourceType}_4_0_0_History`;
}

/**
 * Whether a value taken from a stored entry can be one segment of a cloud storage path: letters,
 * digits, `-`, `_` and `.`, with no `..`
 * @param {*} value
 * @return {boolean}
 */
function isSafePathSegment(value) {
    return typeof value === 'string' && SAFE_PATH_SEGMENT.test(value) && !value.includes('..');
}

/**
 * Cloud storage path of a stub entry
 * @param {Object} params
 * @param {string} params.cloudStoragePrefix history-bucket prefix the path starts with
 * @param {Object} params.entry history entry
 * @return {string|null} null when the entry is not a stub, its `resource._uuid` is not a uuid, or
 *     its `_ref` is not a safe file name
 */
function cloudStorageStubPath({ cloudStoragePrefix, entry }) {
    const fileId = entry?.[RESOURCE_CLOUD_STORAGE_PATH_KEY];
    const uuid = entry?.resource?._uuid;
    // isUuid also matches a uuid inside a longer string, so the uuid must be a safe segment too
    if (!isSafePathSegment(fileId) || !isSafePathSegment(uuid) || !isUuid(uuid)) {
        return null;
    }
    return `${cloudStoragePrefix}/${uuid}/${fileId}.json`;
}

/**
 * Downloads the whole entries of the stubs among `entries`. When the type is held in cloud storage a
 * stub must be served from the bucket, so a missing client or a malformed stub fails the read.
 * @param {Object} params
 * @param {import('../../utils/cloudStorageClient').CloudStorageClient|null} params.cloudStorageClient
 * @param {boolean} params.enabledForType whether history of this type is held in cloud storage
 * @param {number} params.batchSize
 * @param {string} params.resourceType
 * @param {string} params.cloudStoragePrefix history-bucket prefix of the type
 * @param {Object[]} params.entries
 * @return {Promise<Object<string, string|null>>} downloaded entries (JSON) by cloud storage path; a
 *     path the bucket does not hold is absent or null
 * @throws {Error} when a stub is found but there is no client or the stub is malformed, or when the
 *     download fails (rethrown as it is)
 */
async function downloadCloudStorageStubsAsync({
    cloudStorageClient,
    enabledForType,
    batchSize,
    resourceType,
    cloudStoragePrefix,
    entries
}) {
    if (!enabledForType) {
        return {};
    }
    const stubs = entries.filter((entry) => entry?.[RESOURCE_CLOUD_STORAGE_PATH_KEY]);
    if (stubs.length === 0) {
        return {};
    }
    if (!cloudStorageClient) {
        throw new Error('History cloud storage client is not configured');
    }
    const filePaths = stubs.map((entry) => cloudStorageStubPath({ cloudStoragePrefix, entry }));
    if (filePaths.includes(null)) {
        throw new Error('History cloud storage entry is malformed');
    }
    const startedAt = Date.now();
    let downloaded;
    try {
        downloaded =
            (await cloudStorageClient.downloadInBatchAsync({ filePaths, batch: batchSize })) || {};
    } catch (error) {
        metrics.recordHistoryStubDownloadError(
            resourceType,
            filePaths.length,
            (Date.now() - startedAt) / 1000
        );
        throw error;
    }
    // the real client can hold a null body for a path; only a value counts as found
    const found = Object.values(downloaded).filter(Boolean).length;
    metrics.recordHistoryStubDownload(
        resourceType,
        filePaths.length,
        found,
        (Date.now() - startedAt) / 1000
    );
    if (found < filePaths.length) {
        logWarn('History cloud storage entries missing', {
            resourceType,
            requested: filePaths.length,
            found
        });
    }
    return downloaded;
}

module.exports = {
    isCloudStorageHistoryEnabled,
    historyCloudStoragePrefix,
    cloudStorageStubPath,
    downloadCloudStorageStubsAsync
};
