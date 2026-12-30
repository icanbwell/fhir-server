const { applyOperation } = require('fast-json-patch');
const { copyDocument } = require('../../../utils/copyDocument');
const { BadRequestError } = require('../../../utils/httpErrors');
const { PATCH_OPERATIONS, PATCH_PATHS } = require('../../../constants/groupConstants');
const { memberUuidOf, referenceUuidOf } = require('../../common/groupMemberDedupe');

/**
 * Whether a JSON Patch op removes a Group member by its entity reference: a `remove` on
 * `/member/-` or `/member/`, with the member named in value.entity.reference. A remove on any
 * other path, such as `/member/2` or `/member`, is a standard op.
 *
 * @param {Object} op
 * @returns {boolean}
 */
function isRemoveByEntityOp(op) {
    return (
        op?.op === PATCH_OPERATIONS.REMOVE &&
        (op.path === PATCH_PATHS.MEMBER_APPEND || op.path === PATCH_PATHS.MEMBER_PATH)
    );
}

/**
 * @param {Object} op
 * @returns {BadRequestError} the error extended and ClickHouse Groups return for a member op
 *   with no value.entity.reference
 */
function missingEntityReferenceError(op) {
    return new BadRequestError(
        {
            message: `Missing required value.entity.reference in PATCH operation: ${JSON.stringify(op)}`,
            toString: function () {
                return this.message;
            }
        },
        {
            issue: [
                {
                    severity: 'error',
                    code: 'required',
                    diagnostics: 'Each member PATCH operation must include value.entity.reference'
                }
            ]
        }
    );
}

/**
 * @param {*} value
 * @returns {boolean} whether value is a non-null object
 */
function isObject(value) {
    return value !== null && typeof value === 'object';
}

/**
 * Pairs each entity of the normalized copy with the stored entity at the same position, since the
 * copy carries no _ fields. An op that later replaces an entity as a whole leaves a new object with
 * no pair, as it leaves the real entity with no stamped fields.
 *
 * @param {Object[]|undefined} members - group.member of the normalized copy
 * @param {Object[]|undefined} storedMembers - the Group's member[] as stored
 * @returns {WeakMap<Object, Object>} entity in the copy -> the stored entity
 */
function pairWithStoredEntities(members, storedMembers) {
    const storedEntityByEntity = new WeakMap();
    if (!Array.isArray(members) || !Array.isArray(storedMembers)) {
        return storedEntityByEntity;
    }
    members.forEach((entry, index) => {
        const entity = entry?.entity;
        const storedEntity = storedMembers[index]?.entity;
        if (isObject(entity) && isObject(storedEntity)) {
            storedEntityByEntity.set(entity, storedEntity);
        }
    });
    return storedEntityByEntity;
}

/**
 * Returns a function giving the member uuid of an entry of the copy. A stored entry whose reference
 * the PATCH has not changed is the uuid the write serializer stored on it (memberUuidOf, as the member merge
 * reads it). Any other entry is computed from its current reference the way the write serializer will stamp
 * it, with the owner stamped on its stored entity, else the Group's. Both are cached: a stored uuid
 * by its stored entity, a computed one by owner and reference, the only inputs of the uuid, so an
 * op that edits an entry in place can't leave a stale uuid behind.
 *
 * @param {WeakMap<Object, Object>} storedEntityByEntity - from pairWithStoredEntities
 * @param {string} sourceAssigningAuthority - the Group's sourceAssigningAuthority
 * @returns {function(Object): (string|null)} null for an entry with no string entity.reference
 */
function createMemberUuidResolver(storedEntityByEntity, sourceAssigningAuthority) {
    /** @type {WeakMap<Object, string|null>} */
    const storedUuidByStoredEntity = new WeakMap();
    /** @type {Map<string, string|null>} */
    const computedUuidByOwnerAndReference = new Map();

    return (entry) => {
        const entity = entry?.entity;
        if (!isObject(entity) || typeof entity.reference !== 'string') {
            return null;
        }
        const storedEntity = storedEntityByEntity.get(entity);
        if (storedEntity?.reference === entity.reference) {
            if (!storedUuidByStoredEntity.has(storedEntity)) {
                const storedUuid = memberUuidOf({ entity: storedEntity }, sourceAssigningAuthority);
                storedUuidByStoredEntity.set(storedEntity, storedUuid);
            }
            return storedUuidByStoredEntity.get(storedEntity);
        }
        const owner = storedEntity?._sourceAssigningAuthority || sourceAssigningAuthority;
        const key = `${owner}\n${entity.reference}`;
        if (!computedUuidByOwnerAndReference.has(key)) {
            const computedUuid = referenceUuidOf({ reference: entity.reference }, owner);
            computedUuidByOwnerAndReference.set(key, computedUuid);
        }
        return computedUuidByOwnerAndReference.get(key);
    };
}

/**
 * Applies a standard op to the copy. The op is copied, since an applied add puts its value into
 * the document as it is. An op on the root path returns a new document instead of changing group.
 *
 * @param {Object} group
 * @param {Object} op
 * @returns {Object|null} the document after the op, or null when the op can't be applied or
 *   leaves no document to keep resolving against
 */
function applyStandardOp(group, op) {
    try {
        const { newDocument } = applyOperation(group, copyDocument(op), true, true);
        return isObject(newDocument) ? newDocument : null;
    } catch {
        return null;
    }
}

/**
 * @param {Object} op - a remove-by-entity op
 * @returns {string} its value.entity.reference
 * @throws {BadRequestError} with issue code `required` when it has none
 */
