const { logInfo, logError } = require('../operations/common/logging');
const { RethrownError } = require('./rethrownError');
const { BadRequestError } = require('./httpErrors');
const { enrichMemberReferences } = require('./referenceEnricher');
const { MONGO_GROUP_EXTENDED_FIELD } = require('./mongoGroupExtendedTag');
const { createTooCostlyError } = require('./fhirErrorFactory');
const { PATCH_OPERATIONS } = require('../constants/groupConstants');
const { isTrue } = require('./isTrue');
const { USE_EXTERNAL_STORAGE_HEADER } = require('./contextDataBuilder');
const { hasExternalStorageMemberTag } = require('./clickHouseGroupPreSave');

const NOT_SUBJECT_TO_LIMIT = Object.freeze({ overLimit: false, membersWithoutReference: 0 });

/**
 * Decides whether doc is a Group, still in embedded member storage, whose member[] has crossed
 * `limit` and can be promoted or rejected. Both callers pass
 * configManager.groupMemberPromotionLimit: promoteExistingGroupIfNeeded (PATCH) promotes the Group
 * to MongoDB-native extended member storage (GroupMember_4_0_0), and getGroupMemberLimitError
 * (POST, PUT, $merge) rejects the write with too-costly, pointing to PATCH.
 *
 * Promotion needs an entity.reference on every member. A Group over `limit` with a member that has
 * none is neither promoted nor rejected here: it stays embedded, and `membersWithoutReference`
 * reports how many members lack one so the caller can log the skip. (getGroupMemberLimitError
 * rejects it past groupNonPromotableMemberLimit.) A count of 0 with `overLimit` false means the
 * Group is not subject to the limit at all.
 *
 * @param {Object} params
 * @param {Resource} params.doc
 * @param {import('./configManager').ConfigManager} params.configManager
 * @param {number} params.limit - the member-count threshold to compare doc.member.length against;
 *   see the caller-specific configManager getters above.
 * @param {import('./fhirRequestInfo').FhirRequestInfo} [params.requestInfo] - used only to read
 *   the per-request `useexternalstorage` header (see below); safe to omit for callers that can
 *   never reach a ClickHouse-tracked Group (none currently do, but this keeps the parameter
 *   optional rather than forcing every caller to thread it through).
 * @param {Resource} [params.currentResource] - the stored Group, for an unmerged PUT/$merge body.
 *   The storage markers below are carried onto doc only by the merge, so they are read from both.
 * @returns {{overLimit: boolean, membersWithoutReference: number}} overLimit is true when the
 *   Group is over `limit` and every member has an entity.reference; membersWithoutReference is
 *   the number of members without one, counted only for a Group already over `limit`.
 */
function getGroupLimitDecision ({ doc, configManager, limit, requestInfo, currentResource }) {
    // getGroupLimitDecision is called for every resource write, not just Group ones (unlike
    // GroupMemberPatchStrategy.determineGroupMemberType, whose caller already filters to Group
    // before it's ever invoked) -- so resourceType is checked first, to bail out before touching
    // any Group-specific field on a non-Group doc at all.
    if (doc.resourceType !== 'Group' || !configManager.enableExtendedGroup) {
        return NOT_SUBJECT_TO_LIMIT;
    }
    if (doc[MONGO_GROUP_EXTENDED_FIELD] === true || currentResource?.[MONGO_GROUP_EXTENDED_FIELD] === true) {
        return NOT_SUBJECT_TO_LIMIT;
    }
    // Mutually exclusive with ClickHouse tracking by design (see configManager's
    // enableExtendedGroup docstring), but that exclusivity is a per-REQUEST fact, not a
    // per-SERVER one: GroupMemberPatchStrategy.determineGroupMemberType only routes a given
    // write to ClickHouse when *this* request's own `useexternalstorage` header is truthy --
    // every other write to the same Group (header absent) falls through to the embedded array
    // regardless of server config. Checking enableClickHouse/mongoWithClickHouseResources alone,
    // without the header, would incorrectly disable promotion/rejection for those embedded
    // writes too, letting member[] grow past `limit` with no safety net at all whenever a server
    // merely has ClickHouse+Group configured, whether or not any given caller actually uses it.
    //
    // The header alone isn't enough either, though: addExternalStorageTagIfNeeded's
    // externalStorageFields|member tag is permanent once set (see its own docstring), but a
    // later write to that same Group -- e.g. a plain metadata-only PUT -- has no reason to also
    // resend the useexternalstorage header. Without also checking the persisted tag, such a
    // write would wrongly fall through to the member-limit check below on a Group whose real
    // roster is already ClickHouse's responsibility, not Mongo-native's.
    if (
        configManager.enableClickHouse &&
        configManager.mongoWithClickHouseResources.includes('Group') &&
        (
            isTrue(requestInfo?.headers?.[USE_EXTERNAL_STORAGE_HEADER]) ||
            hasExternalStorageMemberTag(doc) ||
            (currentResource && hasExternalStorageMemberTag(currentResource))
        )
    ) {
        return NOT_SUBJECT_TO_LIMIT;
    }
    const members = Array.isArray(doc.member) ? doc.member : [];
    if (members.length <= limit) {
        return NOT_SUBJECT_TO_LIMIT;
    }
    const membersWithoutReference = members.filter((member) => !member?.entity?.reference).length;
    return { overLimit: membersWithoutReference === 0, membersWithoutReference };
}

