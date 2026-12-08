const crypto = require('crypto');
const { AttachmentScanError } = require('./attachmentScanError');
const { computeContentHashAsync } = require('../utils/contentHash');
const fieldTypes = require('../fhir/fhir-generated.field-types.json');

/**
 * The resource types whose attachment bytes are scanned.
 */
const SCANNED_RESOURCE_TYPES = Object.freeze(['Binary', 'DocumentReference']);

const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE64_BODY_PATTERN = /^[A-Za-z0-9+/]*$/;
const HASH_CHUNK_BYTES = 1024 * 1024;
/** Characters handled per step before yielding; a multiple of four so a slice decodes on its own. */
const SLICE_CHARS = 4 * 1024 * 1024;

/**
 * Whether the element at a FHIR path (for example `DocumentReference.content.attachment`) is an
 * Attachment (or Signature) or a base64Binary, according to the generated field types. Selecting by type means a
 * `data` element of another type (`SampledData.data`) is not mistaken for attachment bytes.
 *
 * The generated types do not reach a recursive element (`Parameters.parameter.part`,
 * `QuestionnaireResponse.item.item`) or an `Extension` at any depth, so a choice element is also
 * recognised by its name: `value[x]`, `content[x]` and the like end in the name of their type
 * (`valueAttachment`, `valueSignature`, `valueBase64Binary`), which is the type.
 * @param {string} fhirPath
 * @param {string} key the element name
 * @returns {{isAttachment: boolean, isBase64: boolean}}
 */
function typeOfElement (fhirPath, key) {
    const code = fieldTypes[fhirPath]?.code;
    // a Signature has its bytes in `data`, like an Attachment
    return {
        isAttachment: code === 'Attachment' || code === 'Signature' || /[a-z](Attachment|Signature)$/.test(key),
        isBase64: code === 'base64Binary' || /[a-z]Base64Binary$/.test(key)
    };
}

/**
 * Yields every inline attachment byte string of a resource, with its concrete JSON pointer, by
 * FHIR type: an element typed Attachment contributes its `data`, an element typed base64Binary
 * (`Binary.data`) contributes itself, a choice element named for those types (in an extension at any
 * depth or any other element) is found by its name, and a contained resource is walked as its own
 * resource type.
 * @param {*} node
 * @param {string} fhirPath dotted FHIR path without indexes, for example `DocumentReference.content`
 * @param {string} path JSON pointer
 * @returns {Generator<{path: string, parent: Object, key: string}>}
 */
function * walk (node, fhirPath, path = '') {
    if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
            yield * walk(node[i], fhirPath, `${path}/${i}`);
        }
        return;
    }
    if (node === null || typeof node !== 'object') {
        return;
    }
    // A resource nested in another element (`Bundle.entry.resource`, `Parameters.parameter.resource`) is
    // typed by its own resource type, not by the path to it
    if (typeof node.resourceType === 'string' && node.resourceType !== fhirPath) {
        fhirPath = node.resourceType;
    }
    for (const key of Object.keys(node)) {
        const value = node[key];
        if (key === 'contained' && Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) {
                const contained = value[i];
                if (typeof contained?.resourceType === 'string') {
                    yield * walk(contained, contained.resourceType, `${path}/contained/${i}`);
                }
            }
            continue;
        }
        const childPath = `${fhirPath}.${key}`;
        const { isAttachment, isBase64 } = typeOfElement(childPath, key);
        if (isBase64 && typeof value === 'string') {
            yield { path: `${path}/${key}`, parent: node, key };
        } else if (isAttachment) {
            const attachments = Array.isArray(value) ? value : [value];
            for (let i = 0; i < attachments.length; i++) {
                const attachment = attachments[i];
                const pointer = Array.isArray(value) ? `${path}/${key}/${i}` : `${path}/${key}`;
                if (typeof attachment?.data === 'string') {
                    yield { path: `${pointer}/data`, parent: attachment, key: 'data' };
                }
                // an attachment's own extensions can carry bytes too
                for (const extensionKey of ['extension', 'modifierExtension']) {
                    yield * walk(attachment?.[extensionKey], `${childPath}.${extensionKey}`, `${pointer}/${extensionKey}`);
                }
            }
        } else {
            yield * walk(value, childPath, `${path}/${key}`);
        }
    }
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
 * Lists every inline byte string of a resource with its JSON pointer. Synchronous and free of I/O:
 * the strings are immutable, so the list stays valid when the resource is changed afterwards (for
 * example when its bytes are moved to GridFS).
 * @param {Object} resource
 * @returns {Array<{path: string, base64: string}>}
 */
