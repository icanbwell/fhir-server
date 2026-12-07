/**
 * Some history entries are stubs: the whole entry is held in the history cloud storage bucket and only
 * `_ref` (its file id) and a few fields stay in the stored entry. These helpers find and download them.
 */
const { RESOURCE_CLOUD_STORAGE_PATH_KEY } = require('../../constants');
const { logWarn } = require('../common/logging');
const metrics = require('../../utils/metrics');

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
 * @param {*} value
 * @return {boolean}
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.length > 0;
}

/**
 * Cloud storage path of a stub entry
 * @param {Object} params
 * @param {string} params.cloudStoragePrefix history-bucket prefix the path starts with
 * @param {Object} params.entry history entry
 * @return {string|null} null when the entry is not a stub or has no `resource._uuid`
 */
function cloudStorageStubPath({ cloudStoragePrefix, entry }) {
    const fileId = entry?.[RESOURCE_CLOUD_STORAGE_PATH_KEY];
    const uuid = entry?.resource?._uuid;
    if (!isNonEmptyString(fileId) || !isNonEmptyString(uuid)) {
        return null;
    }
    return `${cloudStoragePrefix}/${uuid}/${fileId}.json`;
}

/**
 * Downloads the whole entries of the stubs among `entries`
 * @param {Object} params
 * @param {import('../../utils/cloudStorageClient').CloudStorageClient|null} params.cloudStorageClient
 * @param {boolean} params.enabledForType whether history of this type is held in cloud storage
 * @param {number} params.batchSize
 * @param {string} params.resourceType
 * @param {string} params.cloudStoragePrefix history-bucket prefix of the type
 * @param {Object[]} params.entries
 * @return {Promise<Object<string, string|null>>} downloaded entries (JSON) by cloud storage path; a
 *     path the bucket does not hold is absent or null
 */
async function downloadCloudStorageStubsAsync({
    cloudStorageClient,
    enabledForType,
    batchSize,
    resourceType,
    cloudStoragePrefix,
    entries
}) {
    if (!cloudStorageClient || !enabledForType) {
        return {};
    }
    const filePaths = entries
        .map((entry) => cloudStorageStubPath({ cloudStoragePrefix, entry }))
        .filter((path) => path !== null);
    if (filePaths.length === 0) {
        return {};
    }
    const startedAt = Date.now();
    const downloaded =
        (await cloudStorageClient.downloadInBatchAsync({ filePaths, batch: batchSize })) || {};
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
    historyCloudStoragePrefix,
    cloudStorageStubPath,
    downloadCloudStorageStubsAsync
};