/**
 * True when doc is a Group, still in embedded member storage, whose member[] has crossed `limit`
 * and whose members all have an entity.reference, so it can be promoted (PATCH) or must be
 * rejected (POST, PUT, $merge). See getGroupLimitDecision for the parameters.
 *
 * @param {Object} params
 * @returns {boolean}
 */
function isGroupOverLimit (params) {
    return getGroupLimitDecision(params).overLimit;
}

/**
 * Logs that a write left a Group over the promotion limit embedded because some of its members
 * have no entity.reference. Ids and counts only: never member content.
 *
 * @param {Object} params
 * @param {Resource} params.doc - the Group the limit was counted on
 * @param {string} params.operation - the write profile name, e.g. 'patch'
 * @param {number} params.membersWithoutReference
 * @returns {void}
 */
function logGroupKeptEmbedded ({ doc, operation, membersWithoutReference }) {
    logInfo('Group kept embedded past the promotion limit', {
        groupId: doc.id,
        operation,
        memberCount: doc.member.length,
        membersWithoutReference
    });
}

/**
 * Logs that a write was rejected because a Group with a member that has no entity.reference has
 * more members than groupNonPromotableMemberLimit. Ids and counts only: never member content.
 *
 * @param {Object} params
 * @param {Resource} params.doc - the Group the limit was counted on
 * @param {string} params.operation - the write profile name, e.g. 'create'
 * @param {number} params.membersWithoutReference
 * @param {number} params.limit - groupNonPromotableMemberLimit
 * @returns {void}
 */
function logGroupRejectedOverCap ({ doc, operation, membersWithoutReference, limit }) {
    logInfo('Group rejected over the non-promotable member limit', {
        groupId: doc.id,
        operation,
        memberCount: doc.member.length,
        membersWithoutReference,
        limit
    });
}

/**
 * Writes doc.member into GroupMember_4_0_0, then strips member[] and sets MONGO_GROUP_EXTENDED_FIELD
 * (`_extended`) on doc -- the caller must not have staged doc for its own write yet, so the
 * strip+flag rides along in the SAME physical write and the SAME meta.versionId bump the caller
 * already intends, instead of a second, separately-versioned write.
 *
 * Only PATCH promotes, and only an existing resource can be patched, so doc._uuid and
 * doc._sourceAssigningAuthority are always already set (carried forward from the loaded Group).
 * Every member has an entity.reference: getGroupLimitDecision never reports a Group with a member
 * lacking one as over the limit, so such a Group does not reach this function.
 *
 * @param {Object} params
 * @param {Resource} params.doc - Mutated in place (member deleted, MONGO_GROUP_EXTENDED_FIELD set).
 * @param {import('./fhirRequestInfo').FhirRequestInfo} params.requestInfo
 * @param {string} params.base_version
 * @param {import('../dataLayer/repositories/mongoGroupMemberRepository').MongoGroupMemberRepository} params.mongoGroupMemberRepository
 * @returns {Promise<Map<string, {writeRequest: Object, writeType: 'create'|'update'|'delete'|'none', member: Object|undefined}>>}
 *   the resolvedMemberWrites this call wrote. They are not rolled back if the caller's own write
 *   of doc then fails -- the Group's own version is never bumped on that failure, so the Group is
 *   left exactly as if promotion had crashed mid-flight: still over-limit, not yet marked
 *   extended. The next PATCH that crosses the limit re-enters promotion, which deletes rows
 *   stamped with any other version and reuses the ones stamped with this version.
 * @throws if the roster write fails; doc is left unmodified, so the caller must not write it.
 */
