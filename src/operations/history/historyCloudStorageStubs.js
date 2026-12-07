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
 * Resource types whose history can hold `_ref` stubs: only Binary history was ever moved to the history
 * bucket whole, by the legacy migrateToCloudStorage cron (src/cronJob/cronJobRunner.js). Other types keep
 * large `data` in `_blobMeta` (base64DataResources.json), which is configurable per resource type.
 */
const CLOUD_STORAGE_STUB_RESOURCE_TYPES = Object.freeze(['Binary']);

/**
 * Whether history entries of the type can be `_ref` stubs (Binary only; not configurable)
 * @param {string} resourceType
 * @return {boolean}
 */
function isCloudStorageStubType(resourceType) {
    return CLOUD_STORAGE_STUB_RESOURCE_TYPES.includes(resourceType);
}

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
 * Runs a download and owns its timing and found / missing / error metrics. A download that throws is
 * recorded as an error for every stub requested and rethrown as it is.
 * @param {Object} params
 * @param {string} params.resourceType
 * @param {number} params.requested stubs the download asks for
 * @param {function(): Promise<*>} params.downloadAsync
 * @param {function(*): number} params.countFound stubs the download result holds a body for
 * @return {Promise<*>} what `downloadAsync` returned
 */
async function recordedDownloadAsync({ resourceType, requested, downloadAsync, countFound }) {
    const startedAt = Date.now();
    let result;
    try {
        result = await downloadAsync();
    } catch (error) {
        metrics.recordHistoryStubDownloadError(
            resourceType,
            requested,
            (Date.now() - startedAt) / 1000
        );
        throw error;
    }
    metrics.recordHistoryStubDownload(
        resourceType,
        requested,
        countFound(result),
        (Date.now() - startedAt) / 1000
    );
    return result;
}

/**
 * Downloads one stub's entry with the client's single download (which retries). Unlike a read that
 * serves the stub as it is, a missing client or an unusable path fails the read.
 * @param {Object} params
 * @param {import('../../utils/cloudStorageClient').CloudStorageClient|null} params.cloudStorageClient
 * @param {string|null} params.path cloud storage path of the stub (see cloudStorageStubPath)
 * @param {string} params.resourceType
 * @return {Promise<string|null>} the entry (JSON text), or null when the bucket does not hold it
 * @throws {Error} when there is no client, the path is null, or the download fails (rethrown as it is)
 */
async function downloadStubAsync({ cloudStorageClient, path, resourceType }) {
    if (!cloudStorageClient) {
        throw new Error('History cloud storage client is not configured');
    }
    if (!path) {
        throw new Error('History cloud storage entry is malformed');
    }
    const downloaded = await recordedDownloadAsync({
        resourceType,
        requested: 1,
        downloadAsync: () => cloudStorageClient.downloadAsync(path),
        countFound: (result) => (result ? 1 : 0)
    });
    return downloaded || null;
}

/**
 * Downloads the whole entries of the stubs among `entries`. A ClickHouse row that holds a stub must be
 * served from the bucket whatever CLOUD_STORAGE_HISTORY_RESOURCES says (a type dropped from the list
 * still has stubs), so a missing client or a malformed stub fails the read.
 * @param {Object} params
 * @param {import('../../utils/cloudStorageClient').CloudStorageClient|null} params.cloudStorageClient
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
    batchSize,
    resourceType,
    cloudStoragePrefix,
    entries
}) {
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
    const downloaded =
        (await recordedDownloadAsync({
            resourceType,
            requested: filePaths.length,
            downloadAsync: () => cloudStorageClient.downloadInBatchAsync({ filePaths, batch: batchSize }),
            countFound: (result) => Object.values(result || {}).filter(Boolean).length
        })) || {};
    // the real client can hold a null body for a path; only a value counts as found
    const found = Object.values(downloaded).filter(Boolean).length;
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
    isCloudStorageStubType,
    isCloudStorageHistoryEnabled,
    historyCloudStoragePrefix,
    cloudStorageStubPath,
    downloadCloudStorageStubsAsync,
    downloadStubAsync
};
