const { GridFSBucket } = require('mongodb');
const { getTestContainer } = require('../../common');
const { AdminLogger } = require('../../../../admin/adminLogger');
const { MockS3Client } = require('../../export/mocks/s3Client');
const {
    MigrateDocumentReferenceGridFsAttachmentsRunner
} = require('../../../../admin/runners/migrateDocumentReferenceGridFsAttachmentsRunner');

const LIVE = 'DocumentReference_4_0_0';
const HISTORY = 'DocumentReference_4_0_0_History';
const GROUPS = ['content', 'extension', 'modifierExtension'];

const mainDb = () => getTestContainer().mongoDatabaseManager.getClientDbAsync();
const historyDb = () => getTestContainer().mongoDatabaseManager.getResourceHistoryDbAsync();

/**
 * @param {string} data
 * @returns {Promise<string>} the id of a new GridFS file holding `data`, as stored in `_file_id`
 */
const putGridFsFile = async (data) => {
    const bucket = new GridFSBucket(await mainDb());
    const stream = bucket.openUploadStream('attachment', { metadata: { active: true } });
    await new Promise((resolve, reject) => {
        stream.on('finish', resolve);
        stream.on('error', reject);
        stream.end(Buffer.from(data));
    });
    return String(stream.id);
};

/**
 * A synthetic DocumentReference whose attachments point at GridFS files.
 * @param {{uuid: string, fileIds: {content?: string[], extension?: string[], modifierExtension?: string[]}, versionId?: string, lastUpdated?: Date}} args
 */
const buildDocument = ({ uuid, fileIds, versionId = '1', lastUpdated = new Date('2024-01-01T00:00:00Z') }) => ({
    resourceType: 'DocumentReference',
    id: uuid,
    _uuid: uuid,
    _sourceId: uuid,
    meta: { versionId, lastUpdated },
    status: 'current',
    ...(fileIds.content ? { content: fileIds.content.map((id) => ({ attachment: { contentType: 'application/pdf', _file_id: id } })) } : {}),
    ...(fileIds.extension
        ? { extension: fileIds.extension.map((id) => ({ url: 'https://example.com/extension', valueAttachment: { contentType: 'application/pdf', _file_id: id } })) }
        : {}),
    ...(fileIds.modifierExtension
        ? { modifierExtension: fileIds.modifierExtension.map((id) => ({ url: 'https://example.com/modifier', valueAttachment: { contentType: 'application/pdf', _file_id: id } })) }
        : {})
});

const insertLive = async (document) => {
    const { insertedId } = await (await mainDb()).collection(LIVE).insertOne({ ...document });
    return (await mainDb()).collection(LIVE).findOne({ _id: insertedId });
};

const insertHistory = async (document) => {
    const db = await historyDb();
    const { insertedId } = await db.collection(HISTORY).insertOne({ resource: { ...document } });
    return db.collection(HISTORY).findOne({ _id: insertedId });
};

/** A history version in the old format: the resource is the document itself, without the `resource` wrapper. */
const insertHistoryOldFormat = async (document) => {
    const db = await historyDb();
    const { insertedId } = await db.collection(HISTORY).insertOne({ ...document });
    return db.collection(HISTORY).findOne({ _id: insertedId });
};

const newClients = () => ({
    live: new MockS3Client({ bucketName: 'test-live-bucket', region: 'us-east-1' }),
    history: new MockS3Client({ bucketName: 'test-history-bucket', region: 'us-east-1' })
});

const buildRunner = (clients, overrides = {}) => {
    const container = getTestContainer();
    return new MigrateDocumentReferenceGridFsAttachmentsRunner({
        mongoDatabaseManager: container.mongoDatabaseManager,
        adminLogger: new AdminLogger(),
        batchSize: 3,
        concurrency: 2,
        thresholdKB: 1,
        dryRun: false,
        base64FieldCloudStorageClient: clients.live,
        historyResourceCloudStorageClient: clients.history,
        configManager: container.configManager,
        ...overrides
    });
};

/** Turns the DocumentReference cloud storage flags on (a real run needs them); returns the function that restores them. */
const enableDocumentReferenceFlags = () => {
    const names = ['BASE64_FIELD_CLOUD_STORAGE_ENABLED', 'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED'];
    const before = names.map((name) => process.env[name]);
    names.forEach((name) => { process.env[name] = '1'; });
    return () => names.forEach((name, i) => {
        if (before[i] === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = before[i];
        }
    });
};

const livePass = async (runner) => runner.buildPassContext('live', (await mainDb()).collection(LIVE), await mainDb());
const historyPass = async (runner) => runner.buildPassContext('history', (await historyDb()).collection(HISTORY), await mainDb());

/** How each attachment of a stored document holds its data: gridfs, cloud (`_blobMeta`), inline, none. */
const formsOf = (root) => {
    const form = (attachment) => {
        const found = ['_file_id', '_blobMeta', 'data'].filter((f) => attachment[f] !== undefined);
        const names = { _file_id: 'gridfs', _blobMeta: 'cloud', data: 'inline' };
        return found.length === 0 ? 'none' : found.length === 1 ? names[found[0]] : found.join('+');
    };
    return {
        content: (root.content || []).map((c) => form(c.attachment)),
        extension: (root.extension || []).map((e) => form(e.valueAttachment)),
        modifierExtension: (root.modifierExtension || []).map((e) => form(e.valueAttachment))
    };
};

const gridFsFileCount = async () => (await mainDb()).collection('fs.files').countDocuments({});

module.exports = {
    GROUPS, LIVE, HISTORY,
    buildDocument, buildRunner, enableDocumentReferenceFlags, formsOf, gridFsFileCount, historyDb, historyPass, insertHistory, insertHistoryOldFormat, insertLive, livePass,
    mainDb, newClients, putGridFsFile
};
