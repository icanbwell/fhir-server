const { isUuid, generateUUID, generateUUIDv5 } = require('../../utils/uid.util');
const { assertIsValid } = require('../../utils/assertType');
const { IdentifierSystem } = require('../../utils/identifierSystem');
const { SecurityTagSystem } = require('../../utils/securityTagSystem');

/**
 * @typedef {import('../../utils/configManager').ConfigManager} ConfigManager
 */

/**
 * Builds a security tag. It gets a coding id made from the system and code only if the config lists
 * the resource type, or `Resource`.
 * @param {Object} params
 * @param {string} params.system
 * @param {string} params.code
 * @param {string} params.resourceType
 * @param {ConfigManager} [params.configManager] without one, the tag gets no coding id
 * @returns {{system: string, code: string, id?: string}}
 */
function buildSecurityTag ({ system, code, resourceType, configManager }) {
    const tag = { system, code };
    const codingIdResourceTypes = configManager?.preSaveCodingIdUpdateResources ?? [];
    if (codingIdResourceTypes.includes(resourceType) || codingIdResourceTypes.includes('Resource')) {
        tag.id = generateUUIDv5(`${system}|${code}`);
    }
    return tag;
}

/**
 * The codes of the access, owner and sourceAssigningAuthority tags of a resource.
 * @typedef {Object} TagCodes
 * @property {string[]} access
 * @property {string[]} owner
 * @property {string[]} authority
 */

/**
 * Reads the codes of the access, owner and sourceAssigningAuthority tags in one pass.
 * @param {Object} resource
 * @returns {TagCodes}
 * @throws {TypeError} if `meta.security` is set and cannot be read as a list
 */
function tagCodesOf (resource) {
    const codes = { access: [], owner: [], authority: [] };
    for (const { system, code } of resource.meta?.security ?? []) {
        if (system === SecurityTagSystem.access) {
            codes.access.push(code);
        } else if (system === SecurityTagSystem.owner) {
            codes.owner.push(code);
        } else if (system === SecurityTagSystem.sourceAssigningAuthority) {
            codes.authority.push(code);
        }
    }
    return codes;
}

/**
 * Makes the internal `_access` field match the access tags. Searches use `_access`, so codes with no
 * access tag are removed, even when no access tag is left. It is not changed when `meta.security` is
 * not an array, because then the resource says nothing about access.
 * @param {Object} resource changed in place
 * @param {TagCodes} [codes] the codes of its tags, if the caller has them
 */
function setAccessColumn (resource, codes = tagCodesOf(resource)) {
    if (!Array.isArray(resource.meta?.security)) {
        return;
    }
    if (resource._access || codes.access.length > 0) {
        resource._access = Object.fromEntries(codes.access.map((code) => [code, 1]));
    }
}

/**
 * Adds an owner tag made from the first access tag if the resource has no owner tag.
 * @param {Object} params
 * @param {Object} params.resource changed in place
 * @param {ConfigManager} [params.configManager] says which resource types get a coding id on a new tag
 * @param {TagCodes} [params.codes] the codes of its tags, if the caller has them; gets the new one
 */
function addOwnerTag ({ resource, configManager, codes = tagCodesOf(resource) }) {
    if (codes.owner.length > 0 || codes.access.length === 0) {
        return;
    }
    const [code] = codes.access;
    codes.owner.push(code);
    resource.meta.security.push(
        buildSecurityTag({
            system: SecurityTagSystem.owner,
            code,
            resourceType: resource.resourceType,
            configManager
        })
    );
}

/**
 * Sets the internal `_sourceAssigningAuthority` field from the first sourceAssigningAuthority
 * tag. A resource with no such tag gets one made from its first owner tag.
 * @param {Object} params
 * @param {Object} params.resource changed in place
 * @param {ConfigManager} [params.configManager] says which resource types get a coding id on a new tag
 * @param {TagCodes} [params.codes] the codes of its tags, if the caller has them; gets the new one
 */
function setSourceAssigningAuthority ({ resource, configManager, codes = tagCodesOf(resource) }) {
    if (codes.authority.length === 0 && codes.owner.length > 0) {
        const [code] = codes.owner;
        codes.authority.push(code);
        resource.meta.security.push(
            buildSecurityTag({
                system: SecurityTagSystem.sourceAssigningAuthority,
                code,
                resourceType: resource.resourceType,
                configManager
            })
        );
    }
    if (codes.authority.length > 0) {
        resource._sourceAssigningAuthority = codes.authority[0];
    }
}

/**
 * Sets the internal `_uuid` field: the `id` if that is a uuid, a new uuid if there is no `id`, else a
 * uuid made from the `id` and `_sourceAssigningAuthority`.
 * @param {Object} resource changed in place
 * @throws {Error} if the `id` is not a uuid and there is no `_sourceAssigningAuthority`
 */
