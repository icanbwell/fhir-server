const { Readable, pipeline } = require('stream');
const { StringDecoder } = require('string_decoder');
const ObjectId = require('mongodb').ObjectId;
const { GridFSBucket, ReadPreferenceMode } = require('mongodb');

const { assertTypeEquals } = require('../utils/assertType');
const { MongoDatabaseManager } = require('../utils/mongoDatabaseManager');
const { ConfigManager } = require('../utils/configManager');
const { NotFoundError } = require('../utils/httpErrors');
const { logInfo } = require('../operations/common/logging');
const { INSERT, RETRIEVE, DELETE } = require('../constants').GRIDFS;
const attachmentResourceFields = require('./generated.databaseAttachmentResources.json');

/**
 * @classdesc This class handles attachments with Mongodb GridFS i.e. converts attachment.data
 * @classdesc to attachment._file_id and restores the attachment._file_id to attachment.data
*/
class DatabaseAttachmentManager {
    /**
     * constructor
     * @param {MongoDatabaseManager} mongoDatabaseManager
     * @param {ConfigManager} configManager
    */
    constructor ({ mongoDatabaseManager, configManager }) {
        /**
         * @type {MongoDatabaseManager}
        */
        this.mongoDatabaseManager = mongoDatabaseManager;
        assertTypeEquals(mongoDatabaseManager, MongoDatabaseManager);

        /**
         * @type {ConfigManager}
        */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
    }

    /**
     * creates metadata for the file if apply operation is to be performed
     * @param {Resource} resource
     * @param {String} operation
     * @returns {Object}
    */
    getMetadata (resource, operation) {
        const metadata = {};
        if (operation === INSERT || operation === DELETE) {
            if (resource._uuid) {
                metadata.resource_uuid = resource._uuid;
            }
            if (resource._sourceId) {
                metadata.resource_sourceId = resource._sourceId;
            }
            metadata.active = true;
        }
        return metadata;
    }

    /**
     * checks if any patch is applied to the path provided
     * @param {String} path
     * @param {Object} patchContent
     * @returns {Boolean}
    */
    isUpdated (path, patchContent) {
        const pathArray = path.split('/');
        return patchContent.some(patch => {
            path = '';
            for (const pathEle of pathArray) {
                if (pathEle) {
                    path += `/${pathEle}`;
                    if (path === patch.path) {
                        return true;
                    }
                }
            }
            return false;
        });
    }

    /**
     * Checks if GridFs is applicable on the resource and
     * if applicable changes resources based on the create value
     * @param {Resource[]|Resource} resources
     * @param {String} operation
     * @param {Object} patchContent
    */
    async transformAttachments (resources, operation = INSERT, patchContent = null) {
        const enabledGridFsResources = this.configManager.enabledGridFsResources;
        if (Array.isArray(resources)) {
            for (let resourceIndex = 0; resourceIndex < resources.length; resourceIndex++) {
                const resourceType = resources[parseInt(resourceIndex)].resourceType
                if (enabledGridFsResources.includes(resourceType)) {
                    if (resources[parseInt(resourceIndex)]._id) {
                        delete resources[parseInt(resourceIndex)]._id;
                    }
                    resources[parseInt(resourceIndex)] = await this.changeAttachmentWithGridFS({
                        resource: resources[parseInt(resourceIndex)],
                        resourceId: resources[parseInt(resourceIndex)].id,
                        index: resourceIndex,
                        metadata: this.getMetadata(resources[parseInt(resourceIndex)], operation),
                        operation,
                        patchContent,
                        resourceType
                    });
                }
            }
        } else if (enabledGridFsResources.includes(resources.resourceType)) {
            if (resources._id) {
                delete resources._id;
            }
            resources = await this.changeAttachmentWithGridFS({
                resource: resources,
                resourceId: resources.id,
                metadata: this.getMetadata(resources, operation),
                operation,
                patchContent,
                resourceType: resources.resourceType
            });
        }
        return resources;
    }

