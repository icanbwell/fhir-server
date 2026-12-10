/**
 * Which Group.member entries a token with a patient/ scope may see.
 *
 * The caller's patient ids are what PatientScopeManager.getPatientIdsFromScopeAsync returns for the
 * request: the proxy patient (`person.<personUuid>`) and every Patient reached through Person.link.
 * A member entry is the caller's when its entity is a Patient whose id is in that set. Ids are
 * resolved the way the patient filter resolves them, so the response filter cannot disagree with the
 * query filter about who the caller is.
 */
const { ReferenceParser } = require('./referenceParser');
const { isUuid, generateUUIDv5 } = require('./uid.util');
const { PERSON_PROXY_PREFIX } = require('../constants');

/**
 * The Patient id a parsed reference points at, or null when it is not a Patient reference.
 * A non-uuid id with a source assigning authority resolves to uuidv5(`<id>|<authority>`), as in
 * PatientScopeManager.getValueOfPropertyFromResource. Proxy patient ids (`person.<uuid>`) are kept as is.
 * @param {{resourceType: (string|undefined), id: (string|undefined), sourceAssigningAuthority: (string|undefined)}} parts
 * @returns {string|null}
 */
function getPatientIdFromReferenceParts ({ resourceType, id, sourceAssigningAuthority } = {}) {
    if (resourceType !== 'Patient' || !id) {
        return null;
    }
    if (sourceAssigningAuthority && !isUuid(id) && !id.startsWith(PERSON_PROXY_PREFIX)) {
        return generateUUIDv5(`${id}|${sourceAssigningAuthority}`);
    }
    return id;
}

/**
 * The Patient id a Group member entry points at, or null when it is not a Patient reference.
 * Reads `entity._uuid` (set on stored resources), falling back to `entity.reference`.
 * @param {Object|undefined} member
 * @returns {string|null}
 */
function getMemberPatientId (member) {
    const entity = member?.entity;
    if (!entity) {
        return null;
    }
    const reference = entity._uuid || entity.reference;
    if (typeof reference !== 'string' || !reference) {
        return null;
    }
    const { resourceType, id, sourceAssigningAuthority } = ReferenceParser.parseReference(reference);
    return getPatientIdFromReferenceParts({
        resourceType,
        id,
        sourceAssigningAuthority: sourceAssigningAuthority ||
            (entity._uuid ? undefined : entity._sourceAssigningAuthority)
    });
}

/**
 * Keeps only the caller's own member entries on a Group, in place, and makes `quantity` agree with
 * what is returned: the number of entries kept when the Group has a `member` array and a `quantity`,
 * removed when the Group has no `member` array. Any other resource is returned untouched.
 * @param {Object} params
 * @param {Object} params.group
 * @param {ReadonlySet<string>} params.patientIds
 * @returns {Object}
 */
function filterGroupMembersForPatientIds ({ group, patientIds }) {
    if (!group || group.resourceType !== 'Group') {
        return group;
    }
    if (!Array.isArray(group.member)) {
        delete group.quantity;
        return group;
    }
    group.member = group.member.filter((member) => {
        const patientId = getMemberPatientId(member);
        return patientId !== null && patientIds.has(patientId);
    });
    if (group.quantity !== undefined && group.quantity !== null) {
        group.quantity = group.member.length;
    }
    return group;
}

/**
 * GroupMember_4_0_0 rows store member.entity._uuid as `Patient/<id>`; maps the caller's patient ids
 * to those values so a roster read can be limited to them.
 * @param {ReadonlyArray<string>|undefined} patientIds
 * @returns {string[]|undefined} undefined when patientIds is undefined (the read is not limited)
 */
function getPatientMemberUuids (patientIds) {
    return patientIds?.map((id) => `Patient/${id}`);
}

module.exports = {
    getPatientIdFromReferenceParts,
    getMemberPatientId,
    filterGroupMembersForPatientIds,
    getPatientMemberUuids
};