function setUuidColumn (resource) {
    if (isUuid(resource.id)) {
        resource._uuid = resource.id;
    } else if (!resource.id) {
        resource._uuid = generateUUID();
    } else {
        const sourceAssigningAuthority = resource._sourceAssigningAuthority;
        assertIsValid(
            sourceAssigningAuthority,
            `sourceAssigningAuthority is null for ${resource.resourceType}/${resource.id}`
        );
        resource._uuid = generateUUIDv5(`${resource.id}|${sourceAssigningAuthority}`);
    }
}

/**
 * Sets the source assigning authority, then the `_uuid`, which is made from it.
 * @param {Object} params
 * @param {Object} params.resource changed in place
 * @param {ConfigManager} [params.configManager] says which resource types get a coding id on a new tag
 * @throws {Error} if the `id` is not a uuid and the tags give no authority
 */
function setAuthorityAndUuid ({ resource, configManager }) {
    setSourceAssigningAuthority({ resource, configManager });
    setUuidColumn(resource);
}

/**
 * Removes the sourceId and uuid identifiers, which the `_sourceId` and `_uuid` fields replace, and
 * the `identifier` field when none is left.
 * @param {Object} resource changed in place
 */
function removeInternalIdentifiers (resource) {
    if (!Array.isArray(resource.identifier)) {
        return;
    }
    resource.identifier = resource.identifier.filter(
        ({ system }) => system !== IdentifierSystem.sourceId && system !== IdentifierSystem.uuid
    );
    if (resource.identifier.length === 0) {
        delete resource.identifier;
    }
}

/**
 * Sets every internal column and the owner and sourceAssigningAuthority tags, and removes the
 * identifiers the columns replace. The order matters: the owner tag may come from an access tag, the
 * authority from the owner tag, and `_uuid` from the authority.
 * @param {Object} params
 * @param {Object} params.resource changed in place
 * @param {ConfigManager} [params.configManager] says which resource types get a coding id on a new tag
 * @throws {Error} if the `id` is not a uuid and the tags give no authority
 */
function setInternalColumns ({ resource, configManager }) {
    const codes = tagCodesOf(resource);
    resource._sourceId ||= resource.id;
    setAccessColumn(resource, codes);
    addOwnerTag({ resource, configManager, codes });
    setSourceAssigningAuthority({ resource, configManager, codes });
    setUuidColumn(resource);
    removeInternalIdentifiers(resource);
}

/**
 * Returns a shallow copy of a stored document that has the owner and sourceAssigningAuthority
 * tags and the `_sourceAssigningAuthority` its own tags give it. A write reads the authority of the
 * stored document from this copy, so a document saved without them keeps the authority of its own
 * tenant, whatever the caller sends. The stored document is not changed. A document whose
 * `meta.security` is not an array is returned as it is.
 * @param {Object} params
 * @param {Object} params.stored
 * @param {ConfigManager} [params.configManager] says which resource types get a coding id on a new tag
 * @returns {Object}
 */
function withStoredAuthority ({ stored, configManager }) {
    if (!Array.isArray(stored.meta?.security)) {
        return stored;
    }
    const copy = { ...stored, meta: { ...stored.meta, security: [...stored.meta.security] } };
    const codes = tagCodesOf(copy);
    addOwnerTag({ resource: copy, configManager, codes });
    setSourceAssigningAuthority({ resource: copy, configManager, codes });
    return copy;
}

/**
 * Returns the document as it is when it has a `_uuid`, else a shallow copy with the `_uuid` its `id`
 * and its own tags give it. The document is not changed.
 * @param {Object} stored
 * @returns {Object}
 * @throws {Error} if the `id` is not a uuid and the document has no source assigning authority
 */
function withStoredUuid (stored) {
    if (stored._uuid) {
        return stored;
    }
    const copy = { ...withStoredAuthority({ stored }) };
    setUuidColumn(copy);
    return copy;
}

/**
 * Checks that the document has a source assigning authority, from its column or its own tags. A
 * document whose `id` is a uuid, or that has no `id`, needs none. The document is not changed.
 * @param {Object} stored
 * @throws {Error} if the document needs an authority and has none
 */
function assertHasStoredAuthority (stored) {
    if (!stored.id || isUuid(stored.id)) {
        return;
    }
    assertIsValid(
        withStoredAuthority({ stored })._sourceAssigningAuthority,
        `sourceAssigningAuthority is null for ${stored.resourceType}/${stored.id}`
    );
}

module.exports = {
    setAccessColumn,
    addOwnerTag,
    setSourceAssigningAuthority,
    setUuidColumn,
    setAuthorityAndUuid,
    setInternalColumns,
    withStoredAuthority,
    withStoredUuid,
    assertHasStoredAuthority
};