function listLeaves (resource) {
    if (!SCANNED_RESOURCE_TYPES.includes(resource?.resourceType)) {
        return [];
    }
    return Array.from(walk(resource, resource.resourceType), ({ path, parent, key }) => ({ path, base64: parent[key] }));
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
 * @param {Array<{path: string, base64: string}>} [params.candidates] the leaves as `listLeaves` returned them earlier
 *        (so a resource that is changed afterwards is not read again); by default read from `resource` now
 * @param {number} [params.maxBytes] a leaf whose decoded size is over this is never compared with a stored read
 * @param {number} [params.maxLeaves] once this many leaves are kept, no stored read is made
 * @param {function(Object): Promise<Object|null>} [params.hydrateStoredAsync] returns a copy of the stored
 *        resource with its attachment bytes read back in; called at most once, and only when an
 *        incoming leaf could not otherwise be compared (the stored attachment keeps only a file id). It resolves
 *        to null when the stored bytes are too large to read back: those leaves are then scanned, not skipped
 * @returns {Promise<Array<{path: string, base64: string}>>}
 */
async function collectLeavesAsync ({
    resource, storedResource, hydrateStoredAsync, maxBytes = Infinity, maxLeaves = Infinity, candidates
}) {
    if (!SCANNED_RESOURCE_TYPES.includes(resource?.resourceType)) {
        return [];
    }
    const leaves = [];
    let comparedWith = storedResource;
    // set when the stored version could not be read back (too large): its leaves are scanned, not skipped
    let storedNotComparable = false;
    {
        for (const { path, base64 } of candidates ?? listLeaves(resource)) {
            if (typeof base64 !== 'string' || base64.length === 0) {
                continue;
            }
            if (comparedWith && await isUnchangedAsync({ base64, path, resource, storedResource: comparedWith })) {
                continue;
            }
            if (
                hydrateStoredAsync && !storedNotComparable && comparedWith === storedResource &&
                // a leaf or resource over the limits is rejected anyway: do not read GridFS for it
                leaves.length < maxLeaves && Math.floor((base64.length * 3) / 4) <= maxBytes &&
                hasStoredFileAt({ storedResource, path })
            ) {
                // the stored bytes are in GridFS: read them once and compare with those
                const hydrated = await hydrateStoredAsync(storedResource);
                if (hydrated === null || hydrated === undefined) {
                    storedNotComparable = true;
                } else {
                    comparedWith = hydrated;
                    if (await isUnchangedAsync({ base64, path, resource, storedResource: comparedWith })) {
                        continue;
                    }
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

const yieldToEventLoopAsync = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Removes whitespace slice by slice, yielding between slices so a large value does not hold the
 * event loop for one long pass.
 * @param {string} base64
 * @returns {Promise<string>}
 */
async function stripWhitespaceAsync (base64) {
    if (base64.length <= SLICE_CHARS) {
        return base64.replace(/\s+/g, '');
    }
    const parts = [];
    for (let offset = 0; offset < base64.length; offset += SLICE_CHARS) {
        parts.push(base64.slice(offset, offset + SLICE_CHARS).replace(/\s+/g, ''));
        await yieldToEventLoopAsync();
    }
    return parts.join('');
}

/**
 * Decodes one leaf and hashes the decoded bytes. Throws ATTACHMENT_INVALID for anything that is not
 * well-formed standard base64 (whitespace is ignored). Whitespace removal, validation, decoding and
 * hashing all work in slices that yield to the event loop, so a large attachment does not stall
 * other requests.
 * @param {string} base64
 * @returns {Promise<{bytes: Buffer, sha256: string}>}
 */
async function decodeLeaf (base64) {
    const stripped = await stripWhitespaceAsync(base64);
    // The server's own schema accepts unpadded standard base64, so add the padding it leaves out. A
    // length of 1 more than a multiple of four cannot be decoded at all.
    const padding = stripped.includes('=') ? '' : '='.repeat((4 - (stripped.length % 4)) % 4);
    const compact = stripped + padding;
    if (stripped.length === 0 || stripped.length % 4 === 1 || compact.length % 4 !== 0) {
        throw AttachmentScanError.fromOutcome('invalid');
    }
    // SLICE_CHARS is a multiple of four, so every slice but the last decodes on its own
    const parts = [];
    for (let offset = 0; offset < compact.length; offset += SLICE_CHARS) {
        const slice = compact.slice(offset, offset + SLICE_CHARS);
        const isLast = offset + SLICE_CHARS >= compact.length;
        if (!(isLast ? BASE64_PATTERN : BASE64_BODY_PATTERN).test(slice)) {
            throw AttachmentScanError.fromOutcome('invalid');
        }
        parts.push(Buffer.from(slice, 'base64'));
        if (!isLast) {
            await yieldToEventLoopAsync();
        }
    }
    const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts);
    const hash = crypto.createHash('sha256');
    for (let offset = 0; offset < bytes.length; offset += HASH_CHUNK_BYTES) {
        hash.update(bytes.subarray(offset, offset + HASH_CHUNK_BYTES));
        if (offset + HASH_CHUNK_BYTES < bytes.length) {
            await yieldToEventLoopAsync();
        }
    }
    return { bytes, sha256: hash.digest('hex') };
}

module.exports = { collectLeavesAsync, listLeaves, decodeLeaf, SCANNED_RESOURCE_TYPES };