function referenceOfRemoveByEntityOp(op) {
    const reference = op.value?.entity?.reference;
    if (typeof reference !== 'string' || reference === '') {
        throw missingEntityReferenceError(op);
    }
    return reference;
}

/**
 * The indexes of member[] holding the member a remove-by-entity names, highest first. A relative
 * `Type/id` or `Type/id|<owner>` reference matches by member uuid; any other reference matches
 * only entries with exactly the same entity.reference.
 *
 * @param {Object[]|undefined} members - group.member as it stands at the op
 * @param {string} reference - the op's value.entity.reference
 * @param {function(Object): (string|null)} memberUuidOfEntry - from createMemberUuidResolver
 * @param {string} sourceAssigningAuthority - the Group's sourceAssigningAuthority
 * @returns {number[]}
 */
function indexesOfMember(members, reference, memberUuidOfEntry, sourceAssigningAuthority) {
    if (!Array.isArray(members)) {
        return [];
    }
    const targetMemberUuid = referenceUuidOf({ reference }, sourceAssigningAuthority);
    const matches = targetMemberUuid
        ? (entry) => memberUuidOfEntry(entry) === targetMemberUuid
        : (entry) => entry?.entity?.reference === reference;
    return members
        .map((entry, index) => (matches(entry) ? index : -1))
        .filter((index) => index >= 0)
        .reverse();
}

/**
 * Rewrites the remove-by-entity ops of an embedded Group's PATCH (see isRemoveByEntityOp) into
 * standard `remove /member/<index>` ops, so the rest of the PATCH runs as standard JSON Patch.
 *
 * The ops are applied to group in request order. A remove-by-entity becomes one remove per entry
 * of that member in member[] as it stands at that op, highest index first, and is dropped when
 * no entry matches. member[] can hold a member twice at that point when an earlier op of the same
 * PATCH re-added it. An index in a later op so refers to member[] after the earlier ops.
 *
 * A relative `Type/id` or `Type/id|<owner>` reference resolves to a member uuid with
 * sourceAssigningAuthority (see referenceUuidOf), so `Patient/x`, `Patient/x|<owner>` and
 * `Patient/<uuid>` match the same member. A stored entry whose reference the PATCH has not
 * changed is the member uuid the write serializer stored on it (see memberUuidOf, which the member merge uses
 * too). Any other entry resolves from its current entity.reference the way the write serializer will stamp
 * it: with the owner in the reference, else the owner stamped on the stored entity, else
 * sourceAssigningAuthority. An entity an op replaced as a whole is not a stored entity. Any other
 * reference matches only the entries whose entity.reference is exactly the same string. Other
 * fields of the op's value do not affect matching.
 *
 * When a standard op can't be applied, it and every op after it are returned as they are, so
 * that validating the returned ops reports the same error as validating the request.
 *
 * @param {Object} params
 * @param {Object[]} params.patchContent - the request's JSON Patch ops; not modified
 * @param {Object} params.group - a copy of the Group to apply the ops to, in the form the patch is
 *   validated against; modified
 * @param {Object[]} [params.storedMembers] - the Group's member[] as stored, in the same order as
 *   group.member; read only, for the _uuid and owner the write serializer stamped on each entity
 * @param {string} params.sourceAssigningAuthority - the Group's sourceAssigningAuthority
 * @returns {{patchContent: Object[], removeByEntityOpsCount: number, removedEntriesCount: number, notFoundOpsCount: number}}
 *   patchContent is the array passed in when it has no remove-by-entity op
 * @throws {BadRequestError} with issue code `required` when a remove-by-entity op has no
 *   value.entity.reference
 */
function resolveRemoveByEntityOps({
    patchContent,
    group,
    storedMembers,
    sourceAssigningAuthority
}) {
    const counts = { removeByEntityOpsCount: 0, removedEntriesCount: 0, notFoundOpsCount: 0 };
    if (!patchContent.some(isRemoveByEntityOp)) {
        return { patchContent, ...counts };
    }
    const memberUuidOfEntry = createMemberUuidResolver(
        pairWithStoredEntities(group.member, storedMembers),
        sourceAssigningAuthority
    );

    const resolvedPatchContent = [];
    // the copy as it stands after each op so far; an op on the root path replaces the object
    let workingGroup = group;
    for (let opIndex = 0; opIndex < patchContent.length; opIndex++) {
        const op = patchContent[opIndex];
        if (!isRemoveByEntityOp(op)) {
            resolvedPatchContent.push(op);
            workingGroup = applyStandardOp(workingGroup, op);
            if (!workingGroup) {
                resolvedPatchContent.push(...patchContent.slice(opIndex + 1));
                break;
            }
            continue;
        }

        const reference = referenceOfRemoveByEntityOp(op);
        counts.removeByEntityOpsCount++;
        const matchingIndexes = indexesOfMember(
            workingGroup.member,
            reference,
            memberUuidOfEntry,
            sourceAssigningAuthority
        );
        if (matchingIndexes.length === 0) {
            counts.notFoundOpsCount++;
            continue;
        }
        for (const index of matchingIndexes) {
            const removeOp = {
                op: PATCH_OPERATIONS.REMOVE,
                path: `${PATCH_PATHS.MEMBER_PATH}${index}`
            };
            resolvedPatchContent.push(removeOp);
            workingGroup = applyStandardOp(workingGroup, removeOp);
        }
        counts.removedEntriesCount += matchingIndexes.length;
    }
    return { patchContent: resolvedPatchContent, ...counts };
}

module.exports = {
    isRemoveByEntityOp,
    resolveRemoveByEntityOps
};