async function promoteGroup ({ doc, requestInfo, base_version, mongoGroupMemberRepository }) {
    const members = doc.member;
    try {
        // Members appended via a standard JSON-Patch op on the embedded array may not have gone through the
        // write serializer's reference enrichment yet -- so entity._uuid/_sourceId may not be
        // populated. enrichMemberReferences mirrors that enrichment for exactly this kind of bypass and is a no-op for any entry
        // that's already enriched.
        enrichMemberReferences(members, doc._sourceAssigningAuthority);

        const writeRequests = members.map((member) => ({
            ...member,
            op: PATCH_OPERATIONS.ADD
        }));

        const groupUuid = doc._uuid;

        // A Group reaching this point has never successfully extended (getGroupLimitDecision
        // already confirmed MONGO_GROUP_EXTENDED_FIELD isn't set), so there is no legitimate row
        // for it in GroupMember_4_0_0 yet -- anything found is leftover from an earlier promotion
        // attempt that wrote its roster but never committed the Group (or from an earlier life of
        // a deleted and recreated Group). doc.meta.versionId is already the version this
        // promotion claims (v+1), so rows stamped with any other version are deleted. Rows
        // stamped v+1 are kept: they belong to this attempt or to a concurrent promotion of the
        // same Group, which writes the same version, so two promotions never delete each other's
        // roster.
        await mongoGroupMemberRepository.removeMembersNotAtVersionAsync({
            requestInfo,
            base_version,
            groupUuid,
            versionId: parseInt(doc.meta.versionId, 10)
        });

        // resolveMemberWritesAsync reads the rows that remain: a member already stamped v+1
        // (an earlier attempt for this same version, or a concurrent promotion) resolves to
        // 'none'/'update', every other member to 'create'.
        const resolvedMemberWrites = await mongoGroupMemberRepository.resolveMemberWritesAsync({
            base_version,
            groupUuid,
            writeRequests
        });

        // Write the roster into GroupMember_4_0_0 BEFORE mutating doc -- doc must only be
        // stripped/flagged once the roster is durably written, so a crash before this line leaves
        // the Group untouched (still over-limit, not yet promoted) for the next write to retry.
        await mongoGroupMemberRepository.applyResolvedMemberWritesAsync({
            requestInfo,
            base_version,
            groupUuid,
            groupVersionId: parseInt(doc.meta.versionId, 10),
            groupLastUpdated: doc.meta.lastUpdated,
            sourceAssigningAuthority: doc._sourceAssigningAuthority,
            securityTags: doc.meta.security,
            resolvedMemberWrites
        });

        // Only now, with the roster durably written, fold the promotion into the doc that's about
        // to be staged for its own (already in-flight) write.
        delete doc.member;
        doc[MONGO_GROUP_EXTENDED_FIELD] = true;

        logInfo('Promoted Group to extended member storage', {
            groupId: doc.id,
            rosterSize: members.length
        });

        return resolvedMemberWrites;
    } catch (error) {
        logError('Error promoting Group to extended member storage', {
            error: error.message,
            groupId: doc.id
        });
        throw new RethrownError({
            message: 'Error promoting Group to extended member storage',
            error,
            args: { groupId: doc.id }
        });
    }
}

/**
 * Promotes a Group whose member[] a PATCH has pushed over groupMemberPromotionLimit. PATCH is the
 * only write that promotes; POST, PUT and $merge reject an over-limit member[] instead (see
 * getGroupMemberLimitError). A Group over the limit with a member that has no entity.reference is
 * not promoted: it stays embedded and the skip is logged. getGroupMemberLimitError has already
 * rejected such a Group past groupNonPromotableMemberLimit, during validation.
 *
 * @param {Object} params
 * @param {Resource} params.doc
 * @param {import('./fhirRequestInfo').FhirRequestInfo} params.requestInfo
 * @param {string} params.base_version
 * @param {import('./configManager').ConfigManager} params.configManager
 * @param {import('../dataLayer/repositories/mongoGroupMemberRepository').MongoGroupMemberRepository} params.mongoGroupMemberRepository
 * @returns {Promise<Map|undefined>} promoteGroup's resolvedMemberWrites, or undefined if doc
 *   wasn't over the limit and nothing was promoted.
 */
async function promoteExistingGroupIfNeeded ({ doc, requestInfo, base_version, configManager, mongoGroupMemberRepository }) {
    const { overLimit, membersWithoutReference } = getGroupLimitDecision({
        doc, configManager, limit: configManager.groupMemberPromotionLimit, requestInfo
    });
    if (overLimit) {
        return promoteGroup({ doc, requestInfo, base_version, mongoGroupMemberRepository });
    }
    if (membersWithoutReference > 0) {
        logGroupKeptEmbedded({ doc, operation: 'patch', membersWithoutReference });
    }
    return undefined;
}

