const crypto = require('crypto');
const deepcopy = require('deepcopy');
const documentReferenceFixture = require('../create/create_with_gridfs_test/fixtures/document_reference/document_reference1.json');

const { getHeaders, getTestContainer } = require('../common');
const { createTestContainer } = require('../createTestContainer');

const NEW_PATH_OPERATIONS = 'merge,create,update,patch,admin,import';
const PATHS = [
    ['old', ''],
    ['new', NEW_PATH_OPERATIONS]
];

const b64 = (text) => Buffer.from(text).toString('base64');
const sha = (text) => crypto.createHash('sha256').update(Buffer.from(text)).digest('hex');

const ORIGINAL = 'original synthetic attachment';
const REPLACEMENT = 'replacement synthetic attachment';
const ID = 'attachment-scan-doc-1';

/**
 * The fixture DocumentReference with one attachment holding `text`.
 */
const documentReference = (text, changes = {}) => {
    const resource = deepcopy(documentReferenceFixture);
    resource.id = ID;
    resource.content = [resource.content[0]];
    resource.content[0].attachment.data = b64(text);
    return { ...resource, ...changes };
};

const countGridFsFilesAsync = async () => {
    const db = await createTestContainer().mongoDatabaseManager.getClientDbAsync();
    return db.collection('fs.files').countDocuments({});
};

/**
 * The GridFS files with their active flag, in upload order.
 */
const gridFsStateAsync = async () => {
    const db = await createTestContainer().mongoDatabaseManager.getClientDbAsync();
    const files = await db.collection('fs.files').find({}).sort({ uploadDate: 1 }).toArray();
    return files.map((file) => ({ id: String(file._id), active: file.metadata?.active }));
};

/**
 * The attachment texts stored in the resource (an array), or the HTTP status when it cannot be read.
 */
const storedDataAsync = async (request, id = ID) => {
    const response = await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders());
    return response.status === 200
        ? response.body.content.map((item) => Buffer.from(item.attachment.data, 'base64').toString())
        : response.status;
};

/**
 * The write operations that carry attachment bytes. `previous` says whether the resource exists first.
 */
const OPERATIONS = [
    {
        name: 'POST create',
        previous: false,
        write: (request, text) => request.post('/4_0_0/DocumentReference').send(documentReference(text)).set(getHeaders())
    },
    {
        name: 'PUT create',
        previous: false,
        write: (request, text) => request.put(`/4_0_0/DocumentReference/${ID}`).send(documentReference(text)).set(getHeaders())
    },
    {
        name: '$merge insert',
        previous: false,
        write: (request, text) => request.post(`/4_0_0/DocumentReference/${ID}/$merge`).send(documentReference(text)).set(getHeaders())
    },
    {
        name: 'PUT replace',
        previous: true,
        write: (request, text) => request.put(`/4_0_0/DocumentReference/${ID}`).send(documentReference(text)).set(getHeaders())
    },
    {
        name: '$merge update',
        previous: true,
        write: (request, text) => request.post(`/4_0_0/DocumentReference/${ID}/$merge`).send(documentReference(text)).set(getHeaders())
    },
    {
        name: 'PATCH replace',
        previous: true,
        write: (request, text) => request
            .patch(`/4_0_0/DocumentReference/${ID}`)
            .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })
            .send([{ op: 'replace', path: '/content/0/attachment/data', value: b64(text) }])
    }
];

const seedAsync = async (request) => {
    await request.put(`/4_0_0/DocumentReference/${ID}`).send(documentReference(ORIGINAL)).set(getHeaders()).expect(201);
    await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 20 });
    getTestContainer().attachmentScanner.requests.length = 0;
};

/**
 * Selects the old or the new write path for the next request.
 */
const useWritePath = (path) => {
    process.env.WRITE_PIPELINE_OPERATIONS = PATHS.find(([name]) => name === path)[1];
};

/**
 * Forgets what the shared fake scanner recorded and was scripted to answer.
 */
const resetScanner = () => {
    const scanner = getTestContainer().attachmentScanner;
    scanner.requests.length = 0;
    scanner.script = {};
};


module.exports = {
    PATHS,
    ORIGINAL,
    REPLACEMENT,
    ID,
    OPERATIONS,
    b64,
    sha,
    documentReference,
    countGridFsFilesAsync,
    gridFsStateAsync,
    storedDataAsync,
    seedAsync,
    useWritePath,
    resetScanner
};
