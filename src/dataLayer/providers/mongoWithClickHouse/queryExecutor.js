const { logInfo, logError, logWarn } = require('../../../operations/common/logging');
const { isUuid, generateUUIDv5 } = require('../../../utils/uid.util');
const { SECURITY_TAG_SYSTEMS } = require('../../../constants/securityTagSystems');
const { QueryBuilder } = require('./queryBuilder');

/**
 * Executor for ClickHouse Group member queries
 *
 * Orchestrates query execution and result mapping:
 * 1. Execute ClickHouse query for the page of member rows
 * 2. Map each row to its Group's `_uuid` (see _resolveGroupUuidsAsync)
 * 3. Fetch full Group resources from MongoDB by `_uuid`
 * 4. Set pagination metadata
 */
class QueryExecutor {
    /**
     * Executes full group member search workflow
     *
     * @param {Object} params
     * @param {Object} params.clickHouseManager - ClickHouse client manager
     * @param {Object} params.mongoProvider - MongoDB storage provider
     * @param {Object} params.queryDef - Query definition from QueryBuilder
     * @param {string} params.queryDef.query - SQL query string
     * @param {Object} params.queryDef.query_params - Query parameters
     * @param {number} params.limit - Page size
     * @param {{accessTagClauses: string[][], ownerTagClauses: string[][]}} [params.securityTagClauses] -
     *     The query's AND-ed tag clauses (QueryParser.extractSecurityTags)
     * @param {Object} params.options - Original query options
     * @param {Object} params.extraInfo - Extra info for MongoDB query
     * @returns {Promise<import('../../databaseCursor').DatabaseCursor>}
     */
    static async executeGroupMemberSearch({
        clickHouseManager,
        mongoProvider,
        queryDef,
        limit,
        securityTagClauses = { accessTagClauses: [], ownerTagClauses: [] },
        options,
        extraInfo
    }) {
        // Execute ClickHouse query. Any requested `_id` constraint has already
        // been pushed into the SQL (WHERE group_id IN (...)), so LIMIT and
        // ordering apply to the id-filtered set and the page is authoritative.
        const pageRows = (await this._executeClickHouseQuery(clickHouseManager, queryDef)) || [];

        logInfo('ClickHouse member search results', {
            memberReferenceUuid: queryDef.query_params.memberReferenceUuid,
            memberReferenceSourceId: queryDef.query_params.memberReferenceSourceId,
            pageSize: pageRows.length
        });

        // Fetch full Group resources from MongoDB
        if (pageRows.length === 0) {
            return this._fetchEmptyResult(mongoProvider, options, extraInfo);
        }

        const groupUuids = await this._resolveGroupUuidsAsync(clickHouseManager, pageRows);
        if (groupUuids.length === 0) {
            return this._fetchEmptyResult(mongoProvider, options, extraInfo);
        }

        const mongoResult = await this._fetchGroupsFromMongo({
            mongoProvider,
            groupUuids,
            securityTagClauses,
            options,
            extraInfo
        });

        // Set pagination metadata
        if (pageRows.length === limit) {
            // Got a full page, might have more results
            // The bundleManager will use the last resource's id to create the next link
            mongoResult._hasMore = true;
        }

        return mongoResult;
    }

    /**
     * Executes ClickHouse query with error handling
     *
     * @param {Object} manager - ClickHouse client manager
     * @param {Object} queryDef - Query definition
     * @param {string} queryDef.query - SQL query string
     * @param {Object} queryDef.query_params - Query parameters
     * @returns {Promise<Array>} Query results
     * @private
     */
    static async _executeClickHouseQuery(manager, queryDef) {
        try {
            return await manager.queryAsync(queryDef);
        } catch (queryError) {
            logError('Error executing ClickHouse query', {
                error: queryError.message,
                stack: queryError.stack,
                query: queryDef.query,
                queryParams: queryDef.query_params
            });
            throw queryError;
        }
    }

