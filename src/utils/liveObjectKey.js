const base64DataResources = require('../dataLayer/base64DataResources.json');

/**
 * Keys of the live bucket, in one place and without any dependency on a running service, so the
 * write path, the read path, the clean-up and a migration script all build and read them alike.
 *
 *   `{Type}_4_0_0/{uuid}/{ms}`
 *       a value that is not in an array (`Binary.data`), and the form used before objects were
 *       kept per attachment
 *   `{Type}_4_0_0/{uuid}/{path}/{ms}`
 *       an attachment, e.g. `.../content/0/attachment/{ms}`
 *
 * `{path}` is the concrete path of the attachment (indices filled in), taken from the configured
 * `dataPath`s, never from a client: only those shapes are accepted, so a key can not leave the
 * `{Type}_4_0_0/{uuid}/` prefix of its resource.
 */

class InvalidLiveObjectPathError extends Error {
    /**
     * @param {string} message
     * @param {Object} [args]
     */
    constructor (message, args = {}) {
        super(message);
        this.name = 'InvalidLiveObjectPathError';
        this.args = args;
    }
}

/**
 * The shapes of a path per resource type, built once per configuration from its entries: a
 * `dataPath` with a "[]" in it gives the path of its leaf's parent, with "[]" standing for an
 * index. A type with no "[]" in any path (Binary) has no shape, so it has no path.
 * @type {WeakMap<Object, Map<string, RegExp[]>>}
 */
const PATTERNS_BY_CONFIG = new WeakMap();

/**
 * @param {Object} resources - `resourceType -> [{ dataPath, blobMetaPath }]`
 * @returns {Map<string, RegExp[]>}
 */
function allowedPatternsOf (resources) {
    if (!PATTERNS_BY_CONFIG.has(resources)) {
        const INDEX = '(?:0|[1-9]\\d*)';
        const toSource = (segment) => (segment === '[]' ? INDEX : escapeRegExp(segment));
        const patternsOf = (entries) => entries
            .map((entry) => entry.dataPath.split('/').filter((segment) => segment !== ''))
            .filter((segments) => segments.includes('[]'))
            .map((segments) => new RegExp(`^${segments.slice(0, -1).map(toSource).join('/')}$`));
        PATTERNS_BY_CONFIG.set(
            resources,
            new Map(Object.entries(resources).map(([type, entries]) => [type, patternsOf(entries)]))
        );
    }
    return PATTERNS_BY_CONFIG.get(resources);
}

/**
 * The uuid is one segment of the key: no "/", and not "." or ".." (nothing that could take a key
 * out of the folder of its resource). A dot inside it is allowed: the server takes an id as the
 * `_uuid` when `isUuid` finds a uuid in it, and an id may hold dots. It is the server's own
 * `_uuid`; this is not a check that it is a uuid, which `isUuid` does too loosely to serve as the
 * guard here.
 */
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;
const FOLDER_SEGMENTS = new Set(['.', '..']);

/**
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp (text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * @param {string} resourceType
 * @param {string} path
 * @param {Object} [resources] - the configured paths; `base64DataResources.json` unless given
 * @returns {boolean} true if `path` is the path of an attachment of a configured shape
 */
function isValidLeafPath (resourceType, path, resources = base64DataResources) {
    const patterns = allowedPatternsOf(resources).get(resourceType);
    return typeof path === 'string' && !!patterns && patterns.some((pattern) => pattern.test(path));
}

/**
 * @param {string} resourceType
 * @param {string} uuid
 * @param {Object} [resources] - the configured paths; `base64DataResources.json` unless given
 * @returns {string} `{Type}_4_0_0/{uuid}/`
 * @throws {InvalidLiveObjectPathError} for a type that is not configured or a uuid that is not one
 */
function buildLiveFolderKey ({ resourceType, uuid }, resources = base64DataResources) {
    if (!allowedPatternsOf(resources).has(resourceType)) {
        throw new InvalidLiveObjectPathError(
            'Resource type has no live objects', { resourceType }
        );
    }
    if (typeof uuid !== 'string' || !SAFE_SEGMENT.test(uuid) || FOLDER_SEGMENTS.has(uuid)) {
        throw new InvalidLiveObjectPathError('Live object key needs the uuid of the resource', {
            resourceType
        });
    }
    return `${resourceType}_4_0_0/${uuid}/`;
}

