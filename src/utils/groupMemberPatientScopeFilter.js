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
const { QueryParameterValue } = require('../operations/query/queryParameterValue');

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

/**
 * The sourceId a `member` search value names when it is a Patient id with no source assigning
 * authority (`Patient/<sourceId>` or `<sourceId>`), or null for a uuid, a proxy patient id, a value
 * with an authority, or another resource type. Such a value cannot be resolved to a uuid without
 * knowing the authority.
 * @param {string} value
 * @returns {string|null}
 */
function getBareSourceIdOfMemberValue (value) {
    const { resourceType, id, sourceAssigningAuthority } = ReferenceParser.parseReference(value);
    if ((resourceType && resourceType !== 'Patient') || !id || sourceAssigningAuthority) {
        return null;
    }
    return isUuid(id) || id.startsWith(PERSON_PROXY_PREFIX) ? null : id;
}

/**
 * Whether any `member` value of a search is a bare Patient sourceId that is not itself one of the
 * caller's patient ids, so the caller's own Patient uuids by sourceId are needed to restrict it.
 * @param {Object} params
 * @param {import('../operations/query/parsedArgs').ParsedArgs} params.parsedArgs
 * @param {ReadonlySet<string>} params.patientIds
 * @returns {boolean}
 */
function hasBareSourceIdMemberValue ({ parsedArgs, patientIds }) {
    return parsedArgs.parsedArgItems.some(
        (item) => item.queryParameter === 'member' &&
            (item.queryParameterValue?.values || []).some((value) => {
                const bareSourceId = getBareSourceIdOfMemberValue(value);
                return bareSourceId !== null && !patientIds.has(bareSourceId);
            })
    );
}

/**
 * The values a `member` search value becomes for the caller: itself when it names one of the caller's
 * patients, nothing when it names anyone else. An untyped value is read as a Patient id. A bare
 * sourceId that is not itself a caller id becomes `Patient/<uuid>` for each of the caller's own
 * Patients with that sourceId, so the query matches the caller's member entry by `_uuid` and never
 * another patient's entry that shares the sourceId under a different authority.
 * @param {string} value
 * @param {ReadonlySet<string>} patientIds
 * @param {ReadonlyMap<string, ReadonlyArray<string>>} ownPatientUuidsBySourceId
 * @returns {string[]}
 */
function getOwnPatientMemberValues (value, patientIds, ownPatientUuidsBySourceId) {
    const bareSourceId = getBareSourceIdOfMemberValue(value);
    if (bareSourceId !== null) {
        if (patientIds.has(bareSourceId)) {
            return [value];
        }
        return (ownPatientUuidsBySourceId.get(bareSourceId) || [])
            .filter((uuid) => patientIds.has(uuid))
            .map((uuid) => `Patient/${uuid}`);
    }
    const { resourceType, id, sourceAssigningAuthority } = ReferenceParser.parseReference(value);
    const patientId = getPatientIdFromReferenceParts({
        resourceType: resourceType || 'Patient', id, sourceAssigningAuthority
    });
    return patientId !== null && patientIds.has(patientId) ? [value] : [];
}

/**
 * How a `member` item filters: 'match' (plain or resource-type modifier), 'exclusion' (`:not`), or
 * 'unsupported' (chained, or any other modifier such as `:missing` or `:identifier`).
 * @param {import('../operations/query/parsedArgsItem').ParsedArgsItem} item
 * @returns {'match'|'exclusion'|'unsupported'}
 */
function getMemberItemKind (item) {
    if (item.chain) {
        return 'unsupported';
    }
    const targets = item.propertyObj?.target || [];
    const filterModifiers = (item.modifiers || []).filter((m) => !targets.includes(m));
    if (filterModifiers.length === 0) {
        return 'match';
    }
    return filterModifiers.length === 1 && filterModifiers[0] === 'not' ? 'exclusion' : 'unsupported';
}

/**
 * Limits a Group search's `member` parameters to the caller's own patients, so a patient-scoped
 * token cannot learn which Groups another patient belongs to. Every `member` item is restricted
 * (`member=` and `member:not=` are separate items):
 * - a match item drops values that are not the caller's; the search matches nothing when no value
 *   is left, or when values are combined with AND (repeated `member=`) and any is dropped or expands
 *   to more than one value;
 * - a `:not` item drops values that are not the caller's, and is removed when none are left, so
 *   excluding another patient neither narrows nor empties the result;
 * - a chained item or any other modifier makes the search match nothing.
 * @param {Object} params
 * @param {import('../operations/query/parsedArgs').ParsedArgs} params.parsedArgs
 * @param {ReadonlySet<string>} params.patientIds
 * @param {ReadonlyMap<string, ReadonlyArray<string>>} [params.ownPatientUuidsBySourceId] the caller's own
 *   Patient uuids by sourceId; needed only when a value is a bare sourceId (see hasBareSourceIdMemberValue)
 * @returns {{parsedArgs: import('../operations/query/parsedArgs').ParsedArgs, matchesNothing: boolean}}
 *   parsedArgs is the input itself when nothing was changed, otherwise a restricted clone
 */
function restrictGroupMemberSearchToPatientIds ({ parsedArgs, patientIds, ownPatientUuidsBySourceId = new Map() }) {
    if (!parsedArgs.parsedArgItems.some((item) => item.queryParameter === 'member')) {
        return { parsedArgs, matchesNothing: false };
    }
    const restricted = parsedArgs.clone();
    let changed = false;
    for (const item of restricted.parsedArgItems.filter((i) => i.queryParameter === 'member')) {
        const kind = getMemberItemKind(item);
        if (kind === 'unsupported') {
            return { parsedArgs, matchesNothing: true };
        }
        const { values, operator } = item.queryParameterValue;
        const allValues = values || [];
        const valuesPerInput = allValues.map(
            (value) => getOwnPatientMemberValues(value, patientIds, ownPatientUuidsBySourceId)
        );
        if (valuesPerInput.every((ownValues, i) => ownValues.length === 1 && ownValues[0] === allValues[i])) {
            continue;
        }
        changed = true;
        const keptValues = valuesPerInput.flat();
        // a single value carries the default $and; only several values combined with $and are an AND
        const isAnd = operator === '$and' && allValues.length > 1;
        // a single value expanded to several uuids means any of them
        const keptOperator = isAnd ? '$and' : '$or';
        if (kind === 'exclusion') {
            if (keptValues.length === 0) {
                restricted.parsedArgItems = restricted.parsedArgItems.filter((i) => i !== item);
            } else {
                item.queryParameterValue = new QueryParameterValue({ value: keptValues, operator: keptOperator });
            }
            continue;
        }
        // AND needs each value kept as exactly one value; a dropped or expanded value can't stay exact
        if (keptValues.length === 0 || (isAnd && valuesPerInput.some((v) => v.length !== 1))) {
            return { parsedArgs, matchesNothing: true };
        }
        // the setter re-parses item.references from the new values
        item.queryParameterValue = new QueryParameterValue({ value: keptValues, operator: keptOperator });
    }
    return { parsedArgs: changed ? restricted : parsedArgs, matchesNothing: false };
}

module.exports = {
    getPatientIdFromReferenceParts,
    restrictGroupMemberSearchToPatientIds,
    hasBareSourceIdMemberValue,
    getMemberPatientId,
    filterGroupMembersForPatientIds,
    getPatientMemberUuids
};