    /**
     * finds the attachment in the resource and applies the operation specified
     * @param {Object} resource
     * @param {Object} metadata
     * @param {Number} resourceId
     * @param {String} operation
     * @param {Number|String} index
     * @param {Object} patchContent
     * @param {String} path
     * @param {Number} retryCount
     * @param {String} resourceType
    */
    async changeAttachmentWithGridFS({
        resource,
        resourceId,
        metadata,
        index = 0,
        operation = null,
        patchContent = null,
        path = '',
        retryCount = 0,
        resourceType = null
    }) {
        if (!resource) {
            return resource;
        }

        // replace index digits with [] in the path to match the attachmentResourceFields paths
        const cleanedPath = path.replace(/\d+/g, '[]');

        if (
            (resource instanceof Object && resource._file_id) ||
            (resourceType &&
                attachmentResourceFields[resourceType] &&
                attachmentResourceFields[resourceType].includes(cleanedPath))
        ) {
            let gridFSBucket = await this.mongoDatabaseManager.getGridFsBucket();
            if (retryCount >= 2) {
                gridFSBucket = new GridFSBucket(
                    await this.mongoDatabaseManager.getClientDbAsync(),
                    { readPreference: ReadPreferenceMode.primary }
                );
                logInfo(
                    `Retrying read with primary readPreference for attachment: ${resource._file_id}`, {
                        source: 'DatabaseAttachmentManager changeAttachmentWithGridFS'
                    }
                );
            }
            if (!patchContent || this.isUpdated(`${path}/data`, patchContent)) {
                switch (operation) {
                    case INSERT:
                        // Base64DataManager stores the new data instead; stored _file_id values
                        // stay as they are and are still read and soft-deleted here.
                        if (
                            resourceType === 'DocumentReference' &&
                            this.configManager.enableBase64FieldCloudStorageForDocumentReference
                        ) {
                            return resource;
                        }
                        return await this.convertDataToFileId(
                            resource, `${resourceId}_${index}`, gridFSBucket, metadata
                        );

                    case RETRIEVE:
                        try {
                            return await this.convertFileIdToData(resource, gridFSBucket);
                        } catch (error) {
                            if (retryCount < 2) {
                                logInfo(
                                    `Retrying attachment file download with id: ${resource._file_id}`, {
                                        source: 'DatabaseAttachmentManager changeAttachmentWithGridFS'
                                    }
                                );
                                return await this.changeAttachmentWithGridFS({
                                    resource,
                                    resourceId,
                                    metadata,
                                    index,
                                    operation,
                                    patchContent,
                                    path,
                                    retryCount: retryCount + 1,
                                    resourceType
                                });
                            } else {
                                throw new NotFoundError('Unable to fetch the attachment or not found');
                            }
                        }

                    case DELETE:
                        await this.deleteFile(resource, metadata);
                        return resource;

                    default:
                        return resource;
                }
            }
            return resource;
        }
        if (resource instanceof Object || Array.isArray(resource)) {
            for (const key in resource) {
                // getOwnPropertyDescriptor() returns undefined for inherited enumerable
                // properties (own-property-only lookup), so guard against that instead of
                // dereferencing .writable on undefined and crashing.
                const descriptor = Object.getOwnPropertyDescriptor(resource, key);
                if (!descriptor || descriptor.writable !== false) {
                    resource[String(key)] = await this.changeAttachmentWithGridFS({
                        resource: resource[String(key)],
                        metadata,
                        resourceId,
                        index: Array.isArray(resource) ? key : index,
                        operation,
                        patchContent,
                        path: `${path}/${key}`,
                        resourceType
                    });
                }
            }
        }
        return resource;
    }