    /**
     * Maps each member row of the page to the `_uuid` of its Group. A row holds the Group's
     * resource `id`, which two tenants can share, so the `_uuid` is computed as the server
     * computes it on write: the `id` itself when it is a uuid, and otherwise the uuid v5 of
     * `id|sourceAssigningAuthority`, with the authority read from the current state table for
     * the same (group_id, entity_reference) row. A row whose authority is not found is left
     * out and logged, so the search never falls back to every Group with that `id`.
     *
     * @param {Object} manager - ClickHouse client manager
     * @param {{group_id: string, entity_reference: string}[]} pageRows - Member rows of the page
     * @returns {Promise<string[]>} The Groups' `_uuid`s, in page order, without duplicates
     * @private
     */
    static async _resolveGroupUuidsAsync(manager, pageRows) {
        const rowsNeedingAuthority = pageRows.filter(row => !isUuid(row.group_id));
        const authorityByRow = new Map();
        if (rowsNeedingAuthority.length > 0) {
            const authorityRows = await this._executeClickHouseQuery(
                manager,
                QueryBuilder.buildGroupSourceAssigningAuthorityQuery({
                    groupIds: [...new Set(rowsNeedingAuthority.map(row => row.group_id))],
                    entityReferences: [...new Set(rowsNeedingAuthority.map(row => row.entity_reference))]
                })
            );
            for (const row of authorityRows || []) {
                authorityByRow.set(
                    this._rowKey(row),
                    row.group_source_assigning_authority
                );
            }
        }

        const groupUuids = new Set();
        for (const row of pageRows) {
            if (isUuid(row.group_id)) {
                groupUuids.add(row.group_id);
                continue;
            }
            const sourceAssigningAuthority = authorityByRow.get(this._rowKey(row));
            if (!sourceAssigningAuthority) {
                logWarn('Group member row has no source assigning authority; leaving it out', {
                    groupId: row.group_id
                });
                continue;
            }
            groupUuids.add(generateUUIDv5(`${row.group_id}|${sourceAssigningAuthority}`));
        }
        return [...groupUuids];
    }

    /**
     * Returns the key that pairs a member row with its authority row.
     *
     * @param {{group_id: string, entity_reference: string}} row
     * @returns {string}
     * @private
     */
    static _rowKey({ group_id, entity_reference }) {
        return JSON.stringify([group_id, entity_reference]);
    }

    /**
     * Fetches full Group resources from MongoDB by `_uuid`
     *
     * @param {Object} params
     * @param {Object} params.mongoProvider - MongoDB storage provider
     * @param {string[]} params.groupUuids - The Groups' `_uuid`s
     * @param {{accessTagClauses: string[][], ownerTagClauses: string[][]}} params.securityTagClauses -
     *     The query's AND-ed tag clauses
     * @param {Object} params.options - Original query options
     * @param {Object} params.extraInfo - Extra info for MongoDB query
     * @returns {Promise<import('../../databaseCursor').DatabaseCursor>}
     * @private
     */
    static async _fetchGroupsFromMongo({
        mongoProvider,
        groupUuids,
        securityTagClauses,
        options,
        extraInfo
    }) {
        // MongoDB fetches ONLY this page (no skip/limit/sort - ClickHouse handled pagination).
        // The query's tag clauses are re-applied, one $elemMatch per clause, as a second check
        // on the fetched Groups.
        const { accessTagClauses = [], ownerTagClauses = [] } = securityTagClauses || {};
        const conditions = [
            { _uuid: { $in: groupUuids } },
            ...accessTagClauses.map((codes) => ({
                'meta.security': { $elemMatch: { system: SECURITY_TAG_SYSTEMS.ACCESS, code: { $in: codes } } }
            })),
            ...ownerTagClauses.map((codes) => ({
                'meta.security': { $elemMatch: { system: SECURITY_TAG_SYSTEMS.OWNER, code: { $in: codes } } }
            }))
        ];
        const mongoQuery = conditions.length === 1 ? conditions[0] : { $and: conditions };
        const mongoOptions = {
            ...options,
            limit: groupUuids.length,  // Limit to this page size
            skip: undefined,         // ClickHouse handled pagination
            sort: [['id', 1]]        // Sort by id ascending to match ClickHouse order
        };

        return await mongoProvider.findAsync({
            query: mongoQuery,
            options: mongoOptions,
            extraInfo
        });
    }

    /**
     * Returns empty result set when ClickHouse query returns no results
     *
     * @param {Object} mongoProvider - MongoDB storage provider
     * @param {Object} options - Original query options
     * @param {Object} extraInfo - Extra info for MongoDB query
     * @returns {Promise<import('../../databaseCursor').DatabaseCursor>}
     * @private
     */
    static async _fetchEmptyResult(mongoProvider, options, extraInfo) {
        return await mongoProvider.findAsync({
            query: { id: { $in: [] } },
            options: { ...options, limit: undefined, skip: undefined, sort: undefined },
            extraInfo
        });
    }
}

module.exports = { QueryExecutor };
