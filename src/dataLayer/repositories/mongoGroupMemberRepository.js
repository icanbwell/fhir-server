const { assertTypeEquals } = require('../../utils/assertType');
const { DatabaseQueryFactory } = require('../databaseQueryFactory');
const { FastDatabaseBulkInserter } = require('../fastDatabaseBulkInserter');
const { RemoveHelper } = require('../../operations/remove/removeHelper');
const { FhirResourceWriteSerializer } = require('../../fhir/fhirResourceWriteSerializer');
const { ResourceLocatorFactory } = require('../../operations/common/resourceLocatorFactory');
const { generateUUIDv5 } = require('../../utils/uid.util');
const { GROUP_MEMBER_RESOURCE_TYPE, GROUP_MEMBER_COLLECTION_NAME } = require('../../constants');
const { resolveMemberWrite } = require('../../operations/common/resolveMemberWrite');
const { FhirRequestInfo } = require('../../utils/fhirRequestInfo');
const { logError, logInfo } = require('../../operations/common/logging');
const { BadRequestError } = require('../../utils/httpErrors');
const { recordGroupMemberMergeEntries, GROUP_MEMBER_MERGE_OUTCOME } = require('../../utils/metrics');
const { QueryItem } = require('../../operations/graph/queryItem');
const { MongoQuerySimplifier } = require('../../utils/mongoQuerySimplifier');
const { ConfigManager } = require('../../utils/configManager');

/**
 * Wait before re-querying after a cascade pass that deleted nothing, doubling per consecutive such
 * pass up to the max. The read may be served by a replica that has not yet applied the previous
 * delete, so this gives it time to catch up instead of re-reading the same rows in a tight loop.
 * @type {number}
 */
const CASCADE_NO_PROGRESS_BACKOFF_MS = 100;
const CASCADE_NO_PROGRESS_BACKOFF_MAX_MS = 2000;

/**
 * Consecutive cascade passes that find rows but delete none before the cascade gives up. With the
 * backoff above that is about 11 seconds of waiting, well beyond normal replica lag or an
 * overlapping delete. The Group is left live, so a retried DELETE resumes with what is left.
 * @type {number}
 */
const CASCADE_MAX_NO_PROGRESS_PASSES = 10;

/**
 * Mongo query for a Group's roster rows, limited to memberUuids when given. A limited query
 * matches few rows, so the member_entity_uuid_1 index serves it however large the roster is.
 * @param {{groupUuid: string, memberUuids?: string[]}} params
 * @returns {Object}
 */
function buildMemberRowQuery ({ groupUuid, memberUuids }) {
    return memberUuids === undefined
        ? { groupUuid }
        : { groupUuid, 'member.entity._uuid': { $in: memberUuids } };
}

/**
 * Repository for the MongoDB-native, large-Group ("extended") member storage, written from
 * GroupMemberPatchStrategy's Mongo-native branch when a PATCH targets an extended Group's
 * /member. This is a plain resource write, not an event log: each requested write resolves to
 * a real create/update/delete of a GroupMember_4_0_0 document. Writes go through
 * FastDatabaseBulkInserter -- insertOneAsync() for a fresh member, replaceOneAsync() for an
 * update of an existing one (see applyResolvedMemberWritesAsync for why the split matters); reads use
 * the raw-document path, not toObjectArrayAsync().
 *
 * Callers always call resolveMemberWritesAsync() first (a read-only lookup against the live
 * members, deciding what each requested write actually needs to do) and then, unless every one
 * of them resolved to a no-op, pass that same result into applyResolvedMemberWritesAsync() to
 * write it -- one DB read+resolve per PATCH request, not two. applyResolvedMemberWritesAsync()
 * flushes its create/update ops before returning, ahead of the Group's own write, and throws if
 * any of them fails.
 *
 * A PATCH remove hard-deletes the GroupMember document instead of a soft inactive:true flag, via
 * RemoveHelper.deleteManyAsync() (history-then-delete), which writes the history entry through
 * FastDatabaseBulkInserter. The tombstone is identified purely by the history
 * entry's request.method being 'DELETE' -- there is no operation field on GroupMember itself.
 */