/**
 * too-costly error for a Group with a member that has no entity.reference, which is kept embedded
 * past groupMemberPromotionLimit, whose member[] exceeds groupNonPromotableMemberLimit.
 *
 * @param {Object} params
 * @param {Resource} params.doc
 * @param {import('./configManager').ConfigManager} params.configManager
 * @returns {BadRequestError}
 */
function createNonPromotableLimitError ({ doc, configManager }) {
    const { message, options } = createTooCostlyError({
        actual: doc.member.length,
        limit: configManager.groupNonPromotableMemberLimit,
        customGuidance: 'Only a Group whose members all have an entity.reference can move to ' +
            'extended member storage, so a Group with a member that has none is capped at this ' +
            'size. Give every member an entity.reference (or remove the members without one), ' +
            'then add members with PATCH'
    });
    return new BadRequestError({ message }, options);
}

/**
 * too-costly error for a write that leaves a Group's member[] over a limit, or undefined when the
 * write is allowed. Two limits apply, depending on whether every member has an entity.reference:
 *
 * - Every member has one: a POST, PUT or $merge over configManager.groupMemberPromotionLimit is
 *   rejected. Only PATCH promotes a Group past that limit to extended member storage, so these
 *   writes never touch GroupMember_4_0_0. PATCH is exempt (requestInfo.method) because it
 *   promotes the Group instead.
 * - A member has none: the Group cannot be promoted, so it is stored embedded past
 *   groupMemberPromotionLimit and, when the caller passes an `operation`, the skip is logged. Past
 *   configManager.groupNonPromotableMemberLimit it is rejected on POST, PUT, $merge and PATCH
 *   alike. Nothing is stored, and when the caller passes an `operation` the rejection is logged
 *   once so the Groups turned away for this reason can be found.
 *
 * For $merge, doc is the merged result, so the count includes the members the Group already has.
 * A no-op when ENABLE_EXTENDED_GROUP is off (see getGroupLimitDecision). Called by
 * ResourceValidator.validateResourceAsync, so every write that validates its body gets it.
 *
 * @param {Object} params
 * @param {Resource} params.doc
 * @param {import('./configManager').ConfigManager} params.configManager
 * @param {import('./fhirRequestInfo').FhirRequestInfo} [params.requestInfo] - see
 *   getGroupLimitDecision's own docstring for why this matters.
 * @param {Resource} [params.currentResource] - see getGroupLimitDecision.
 * @param {string} [params.operation] - the write profile name, set by the write pipeline steps.
 *   A caller that validates without writing ($validate) omits it, so nothing is logged.
 * @returns {BadRequestError|undefined}
 */
function getGroupMemberLimitError ({
    doc, configManager, requestInfo, currentResource, operation
}) {
    const { overLimit, membersWithoutReference } = getGroupLimitDecision({
        doc, configManager, limit: configManager.groupMemberPromotionLimit, requestInfo, currentResource
    });
    // membersWithoutReference is counted only for a Group over groupMemberPromotionLimit that is
    // subject to it, so doc.member is an array here.
    if (membersWithoutReference > 0 && doc.member.length > configManager.groupNonPromotableMemberLimit) {
        // A caller that validates without writing ($validate) passes no operation and logs nothing.
        if (operation) {
            logGroupRejectedOverCap({
                doc,
                operation,
                membersWithoutReference,
                limit: configManager.groupNonPromotableMemberLimit
            });
        }
        return createNonPromotableLimitError({ doc, configManager });
    }
    // A PATCH promotes an over-limit Group instead of rejecting it, and logs the skip for a Group
    // it keeps embedded in promoteExistingGroupIfNeeded.
    if (requestInfo?.method === 'PATCH') {
        return undefined;
    }
    if (!overLimit) {
        // A caller that validates without writing ($validate) passes no operation and logs nothing.
        if (membersWithoutReference > 0 && operation) {
            logGroupKeptEmbedded({ doc, operation, membersWithoutReference });
        }
        return undefined;
    }
    const { message, options } = createTooCostlyError({
        actual: doc.member.length,
        limit: configManager.groupMemberPromotionLimit
    });
    return new BadRequestError({ message }, options);
}

module.exports = {
    isGroupOverLimit,
    getGroupLimitDecision,
    promoteExistingGroupIfNeeded,
    getGroupMemberLimitError
};
