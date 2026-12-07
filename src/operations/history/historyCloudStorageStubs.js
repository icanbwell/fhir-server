/**
 * Some history entries are stubs: the whole entry is held in the history cloud storage bucket and only
 * `_ref` (its file id) and a few fields stay in the stored entry. These helpers find and download them.
 */
const { RESOURCE_CLOUD_STORAGE_PATH_KEY } = require('../../constants');
const { logWarn } = require('../common/logging');

/**
 * History-bucket prefix of a resource type's cloud-storage stubs (equal to its MongoDB history
 * collection name)
 * @param {string} resourceType
 * @return {string}
 */
function historyCloudStorageCollection(resourceType) {
    return `${resourceType}_4_0_0_History`;
}

/**
 * Cloud storage path of a stub entry
 * @param {Object} params
 * @param {string} params.collectionName
 * @param {Object} params.entry history entry
 * @return {string|null} null when the entry is not a stub
 */
function cloudStorageStubPath({ collectionName, entry }) {
    const fileId = entry?.[RESOURCE_CLOUD_STORAGE_PATH_KEY];
    if (!fileId) {
        return null;
    }
    return `${collectionName}/${entry.resource?._uuid}/${fileId}.json`;
}

/**
 * Downloads the whole entries of the stubs among `entries`
 * @param {Object} params
 * @param {import('../../utils/cloudStorageClient').CloudStorageClient|null} params.cloudStorageClient
 * @param {boolean} params.enabledForType whether history of this type is held in cloud storage
 * @param {number} params.batchSize
 * @param {string} params.collectionName
 * @param {Object[]} params.entries
 * @return {Promise<Object<string, string>>} downloaded entries (JSON) by cloud storage path
 */
async function downloadCloudStorageStubsAsync({
    cloudStorageClient,
    enabledForType,
    batchSize,
    collectionName,
    entries
}) {
    if (!cloudStorageClient || !enabledForType) {
        return {};
    }
    const filePaths = entries
        .map((entry) => cloudStorageStubPath({ collectionName, entry }))
        .filter((path) => path !== null);
    if (filePaths.length === 0) {
        return {};
    }
    const downloaded = await cloudStorageClient.downloadInBatchAsync({ filePaths, batch: batchSize });
    // the real client can hold a null body for a path; only a value counts as found
    const found = Object.values(downloaded || {}).filter(Boolean).length;
    if (found < filePaths.length) {
        logWarn('History cloud storage entries missing', {
            collectionName,
            requested: filePaths.length,
            found
        });
    }
    return downloaded || {};
}

module.exports = {
    historyCloudStorageCollection,
    cloudStorageStubPath,
    downloadCloudStorageStubsAsync
};
