const { GRIDFS, BLOB_OP } = require('../../constants');

/**
 * Restores fields stored outside the MongoDB document (GridFS attachments, then cloud-storage
 * base64 fields) onto a resource, in that order.
 *
 * Read paths call this before enrichment so providers that filter a field see its real value
 * instead of an empty one that would be restored unfiltered afterwards.
 *
 * @param {Object} params
 * @param {import('../../dataLayer/databaseAttachmentManager').DatabaseAttachmentManager} params.databaseAttachmentManager
 * @param {import('../../dataLayer/base64DataManager').Base64DataManager} params.base64DataManager
 * @param {Object} params.resource
 * @param {boolean} [params.historyRead] true for a stored history version: base64 bytes come from the history bucket
 * @returns {Promise<Object>} the hydrated resource
 */
async function hydrateExternalizedFieldsAsync({
    databaseAttachmentManager,
    base64DataManager,
    resource,
    historyRead = false
}) {
    const withAttachments = await databaseAttachmentManager.transformAttachments(resource, GRIDFS.RETRIEVE);
    if (historyRead) {
        return await base64DataManager.transformAsync(
            withAttachments, BLOB_OP.RETRIEVE, undefined, { historyRead: true }
        );
    }
    return await base64DataManager.transformAsync(withAttachments, BLOB_OP.RETRIEVE);
}

module.exports = {
    hydrateExternalizedFieldsAsync
};
