const { isUuid, generateUUIDv5 } = require('./uid.util');
const { assertIsValid } = require('./assertType');
const { IdentifierSystem } = require('./identifierSystem');
const { SecurityTagSystem } = require('./securityTagSystem');

/**
 * Adds `_uuid`, `_sourceId` and `_sourceAssigningAuthority` to a Reference in place, and removes
 * the extensions that carry those same three values. A reference with no `reference` string is
 * returned unchanged. The reference's own `_sourceAssigningAuthority` is used when it has one,
 * and an `id|authority` value overrides both.
 *
 * @param {Object} reference
 * @param {string} sourceAssigningAuthority sourceAssigningAuthority of the resource that holds the reference
 * @returns {Object} the same reference
 */
function enrichReference({ reference, sourceAssigningAuthority }) {
    assertIsValid(sourceAssigningAuthority, 'sourceAssigningAuthority is null');
    const referenceValue = reference.reference;
    if (!referenceValue) {
        return reference;
    }

    const referenceParts = referenceValue.split('/');
    const referenceResourceType = referenceParts.length > 1 ? referenceParts[0] : null;
    let referenceId = referenceParts.slice(-1)[0];

    if (referenceId.includes('|')) {
        const parts = referenceId.split('|');
        referenceId = parts[0];
        sourceAssigningAuthority = parts[1];
    } else if (reference._sourceAssigningAuthority) {
        sourceAssigningAuthority = reference._sourceAssigningAuthority;
    }

    const uuid = isUuid(referenceId)
        ? referenceId
        : generateUUIDv5(`${referenceId}|${sourceAssigningAuthority}`);

    const resourcePrefix = referenceResourceType ? `${referenceResourceType}/` : '';
    reference._uuid = resourcePrefix + uuid;
    reference._sourceId = resourcePrefix + referenceId;
    reference._sourceAssigningAuthority = sourceAssigningAuthority;

    if (reference.extension && reference.extension.length > 0) {
        const excludedUrls = [
            IdentifierSystem.uuid,
            IdentifierSystem.sourceId,
            SecurityTagSystem.sourceAssigningAuthority
        ];
        reference.extension = reference.extension.filter((ext) => !excludedUrls.includes(ext.url));
        if (reference.extension.length === 0) {
            delete reference.extension;
        }
    }

    return reference;
}

/**
 * Enriches member entity references with _uuid, _sourceId, and _sourceAssigningAuthority.
 * Replicates `enrichReference` for flows that bypass the write serializer's
 * reference enrichment (PATCH member writes, diff-computed removals).
 *
 * @param {Array<Object>} members - Member objects with entity.reference
 * @param {string} resourceSourceAssigningAuthority - sourceAssigningAuthority from the parent resource
 */
function enrichMemberReferences(members, resourceSourceAssigningAuthority) {
    for (const member of members) {
        if (!member.entity?.reference) {
            continue;
        }

        // Skip if already enriched
        if (member.entity._uuid && member.entity._sourceId && member.entity._sourceAssigningAuthority) {
            continue;
        }

        const referenceValue = member.entity.reference;
        const referenceParts = referenceValue.split('/');
        const referenceResourceType = referenceParts.length > 1 ? referenceParts[0] : null;
        let referenceId = referenceParts.slice(-1)[0];
        let sourceAssigningAuthority = resourceSourceAssigningAuthority;

        // If sourceAssigningAuthority is in the reference, extract it
        if (referenceId.includes('|')) {
            const parts = referenceId.split('|');
            referenceId = parts[0];
            sourceAssigningAuthority = parts[1];
        }

        // Generate UUID: use as-is if already a UUID, otherwise generate UUIDv5
        let uuid;
        if (isUuid(referenceId)) {
            uuid = referenceId;
        } else {
            uuid = generateUUIDv5(`${referenceId}|${sourceAssigningAuthority}`);
        }

        const resourcePrefix = referenceResourceType ? `${referenceResourceType}/` : '';
        member.entity._uuid = resourcePrefix + uuid;
        member.entity._sourceId = resourcePrefix + referenceId;
        member.entity._sourceAssigningAuthority = sourceAssigningAuthority;
    }
}

module.exports = { enrichMemberReferences, enrichReference };
