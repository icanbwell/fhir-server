const crypto = require('crypto');
const { AttachmentScanError } = require('./attachmentScanError');
const { computeContentHashAsync } = require('../utils/contentHash');

/**
 * The inline `data` fields that are scanned, per resource type, as JSON pointers where `[]` means
 * every element of an array. These are the same attachment paths DocumentReference stores in GridFS
 * (`generated.databaseAttachmentResources.json`) plus Binary's `/data` (`base64DataResources.json`).
 */
const DATA_PATHS = Object.freeze({
    Binary: ['/data'],
    DocumentReference: [
        '/content/[]/attachment/data',
        '/extension/[]/valueAttachment/data',
        '/modifierExtension/[]/valueAttachment/data'
    ]
});

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const HASH_CHUNK_BYTES = 1024 * 1024;

/**
 * Yields every value found at a pointer, with the concrete pointer (array indexes filled in).
 * @param {Object} root
 * @param {string} pointer
 * @returns {Generator<{path: string, parent: Object, key: string}>}
 */
function * walk (root, pointer) {
    const segments = pointer.split('/').filter((segment) => segment.length > 0);
    function * step (node, index, path) {
        const segment = segments[index];
        if (node === null || typeof node !== 'object') {
            return;
        }
        if (index === segments.length - 1) {
            yield { path: `${path}/${segment}`, parent: node, key: segment };
            return;
        }
        if (segments[index + 1] === '[]') {
            const array = node[segment];
            if (Array.isArray(array)) {
                for (let i = 0; i < array.length; i++) {
                    yield * step(array[i], index + 2, `${path}/${segment}/${i}`);
                }
            }
            return;
        }
        yield * step(node[segment], index + 1, `${path}/${segment}`);
    }
    yield * step(root, 0, '');
}

/**
 * The value at a concrete pointer such as `/content/1/attachment/data`.
 * @param {Object} root
 * @param {string} path
 * @returns {*}
 */
function valueAt (root, path) {
    return path
        .split('/')
        .filter((segment) => segment.length > 0)
        .reduce((node, segment) => (node === null || node === undefined ? undefined : node[segment]), root);
}

/**
 * Finds the inline attachment bytes of a resource that have to be scanned. A leaf is skipped when
 * the stored version has the same bytes at the same path: a Binary whose `_blobMeta.hash` equals the
 * content hash of the incoming value, or any leaf whose stored `data` string is identical. A leaf
 * that cannot be compared with the stored value (for example a stored attachment that only has a
 * `_file_id`) is kept.
 * @param {Object} params
 * @param {Object} params.resource the incoming resource
 * @param {Object} [params.storedResource] the stored version, if any
 * @param {function(Object): Promise<Object>} [params.hydrateStoredAsync] returns a copy of the stored
 *        resource with its attachment bytes read back in; called at most once, and only when an
 *        incoming leaf could not otherwise be compared (the stored attachment keeps only a file id)
 * @returns {Promise<Array<{path: string, base64: string}>>}
 */
async function collectLeavesAsync ({ resource, storedResource, hydrateStoredAsync }) {
    const pointers = DATA_PATHS[resource?.resourceType];
    if (!pointers) {
        return [];
    }
    const leaves = [];
    let comparedWith = storedResource;
    for (const pointer of pointers) {
        for (const { path, parent, key } of walk(resource, pointer)) {
            const base64 = parent[key];
            if (typeof base64 !== 'string' || base64.length === 0) {
                continue;
            }
            if (comparedWith && await isUnchangedAsync({ base64, path, resource, storedResource: comparedWith })) {
                continue;
            }
            if (
                hydrateStoredAsync && comparedWith === storedResource &&
                hasStoredFileAt({ storedResource, path })
            ) {
                // the stored bytes are in GridFS: read them once and compare with those
                comparedWith = await hydrateStoredAsync(storedResource);
                if (await isUnchangedAsync({ base64, path, resource, storedResource: comparedWith })) {
                    continue;
                }
            }
            leaves.push({ path, base64 });
        }
    }
    return leaves;
}

function hasStoredFileAt ({ storedResource, path }) {
    const dataParent = valueAt(storedResource, path.replace(/\/data$/, ''));
    return !!dataParent && typeof dataParent === 'object' && dataParent._file_id !== undefined;
}

async function isUnchangedAsync ({ base64, path, resource, storedResource }) {
    if (resource.resourceType === 'Binary') {
        const hash = storedResource._blobMeta?.hash;
        if (hash && hash === await computeContentHashAsync(base64)) {
            return true;
        }
    }
    return valueAt(storedResource, path) === base64;
}

/**
 * Decodes one leaf and hashes the decoded bytes. Throws ATTACHMENT_INVALID for anything that is not
 * well-formed standard base64 (whitespace is ignored). The hash is taken in chunks that yield to the
 * event loop so a large attachment does not stall other requests.
 * @param {string} base64
 * @returns {Promise<{bytes: Buffer, sha256: string}>}
 */
async function decodeLeaf (base64) {
    const compact = base64.replace(/\s+/g, '');
    if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
        throw AttachmentScanError.fromOutcome('invalid');
    }
    const bytes = Buffer.from(compact, 'base64');
    const hash = crypto.createHash('sha256');
    for (let offset = 0; offset < bytes.length; offset += HASH_CHUNK_BYTES) {
        hash.update(bytes.subarray(offset, offset + HASH_CHUNK_BYTES));
        if (offset + HASH_CHUNK_BYTES < bytes.length) {
            await new Promise((resolve) => setImmediate(resolve));
        }
    }
    return { bytes, sha256: hash.digest('hex') };
}

module.exports = { collectLeavesAsync, decodeLeaf, DATA_PATHS };