class MongoGroupMemberRepository {
    /**
     * @param {DatabaseQueryFactory} databaseQueryFactory
     * @param {FastDatabaseBulkInserter} fastDatabaseBulkInserter
     * @param {RemoveHelper} removeHelper
     * @param {ResourceLocatorFactory} resourceLocatorFactory
     * @param {ConfigManager} configManager
     */
    constructor({ databaseQueryFactory, fastDatabaseBulkInserter, removeHelper, resourceLocatorFactory, configManager }) {
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);
        /** @type {DatabaseQueryFactory} */
        this.databaseQueryFactory = databaseQueryFactory;

        assertTypeEquals(fastDatabaseBulkInserter, FastDatabaseBulkInserter);
        /** @type {FastDatabaseBulkInserter} */
        this.fastDatabaseBulkInserter = fastDatabaseBulkInserter;

        assertTypeEquals(removeHelper, RemoveHelper);
        /** @type {RemoveHelper} */
        this.removeHelper = removeHelper;

        assertTypeEquals(resourceLocatorFactory, ResourceLocatorFactory);
        /** @type {ResourceLocatorFactory} */
        this.resourceLocatorFactory = resourceLocatorFactory;

        assertTypeEquals(configManager, ConfigManager);
        /** @type {ConfigManager} */
        this.configManager = configManager;
    }

    /**
     * Derives a GroupMember document's stable identity (_uuid) deterministically from the
     * owning Group and the member's own resolved global identity (entity._uuid) -- not
     * entity.reference, the raw string a caller submitted, which can take more than one form
     * for the same real-world entity (e.g. a local-id-form reference vs. a global-id-form
     * reference for the same Patient). Hashing entity._uuid means the same real-world entity
     * always maps to the same GroupMember document, regardless of which reference form a given
     * PATCH add operation used (design doc §3.2).
     *
     * @param {string} groupUuid
     * @param {string} entityUuid - the member's resolved entity._uuid (see enrichMemberReferences)
     * @returns {string}
     */
    static deriveMemberUuid(groupUuid, entityUuid) {
        return generateUUIDv5(`${groupUuid}|${entityUuid}`);
    }

    /**
     * Finds every distinct groupUuid with a GroupMember_4_0_0 row matching the given query --
     * the reverse lookup for GET /Group?member=X. The caller builds `query` using the same
     * field-resolution rules the standard reference search parameter already uses
     * (member.entity._uuid / member.entity._sourceId) so this method's matching semantics never
     * drift from the embedded-Group case -- it just runs that same shape of filter against this
     * collection instead. Matches active and inactive rows alike: FHIR's `member` search
     * parameter has no notion of "currently active member".
     *
     * No tenant filter here -- a GroupMember row's copied security tags exist for the shared
     * write pipeline's own invariants, not as a second, independently-checked tenant boundary.
     * The caller is responsible for joining the returned groupUuids back against Group_4_0_0
     * and applying the caller's own tenant filter there.
     *
     * The lookup runs once. When `explain` is set (`_debug` / `_explain`) the explain plan is taken
     * from the same cursor before its rows are read, as search and $everything do, so the plan
     * and the result cannot drift apart, and the lookup is returned as `explainedQuery`.
     *
     * @param {Object} params
     * @param {string} params.base_version
     * @param {import('mongodb').Document} params.query
     * @param {boolean} [params.explain] also explain the lookup and return it as `explainedQuery`
     * @param {number} [params.maxTimeMS] server-side time limit for the lookup, omitted when not set
     * @returns {Promise<{groupUuids: string[], explainedQuery: {queryItem: QueryItem, options: Object, explanations: import('mongodb').Document[], columns: Set}|undefined}>}
     */
    async findGroupUuidsByMemberQueryAsync ({ base_version, query, explain = false, maxTimeMS }) {
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: GROUP_MEMBER_RESOURCE_TYPE,
            base_version
        });
        // only the group uuid of each matching GroupMember row is needed to find the extended Groups
        const options = { projection: { groupUuid: 1, _id: 0 } };
        let cursor = await databaseQueryManager.findAsync({ query, options });
        if (maxTimeMS) {
            cursor = cursor.maxTimeMS({ milliSecs: maxTimeMS });
        }
        const explanations = explain ? await cursor.explainAsync() : [];
        const rows = await cursor.toArrayAsync();
        return {
            groupUuids: [...new Set(rows.map((row) => row.groupUuid))],
            explainedQuery: explain
                ? {
                    queryItem: new QueryItem({
                        query,
                        resourceType: GROUP_MEMBER_RESOURCE_TYPE,
                        collectionName: cursor.getCollection()
                    }),
                    options,
                    explanations,
                    columns: MongoQuerySimplifier.findColumnsInFilter({ filter: query })
                }
                : undefined
        };
    }

    /**
     * Which of the given member references are in the roster of one Group. Used where a caller needs
     * to know *which* of several candidate parents contain an extended Group
     * One lookup on groupUuid + member.entity._uuid. No tenant filter -- the caller has already
     * fetched the Group under the request's tenant scope. Active and inactive rows alike.
     *
     * @param {Object} params
     * @param {string} params.base_version
     * @param {string} params.groupUuid
     * @param {string[]} params.memberReferences member.entity._uuid values to look for, e.g. `Patient/<uuid>`
     * @param {number} [params.maxTimeMS] server-side time limit for the lookup, omitted when not set
     * @returns {Promise<string[]>} the subset of memberReferences found in the Group's roster
     */
    async findMemberReferencesInGroupAsync ({ base_version, groupUuid, memberReferences, maxTimeMS }) {
        if (memberReferences.length === 0) {
            return [];
        }
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: GROUP_MEMBER_RESOURCE_TYPE,
            base_version
        });
        let cursor = await databaseQueryManager.findAsync({
            query: { groupUuid, 'member.entity._uuid': { $in: memberReferences } },
            options: { projection: { 'member.entity._uuid': 1, _id: 0 } }
        });
        if (maxTimeMS) {
            cursor = cursor.maxTimeMS({ milliSecs: maxTimeMS });
        }
        const rows = await cursor.toArrayAsync();
        return rows.map((row) => row.member.entity._uuid);
    }

    /**
     * Reads current membership for the given requested writes and, for each member they name,
     * resolves (via resolveMemberWrite, which folds that member's requests in request
     * order: an add merges onto the member, a remove clears it) exactly what its row needs:
     * create/update/delete/none. Writes nothing itself.
     *
     * Resolving always requires a DB read (to know what's already there), so there's no reason
     * to pay for that read twice per PATCH request. Callers that need to know ahead of time
     * whether a batch of requested writes is a genuine no-op (e.g. removing an already-absent
     * member, or re-adding one that sends nothing the stored member doesn't already have --
     * both resolve to 'none') call this once, and -- if it isn't a no-op -- pass the very same Map into
     * applyResolvedMemberWritesAsync to actually write it, instead of resolving a second time.
     *
     * @param {Object} params
     * @param {string} params.base_version
     * @param {string} params.groupUuid
     * @param {Array<Object>} params.writeRequests
     * @returns {Promise<Map<string, {writeRequest: Object, writeType: 'create'|'update'|'delete'|'none', member: Object|undefined}>>}
     *   keyed by member uuid; writeRequest is that member's last request
     * @throws {BadRequestError} when more than configManager.groupMemberMaxEntriesPerMember
     *   requests name one member, checked before anything is read or folded
     */
    async resolveMemberWritesAsync({ base_version, groupUuid, writeRequests }) {
        if (!writeRequests || writeRequests.length === 0) {
            return new Map();
        }

        // Group the requests by member identity, keeping request order, so several writes for one
        // member in one PATCH resolve to a single write of that member's row.
        /** @type {Map<string, Object[]>} member uuid -> its write requests in request order */
        const writeRequestsByMemberUuid = Map.groupBy(writeRequests, (writeRequest) =>
            MongoGroupMemberRepository.deriveMemberUuid(groupUuid, writeRequest.entity._uuid)
        );
        const maxEntriesPerMember = this.configManager.groupMemberMaxEntriesPerMember;
        let mostRequestsForOneMember = 0;
        for (const memberWriteRequests of writeRequestsByMemberUuid.values()) {
            mostRequestsForOneMember = Math.max(mostRequestsForOneMember, memberWriteRequests.length);
        }
        if (mostRequestsForOneMember > maxEntriesPerMember) {
            recordGroupMemberMergeEntries(GROUP_MEMBER_MERGE_OUTCOME.REJECTED, mostRequestsForOneMember);
            throw new BadRequestError(
                new Error(
                    `Group.member has ${mostRequestsForOneMember} entries for one member, more than the ` +
                    `${maxEntriesPerMember} allowed`
                )
            );
        }

        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: GROUP_MEMBER_RESOURCE_TYPE,
            base_version
        });
        const cursor = await databaseQueryManager.findAsync({
            query: { groupUuid, _uuid: { $in: [...writeRequestsByMemberUuid.keys()] } }
        });
        // Raw documents, not toObjectArrayAsync(): reads only need the plain field values.
        const existingMembers = await cursor.toArrayAsync();
        const existingMembersByUuid = new Map(existingMembers.map((m) => [m._uuid, m]));

        const resolvedMemberWrites = new Map();
        for (const [memberUuid, memberWriteRequests] of writeRequestsByMemberUuid) {
            const existingMember = existingMembersByUuid.get(memberUuid);
            const { writeType, member } = resolveMemberWrite(existingMember?.member, memberWriteRequests);
            resolvedMemberWrites.set(memberUuid, { writeRequest: memberWriteRequests.at(-1), writeType, member });
        }
        return resolvedMemberWrites;
    }

    /**
     * Writes every non-'none' resolution from a prior resolveMemberWritesAsync call. Callers
     * that haven't already resolved (there currently are none in production code -- every call
     * site needs to check for a no-op first anyway) should call resolveMemberWritesAsync
     * themselves and pass the result here, rather than this method resolving again internally.
     *
     * @param {Object} params
     * @param {FhirRequestInfo} params.requestInfo
     * @param {string} params.base_version
     * @param {string} params.groupUuid - parent Group's _uuid, stamped onto every GroupMember
     *   document this call touches (same value resolveMemberWritesAsync was called with, for
     *   these same writes).
     * @param {number} params.groupVersionId - parent Group's meta.versionId at time of write;
     *   stamped onto every GroupMember document this call touches (create or update) as that
     *   document's own meta.versionId too -- there is no independent per-member version
     *   counter, so a membership document's meta.versionId always tells you exactly which Group
     *   version last touched it.
     * @param {Date} params.groupLastUpdated - parent Group's meta.lastUpdated at time of write;
     *   stamped onto every GroupMember document this call touches, so every one created/updated
     *   by the same PATCH shares one identical lastUpdated with each other and with the Group
     *   itself.
     * @param {string} params.sourceAssigningAuthority - copied from the owning Group
     * @param {Coding[]|undefined} params.securityTags - copied from the owning Group's meta.security
     * @param {Map<string, {writeRequest: Object, writeType: 'create'|'update'|'delete'|'none', member: Object|undefined}>} params.resolvedMemberWrites
     *   the result of a prior resolveMemberWritesAsync call against these same requested writes.
     * @returns {Promise<Array<{reference:string, operation:'create'|'update'|'delete'|'none'}>>}
     * @throws {Error} if any create/update fails to write, so the caller never goes on to write
     *   the Group itself against a roster that isn't there.
     */
    async applyResolvedMemberWritesAsync({ requestInfo, base_version, groupUuid, groupVersionId, groupLastUpdated, sourceAssigningAuthority, securityTags, resolvedMemberWrites }) {
        if (!resolvedMemberWrites || resolvedMemberWrites.size === 0) {
            return [];
        }

        const outcomes = [];
        const docsToDelete = [];
        let hasBufferedWrite = false;

        for (const [memberUuid, { writeRequest, writeType, member }] of resolvedMemberWrites) {
            outcomes.push({ reference: writeRequest.entity.reference, operation: writeType });

            if (writeType === 'none') {
                continue;
            }

            const doc = FhirResourceWriteSerializer.serialize({
                obj: {
                    resourceType: GROUP_MEMBER_RESOURCE_TYPE,
                    id: memberUuid,
                    _uuid: memberUuid,
                    meta: {
                        versionId: `${groupVersionId}`,
                        lastUpdated: groupLastUpdated,
                        security: securityTags
                    },
                    _sourceAssigningAuthority: sourceAssigningAuthority,
                    groupUuid,
                    member
                }
            });

            if (writeType === 'delete') {
                docsToDelete.push(doc);
                continue;
            }

            if (writeType === 'create') {
                await this.fastDatabaseBulkInserter.insertOneAsync({
                    requestInfo,
                    resourceType: GROUP_MEMBER_RESOURCE_TYPE,
                    doc
                });
            } else {
                await this.fastDatabaseBulkInserter.replaceOneAsync({
                    requestInfo,
                    resourceType: GROUP_MEMBER_RESOURCE_TYPE,
                    uuid: memberUuid,
                    doc
                });
            }
            hasBufferedWrite = true;
        }

        if (hasBufferedWrite) {
            const results = await this.fastDatabaseBulkInserter.executeAsync({ requestInfo, base_version });
            const failedResults = results.filter((result) => result.issue);
            if (failedResults.length > 0) {
                logError('Error writing Group members', {
                    args: {
                        requestId: requestInfo.requestId,
                        groupUuid,
                        issues: failedResults.map((result) => result.issue)
                    }
                });
                throw new Error('Error writing Group members');
            }
        }

        if (docsToDelete.length > 0) {
            // Cloned FhirRequestInfo overrides method to 'DELETE' for the tombstone.
            // removeHelper.deleteManyAsync self-flushes (history then delete), unlike the
            // buffered writes above. preserveLastUpdated: true keeps the groupLastUpdated already
            // stamped on each doc above -- without it, deleteManyAsync unconditionally overwrites
            // meta.lastUpdated with the current wall-clock time, breaking four-way parity
            // (Group/Group_History/GroupMember/GroupMember_History must all share the same
            // lastUpdated) specifically for the remove/tombstone case.
            await this.removeHelper.deleteManyAsync({
                requestInfo: new FhirRequestInfo({ ...requestInfo, method: 'DELETE' }),
                resourceType: GROUP_MEMBER_RESOURCE_TYPE,
                resources: docsToDelete,
                base_version,
                preserveLastUpdated: true
            });
        }

        return outcomes;
    }

    /**
     * Tombstones then hard-deletes every GroupMember row of an extended Group, as the first half
     * of deleting that Group (the Group document itself is deleted by the caller afterwards --
     * never before: a Group deleted first and a crash before this ran would orphan its rows with
     * no way for a retry to find them again).
     *
     * Works in batches, one after another. Each pass re-queries the next `batchSize` rows still
     * present for the Group (index-backed on groupUuid) and tombstones+deletes them via
     * RemoveHelper.deleteManyAsync (history is written before the delete), until none remain. So
     * memory holds at most one batch, and a retry after a crash simply finds only what is left.
     *
     * Known gap: a member PATCH racing this delete can commit rows after the final empty read
     * above. Once the caller then deletes the Group, those rows are left behind and a retried
     * DELETE gets a 404, so it never reaches this cascade again.
     *
     * The live rows are handed to RemoveHelper as they are: the DELETE history entry is the row's
     * last-known state (its own member and versionId), stamped with the time of the delete, like
     * any other resource delete. (A PATCH remove, by contrast, stamps the Group's new version.)
     *
     * @param {Object} params
     * @param {FhirRequestInfo} params.requestInfo
     * @param {string} params.base_version
     * @param {string} params.groupUuid - _uuid of the Group being deleted
     * @returns {Promise<number>} number of GroupMember rows deleted
     */
    async cascadeDeleteForGroupAsync({ requestInfo, base_version, groupUuid }) {
        const batchSize = this.configManager.groupMemberCascadeDeleteBatchSize;
        const deleteRequestInfo = new FhirRequestInfo({ ...requestInfo, method: 'DELETE' });
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: GROUP_MEMBER_RESOURCE_TYPE,
            base_version
        });

        let totalDeleted = 0;
        let consecutiveNoProgress = 0;
        while (true) {
            const cursor = await databaseQueryManager.findAsync({
                query: { groupUuid },
                options: { limit: batchSize, projection: { _id: 0 } }
            });
            const rows = await cursor.toArrayAsync();
            if (rows.length === 0) {
                logInfo('Cascade delete of GroupMember rows for Group finished', {
                    groupUuid, totalDeleted
                });
                return totalDeleted;
            }

            const deleted = await this.removeHelper.deleteManyAsync({
                requestInfo: deleteRequestInfo,
                resourceType: GROUP_MEMBER_RESOURCE_TYPE,
                resources: rows,
                base_version,
                skipAccessLogAndPostSave: true
            });
            if (deleted === 0) {
                // The delete filter is exactly the _uuids just found, so 0 deleted means they are
                // already gone: a concurrent or retried delete of this Group removed them, or the
                // read hit a replica that has not applied our previous delete yet. Wait a little,
                // then re-query for whatever is left.
                consecutiveNoProgress += 1;
                if (consecutiveNoProgress >= CASCADE_MAX_NO_PROGRESS_PASSES) {
                    throw new Error(
                        `GroupMember cascade delete made no progress for Group ${groupUuid}: ` +
                        `${rows.length} rows found but none deleted, ${consecutiveNoProgress} times in a row`
                    );
                }
                const backoffMs = Math.min(
                    CASCADE_NO_PROGRESS_BACKOFF_MS * 2 ** (consecutiveNoProgress - 1),
                    CASCADE_NO_PROGRESS_BACKOFF_MAX_MS
                );
                await new Promise(resolve => setTimeout(resolve, backoffMs));
                continue;
            }
            consecutiveNoProgress = 0;
            totalDeleted += deleted;
            // The per-row access-log entries are skipped, so log which members were deleted here;
            // each member's DELETE history entry is the full record.
            logInfo('Cascade deleted GroupMember rows for Group', {
                groupUuid,
                deleted,
                totalDeleted,
                memberUuids: rows.map(row => row._uuid).join(',')
            });
        }
    }

    /**
     * Cursor over a Group's roster rows.
     * @param {Object} params
     * @param {string} params.base_version
     * @param {string} params.groupUuid
     * @param {string[]} [params.memberUuids] - when given, only rows whose member.entity._uuid is one
     *   of these (e.g. `Patient/<uuid>`); an empty list matches no rows
     * @returns {Promise<import('../databaseCursor').DatabaseCursor>}
     */
    async getMemberCursorAsync({ base_version, groupUuid, memberUuids }) {
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: GROUP_MEMBER_RESOURCE_TYPE,
            base_version
        });
        return await databaseQueryManager.findAsync({
            query: buildMemberRowQuery({ groupUuid, memberUuids })
        });
    }

    /**
     * Reads one page of a Group's roster, ordered by _uuid (index groupUuid_1__uuid_1). Mongo
     * applies sort/skip/limit, so at most `count` rows are ever materialized, however large the
     * roster is.
     *
     * @param {Object} params
     * @param {string} params.base_version
     * @param {string} params.groupUuid
     * @param {number} params.offset - rows to skip
     * @param {number} params.count - rows to return
     * @param {number} [params.maxTimeMS] server-side time limit for the read (bounds a deep skip),
     *   omitted when not set
     * @param {string[]} [params.memberUuids] - when given, only rows whose member.entity._uuid is one
     *   of these (e.g. `Patient/<uuid>`); an empty list matches no rows
     * @returns {Promise<{members: Object[], queryItem: {query: Object, collectionName: string}, options: Object}>}
     * members are the Group.member objects of the rows; queryItem/options describe the Mongo query
     * that ran, for _debug output
     */
    async getMemberPageAsync({ base_version, groupUuid, offset, count, maxTimeMS, memberUuids }) {
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: GROUP_MEMBER_RESOURCE_TYPE,
            base_version
        });
        const query = buildMemberRowQuery({ groupUuid, memberUuids });
        const options = {
            projection: { member: 1, _uuid: 1, _id: 0 },
            sort: { _uuid: 1 },
            skip: offset,
            limit: count
        };
        let cursor = await databaseQueryManager.findAsync({ query, options });
        if (maxTimeMS) {
            cursor = cursor.maxTimeMS({ milliSecs: maxTimeMS });
        }
        const rows = await cursor.toArrayAsync();
        return {
            members: rows.map((row) => row.member).filter(Boolean),
            queryItem: { query, collectionName: GROUP_MEMBER_COLLECTION_NAME },
            options
        };
    }

    /**
     * Deletes every GroupMember_4_0_0 row of groupUuid that was not written for the given Group
     * version.
     *
     * Its one caller is groupPromotion.js's promoteGroup, which passes the version the promotion
     * claims (v+1). A Group that has never extended has no legitimate rows, so any row stamped
     * with another version is left over from an earlier promotion attempt (or from an earlier life
     * of a deleted and recreated Group, whose versions restarted). Rows stamped v+1 are kept: they
     * belong to this promotion or to a concurrent one writing the same version, so two promotions
     * never delete each other's roster.
     *
     * @param {Object} params
     * @param {FhirRequestInfo} params.requestInfo
     * @param {string} params.base_version
     * @param {string} params.groupUuid
     * @param {number} params.versionId - rows stamped with any other version are deleted.
     * @returns {Promise<number>} how many rows were removed
     */
    async removeMembersNotAtVersionAsync({ requestInfo, base_version, groupUuid, versionId }) {
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: GROUP_MEMBER_RESOURCE_TYPE,
            base_version
        });
        const cursor = await databaseQueryManager.findAsync({
            query: { groupUuid, 'meta.versionId': { $ne: `${versionId}` } }
        });
        // Raw documents, not toObjectArrayAsync(): deleteManyAsync only needs the plain field values.
        const existingMembers = await cursor.toArrayAsync();
        if (existingMembers.length === 0) {
            return 0;
        }

        // Cloned FhirRequestInfo overrides method to 'DELETE' for the tombstone, same as
        // applyResolvedMemberWritesAsync's own delete branch. No preserveLastUpdated here: unlike
        // that branch, these rows aren't being deleted as part of the same write that just
        // stamped a fresh groupLastUpdated on them -- they're stale leftovers being garbage
        // collected, so the tombstone should carry the real time of deletion.
        await this.removeHelper.deleteManyAsync({
            requestInfo: new FhirRequestInfo({ ...requestInfo, method: 'DELETE' }),
            resourceType: GROUP_MEMBER_RESOURCE_TYPE,
            resources: existingMembers,
            base_version
        });
        return existingMembers.length;
    }

    /**
     * Reconstructs the roster as it stood at a point in time, straight from
     * GroupMember_4_0_0_History -- the live GroupMember_4_0_0 collection is never consulted.
     * That's what makes this correct for a membership that was hard-deleted and never revived
     * (no live row exists for it, ever again) and for a Group that was deleted and recreated
     * (live-collection state resets; history doesn't) -- see design doc §6.
     *
     * For each row identity (_uuid), only the latest history entry at or before
     * targetLastUpdated survives; if that latest entry is a tombstone (request.method ===
     * 'DELETE') the row is dropped entirely, since the membership was already removed as of
     * that moment.
     *
     * Backed by the GroupMember_4_0_0_History compound index (customIndexes.js): match by
     * groupUuid, then $sort/$group using the same key order/directions as that index lets
     * MongoDB's $groupByDistinctScan optimization walk it directly (FETCH<-DISTINCT_SCAN, no
     * blocking SORT/GROUP), verified against 55k rows. Keep the $sort spec here in lockstep with
     * the index if either changes.
     *
     * @param {Object} params
     * @param {string} params.base_version
     * @param {string} params.groupUuid
     * @param {Date} params.targetLastUpdated - the target Group version's own meta.lastUpdated
     * @param {string} [params.afterUuid] - resume past this row identity (exclusive). Rows stream
     *   out in ascending resource._uuid order (see the $sort stage below), so this is how a
     *   caller resumes a stream after a mid-read failure without re-emitting or skipping rows --
     *   see MongoReadableStream's timeout-retry path.
     * @param {number} [params.maxTimeMS] - per-query server-side timeout, widened by a caller
     *   retrying after a timeout (see streamGroupMemberArrayAsync's rebuildCursorAsync).
     * @returns {Promise<import('mongodb').AggregationCursor>} yields plain GroupMember documents
     *   (same shape as getMemberCursorAsync's live rows), one per membership still active as of
     *   targetLastUpdated
     */
    async getMemberCursorAtAsync({ base_version, groupUuid, targetLastUpdated, afterUuid, maxTimeMS }) {
        const resourceLocator = this.resourceLocatorFactory.createResourceLocator({
            resourceType: GROUP_MEMBER_RESOURCE_TYPE,
            base_version
        });
        const historyCollection = await resourceLocator.getHistoryCollectionAsync();
        const matchStage = {
            'resource.groupUuid': groupUuid,
            'resource.meta.lastUpdated': { $lte: targetLastUpdated }
        };
        if (afterUuid) {
            matchStage['resource._uuid'] = { $gt: afterUuid };
        }
        return historyCollection.aggregate([
            {
                $match: matchStage
            },
            {
                $sort: {
                    'resource._uuid': 1,
                    'resource.meta.lastUpdated': -1,
                    _id: 1
                }
            },
            {
                $group: {
                    _id: '$resource._uuid',
                    latest: { $first: '$$ROOT' }
                }
            },
            {
                $match: {
                    'latest.request.method': { $ne: 'DELETE' }
                }
            },
            {
                $replaceRoot: { newRoot: '$latest.resource' }
            }
        ], ...(maxTimeMS ? [{ maxTimeMS }] : []));
    }

    /**
     * One seek page of a Group's Patient member rows, for $export seed resolution. Ordered and
     * seeked on _uuid via groupUuid_1__uuid_1; the Patient-prefix filter runs in the query so
     * `limit` counts only Patient rows. Active and inactive rows alike. No tenant filter -- the
     * caller has already fetched the parent Group under the export's tenant scope (§7).
     *
     * @param {Object} params
     * @param {string} params.base_version
     * @param {string} params.groupUuid
     * @param {string|null} params.afterUuid - _uuid of the last row of the previous page; null for the first page
     * @param {number} params.limit
     * @returns {Promise<Array<{_uuid: string, member: {entity: {reference: string}}}>>}
     */
    async getPatientMemberReferencesPageAsync({ base_version, groupUuid, afterUuid, limit }) {
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: GROUP_MEMBER_RESOURCE_TYPE,
            base_version
        });
        const query = { groupUuid, 'member.entity.reference': { $regex: /^Patient\// } };
        if (afterUuid) {
            query._uuid = { $gt: afterUuid };
        }
        const cursor = await databaseQueryManager.findAsync({
            query,
            options: {
                projection: { _id: 0, _uuid: 1, 'member.entity.reference': 1 },
                sort: { _uuid: 1 },
                limit
            }
        });
        return await cursor.toArrayAsync();
    }

}

module.exports = { MongoGroupMemberRepository };