/**
 * @param {string} resourceType
 * @param {string} uuid
 * @param {string} path - the path of the attachment, see `resolveLeafPath`
 * @returns {string} `{Type}_4_0_0/{uuid}/{path}/`: holds the keys of that attachment and no others
 * @throws {InvalidLiveObjectPathError}
 */
function buildAttachmentFolderKey ({ resourceType, uuid, path }, resources = base64DataResources) {
    const folder = buildLiveFolderKey({ resourceType, uuid }, resources);
    if (!isValidLeafPath(resourceType, path, resources)) {
        throw new InvalidLiveObjectPathError(
            'Live object path is not a configured attachment path', { resourceType, path }
        );
    }
    return `${folder}${path}/`;
}

/**
 * @param {string} resourceType
 * @param {string} uuid
 * @param {string|null|undefined} [path] - absent for a value that is not in an array
 * @param {number} ms - epoch milliseconds the object was stored under
 * @returns {string}
 * @throws {InvalidLiveObjectPathError} for a path that is not configured, a uuid that is not
 *         one, or ms that is not a non-negative integer
 */
function buildLiveKey ({ resourceType, uuid, path, ms }, resources = base64DataResources) {
    const folder = path === undefined || path === null
        ? buildLiveFolderKey({ resourceType, uuid }, resources)
        : buildAttachmentFolderKey({ resourceType, uuid, path }, resources);
    if (typeof ms !== 'number' || !Number.isSafeInteger(ms) || ms < 0) {
        throw new InvalidLiveObjectPathError('Live object key needs a timestamp in milliseconds', {
            resourceType
        });
    }
    return `${folder}${ms}`;
}

/**
 * Reads a key listed under a resource's folder. Anything that is not a key built by `buildLiveKey`
 * for this very resource (another uuid or type, a path that is not configured, a tail that is not a
 * number) gives null, so it is never taken for an object of the resource and never deleted.
 * @param {string} key
 * @param {string} resourceType
 * @param {string} uuid
 * @returns {{path: string|null, ms: number}|null}
 */
function parseLiveKey (key, { resourceType, uuid }, resources = base64DataResources) {
    let folder;
    try {
        folder = buildLiveFolderKey({ resourceType, uuid }, resources);
    } catch (e) {
        return null;
    }
    if (typeof key !== 'string' || !key.startsWith(folder)) {
        return null;
    }
    const match = /^(?:(.+)\/)?(\d+)$/.exec(key.slice(folder.length));
    if (!match) {
        return null;
    }
    const ms = parseInt(match[2], 10);
    if (!Number.isSafeInteger(ms)) {
        return null;
    }
    const path = match[1] === undefined ? null : match[1];
    if (path !== null && !isValidLeafPath(resourceType, path, resources)) {
        return null;
    }
    return { path, ms };
}

/**
 * The path of the attachment a configured leaf is on: the leaf's parent, with each "[]" replaced by
 * its index. Null when the leaf is not in an array (`Binary.data`). Does not check the result; the
 * builders do.
 * @param {string[]} dataSegments - the parsed `dataPath`, e.g.
 *        `['content', '[]', 'attachment', 'data']`
 * @param {number[]} indices - one index per "[]", left to right
 * @returns {string|null} e.g. `content/0/attachment`
 */
function resolveLeafPath (dataSegments, indices) {
    if (!dataSegments.includes('[]')) {
        return null;
    }
    let next = 0;
    return dataSegments
        .slice(0, -1)
        .map((segment) => (segment === '[]' ? String(indices[next++]) : segment))
        .join('/');
}

module.exports = {
    InvalidLiveObjectPathError,
    buildAttachmentFolderKey,
    buildLiveFolderKey,
    buildLiveKey,
    isValidLeafPath,
    parseLiveKey,
    resolveLeafPath
};
