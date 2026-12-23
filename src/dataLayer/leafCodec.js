/**
 * How the value of an externalized leaf becomes bytes in cloud storage and back.
 *
 * A string leaf (`Binary.data`, a base64 payload) is stored as is. A leaf that holds a structure
 * (`Composition.section`, an array) is stored as canonical JSON: keys sorted at every level, so the
 * same content always produces the same bytes and the same content hash whatever the key order in the
 * request or in MongoDB.
 */

/**
 * JSON.stringify with object keys sorted at every level. Array order is kept.
 * @param {*} value
 * @returns {string}
 */
function canonicalStringify (value) {
    return JSON.stringify(sortKeysDeep(value));
}

/**
 * @param {*} value
 * @returns {*} a copy whose plain objects have their keys in sorted order
 */
function sortKeysDeep (value) {
    if (Array.isArray(value)) {
        return value.map(sortKeysDeep);
    }
    if (value !== null && typeof value === 'object' && typeof value.toJSON !== 'function') {
        // a null-prototype target so an own `__proto__` key is data, not a prototype change
        const sorted = Object.create(null);
        for (const key of Object.keys(value).sort()) {
            sorted[key] = sortKeysDeep(value[key]);
        }
        return sorted;
    }
    if (value !== null && typeof value === 'object') {
        return sortKeysDeep(value.toJSON());
    }
    return value;
}

/**
 * Codec for a leaf stored as it is (a string).
 * @type {{kind: string, sticky: boolean, serialize: function(string): string, deserialize: function(string): string}}
 */
const STRING_LEAF_CODEC = Object.freeze({
    kind: 'string',
    // a string leaf goes back inline below the threshold
    sticky: false,
    serialize: (value) => value,
    deserialize: (text) => text
});

/**
 * Codec for a leaf that holds a structure, stored as canonical JSON.
 * @type {{kind: string, sticky: boolean, serialize: function(*): string, deserialize: function(string): *}}
 */
const JSON_LEAF_CODEC = Object.freeze({
    kind: 'json',
    // once in cloud storage it stays there, even if the value later shrinks
    sticky: true,
    serialize: canonicalStringify,
    deserialize: (text) => JSON.parse(text)
});

/**
 * The only leaves that hold a structure instead of a string, keyed `ResourceType:/dataPath`.
 * Everything else configured in base64DataResources.json is a string leaf.
 * @type {Set<string>}
 */
const JSON_LEAVES = new Set(['Composition:/section']);

/**
 * @param {string} resourceType
 * @param {string} dataPath JSON pointer of the leaf, as written in base64DataResources.json
 * @returns {typeof STRING_LEAF_CODEC | typeof JSON_LEAF_CODEC}
 */
function codecFor (resourceType, dataPath) {
    return JSON_LEAVES.has(`${resourceType}:${dataPath}`) ? JSON_LEAF_CODEC : STRING_LEAF_CODEC;
}

module.exports = { canonicalStringify, codecFor, STRING_LEAF_CODEC, JSON_LEAF_CODEC };