    /**
     * changes the attachment.data to attachment._file_id if attachment.data is present
     * @param {Resource} resource
     * @param {String} filename
     * @param {import('mongodb').GridFSBucket} gridFSBucket
     * @param {Object} metadata
    */
    async convertDataToFileId (resource, filename, gridFSBucket, metadata) {
        return new Promise((resolve, reject) => {
            if (resource.data) {
                try {
                    const buffer = Buffer.from(resource.data);
                    const stream = new Readable();
                    stream.push(buffer);
                    stream.push(null);
                    const gridFSResult = pipeline(
                        stream,
                        gridFSBucket.openUploadStream(filename, { metadata }),
                        (err) => {
                            if (err) {
                                reject(err);
                            } else {
                                resource._file_id = gridFSResult.id.toString();
                                delete resource.data;
                                resolve(resource);
                            }
                        }
                    );
                } catch (err) {
                    reject(err);
                }
            } else {
                resolve(resource);
            }
        });
    }

    /**
     * changes the attachment._file_id to attachment.data if attachment._file_id is present
     * @param {Resource} resource
     * @param {import('mongodb').GridFSBucket} gridFSBucket
     * @returns {Promise<Resource>}
    */
    async convertFileIdToData (resource, gridFSBucket) {
        return new Promise((resolve, reject) => {
            if (resource._file_id) {
                try {
                    const downloadStream = gridFSBucket.openDownloadStream(new ObjectId(resource._file_id));

                    downloadStream.on('error', (err) => {
                        logInfo(
                            `Error occurred in downloading attachment file with id: ${resource._file_id}`, {
                                message: err.message,
                                stack: err.stack,
                                source: 'DatabaseAttachmentManager convertFileIdToData'
                            }
                        );
                        reject(err);
                    });

                    // a multi-byte character can straddle two GridFS chunks, so decode statefully.
                    // The text is collected apart from the resource and set on 'end', so a download that
                    // fails halfway leaves the resource as it was and a retry does not append to a partial text.
                    const decoder = new StringDecoder('utf8');
                    let text = resource.data || '';
                    downloadStream.on('data', (chunk) => {
                        text += decoder.write(chunk);
                    });

                    downloadStream.on('end', () => {
                        text += decoder.end();
                        if (text) {
                            resource.data = text;
                        }
                        delete resource._file_id;
                        resolve(resource);
                    });
                } catch (err) {
                    reject(err);
                }
            } else {
                resolve(resource);
            }
        });
    }

    /**
     * The total size in bytes of the GridFS files a resource points to (every `_file_id` in it), read
     * from the file metadata only: nothing is downloaded. Used to bound a read before it is made.
     * @param {Object} resource
     * @returns {Promise<number>}
     */
    async getStoredAttachmentBytesAsync (resource) {
        const ids = [];
        const collect = (node) => {
            if (Array.isArray(node)) {
                node.forEach(collect);
            } else if (node !== null && typeof node === 'object') {
                if (node._file_id !== undefined) {
                    ids.push(new ObjectId(node._file_id));
                }
                Object.values(node).forEach(collect);
            }
        };
        collect(resource);
        if (ids.length === 0) {
            return 0;
        }
        const db = await this.mongoDatabaseManager.getClientDbAsync();
        const files = await db.collection('fs.files')
            .find({ _id: { $in: ids } }, { projection: { length: 1 } })
            .toArray();
        return files.reduce((sum, file) => sum + (file.length ?? 0), 0);
    }

    /**
     * does a soft delete for the file present in attachment
     * @param {Resource} resource
     * @param {Object} metadata
    */
    async deleteFile (resource, metadata) {
        if (resource._file_id) {
            const db = await this.mongoDatabaseManager.getClientDbAsync();
            try {
                await db.collection('fs.files').updateOne(
                    { _id: new ObjectId(resource._file_id) },
                    { $set: { metadata: { ...metadata, active: false } } }
                );
            } catch {
                throw new NotFoundError('Resource not found');
            }
        }
    }
}

module.exports = {
    DatabaseAttachmentManager
};
