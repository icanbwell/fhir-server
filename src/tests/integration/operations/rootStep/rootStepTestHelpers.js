const { getTestContainer, getHeaders, getHeadersJsonPatch } = require('../../common');
const { SecurityTagSystem } = require('../../../../utils/securityTagSystem');

const MAX_WAIT_SECONDS = 20;

/**
 * Builds a security tag of one of the b.well tag systems.
 * @param {'access'|'owner'|'sourceAssigningAuthority'} kind
 * @param {string} code
 * @returns {{system: string, code: string}}
 */
const tag = (kind, code) => ({ system: SecurityTagSystem[`${kind}`], code });

/**
 * Returns the codes of the tags of one kind, in order.
 * @param {Object} resource
 * @param {'access'|'owner'|'sourceAssigningAuthority'} kind
 * @returns {string[]}
 */
const codesOf = (resource, kind) =>
    resource.meta.security
        .filter((entry) => entry.system === SecurityTagSystem[`${kind}`])
        .map((entry) => entry.code);

/**
 * Returns the MongoDB collection of a resource type.
 * @param {string} resourceType
 * @returns {Promise<import('mongodb').Collection>}
 */
const collectionOfAsync = async (resourceType) => {
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    return db.collection(`${resourceType}_4_0_0`);
};

/**
 * Inserts a copy of the document straight into MongoDB, as an older version of the server saved it.
 * @param {Object} document
 * @returns {Promise<void>}
 */
const insertStoredAsync = async (document) => {
    const collection = await collectionOfAsync(document.resourceType);
    await collection.insertOne(structuredClone(document));
};

/**
 * Reads the stored document with the `_uuid` straight from MongoDB.
 * @param {string} resourceType
 * @param {string} uuid
 * @returns {Promise<Object|null>}
 */
const readStoredAsync = async (resourceType, uuid) =>
    (await collectionOfAsync(resourceType)).findOne({ _uuid: uuid });

/**
 * Waits for the post-request tasks of a write, so they do not run during the next request.
 * @returns {Promise<void>}
 */
const waitForPostRequestTasksAsync = async () => {
    await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({
        timeoutInSeconds: MAX_WAIT_SECONDS
    });
};

/**
 * Sends the write and waits for its post-request tasks.
 * @param {import('supertest').Test} pendingRequest
 * @returns {Promise<import('supertest').Response>}
 */
const sendAndWaitAsync = async (pendingRequest) => {
    const response = await pendingRequest;
    await waitForPostRequestTasksAsync();
    return response;
};

/**
 * Sends the resource as a PUT to its id.
 * @param {import('supertest').SuperTest} request
 * @param {Object} resource
 * @returns {Promise<import('supertest').Response>}
 */
const putAsync = (request, resource) =>
    sendAndWaitAsync(
        request.put(`/4_0_0/${resource.resourceType}/${resource.id}`).send(resource).set(getHeaders())
    );

/**
 * Sends one resource, or a list of resources of one type, as a `$merge`.
 * @param {import('supertest').SuperTest} request
 * @param {Object|Object[]} body
 * @param {string} [query]
 * @returns {Promise<import('supertest').Response>}
 */
const mergeAsync = (request, body, query = '') => {
    const { resourceType } = Array.isArray(body) ? body[0] : body;
    return sendAndWaitAsync(
        request.post(`/4_0_0/${resourceType}/$merge${query}`).send(body).set(getHeaders())
    );
};

/**
 * Sends the operations as a JSON Patch of the resource.
 * @param {import('supertest').SuperTest} request
 * @param {{resourceType: string, id: string}} target
 * @param {Object[]} operations
 * @returns {Promise<import('supertest').Response>}
 */
const patchAsync = (request, { resourceType, id }, operations) =>
    sendAndWaitAsync(
        request.patch(`/4_0_0/${resourceType}/${id}`).send(operations).set(getHeadersJsonPatch())
    );

module.exports = {
    tag,
    codesOf,
    collectionOfAsync,
    insertStoredAsync,
    readStoredAsync,
    sendAndWaitAsync,
    putAsync,
    mergeAsync,
    patchAsync
};
