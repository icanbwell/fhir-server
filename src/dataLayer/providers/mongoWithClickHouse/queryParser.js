const { logInfo, logDebug } = require('../../../operations/common/logging');
const { SECURITY_TAG_SYSTEMS } = require('../../../constants/securityTagSystems');

/**
 * Parser for MongoDB queries used in ClickHouse hybrid queries
 *
 * Extracts search criteria, security tags, and pagination parameters from MongoDB query objects.
 * Handles nested MongoDB operators ($and, $or, $in, $eq, $regex) and query normalization.
 */
class QueryParser {
    /**
     * Extracts pagination cursor from MongoDB query
     * Handles both direct _uuid.$gt and $and-nested _uuid.$gt patterns
     *
     * @param {Object} query - MongoDB query object
     * @returns {string|null} Group ID cursor or null
     */
    static extractPaginationCursor(query) {
        if (query._uuid?.$gt) {
            return query._uuid.$gt;
        }

        if (query.$and && Array.isArray(query.$and)) {
            for (const condition of query.$and) {
                if (condition._uuid?.$gt) {
                    return condition._uuid.$gt;
                }
            }
        }

        return null;
    }

    /**
     * Removes pagination fields from query
     * Returns new query object with _uuid removed and $and simplified
     *
     * @param {Object} query - MongoDB query object
     * @returns {Object} Cleaned query object
     */
    static cleanPaginationFromQuery(query) {
        const cleaned = { ...query };
        delete cleaned._uuid;

        if (cleaned.$and) {
            cleaned.$and = cleaned.$and.filter(c => !c._uuid || !c._uuid.$gt);

            // Simplify $and if empty or single item
            if (cleaned.$and.length === 0) {
                delete cleaned.$and;
            } else if (cleaned.$and.length === 1) {
                Object.assign(cleaned, cleaned.$and[0]);
                delete cleaned.$and;
            }
        }

        return cleaned;
    }

    /**
     * Extracts member search criteria from MongoDB query
     * Handles nested $and/$or operators and MongoDB operator unwrapping
     *
     * @param {Object} query - MongoDB query object
     * @returns {{memberUuid: string|null, memberSourceId: string|null, memberReference: string|null}}
     */
    static extractMemberCriteria(query) {
        const result = {
            memberUuid: null,
            memberSourceId: null,
            memberReference: null
        };

        /**
         * Unwraps MongoDB operators like $in, $eq to get the actual value
         * @param {*} value - The value to unwrap
         * @returns {*} The unwrapped value
         */
        const unwrapValue = (value) => {
            if (value && typeof value === 'object') {
                // Handle $in operator - take first value from array
                if (value.$in && Array.isArray(value.$in) && value.$in.length > 0) {
                    return value.$in[0];
                }
                // Handle $eq operator
                if (value.$eq !== undefined) {
                    return value.$eq;
                }
                // Handle other operators that might contain the value
                if (value.$regex) {
                    return value.$regex;
                }
            }
            return value;
        };

        // Direct field extraction with operator unwrapping
        if (query['member.entity._uuid']) {
            result.memberUuid = unwrapValue(query['member.entity._uuid']);
        }
        if (query['member.entity._sourceId']) {
            result.memberSourceId = unwrapValue(query['member.entity._sourceId']);
        }
        if (query['member.entity.reference']) {
            result.memberReference = unwrapValue(query['member.entity.reference']);
        }
        if (query['member']) {
            result.memberReference = unwrapValue(query['member']);
        }

        // Extract from $and array (recursive)
        if (query.$and && Array.isArray(query.$and)) {
            for (const condition of query.$and) {
                const extracted = this.extractMemberCriteria(condition);
                if (extracted.memberUuid) result.memberUuid = extracted.memberUuid;
                if (extracted.memberSourceId) result.memberSourceId = extracted.memberSourceId;
                if (extracted.memberReference) result.memberReference = extracted.memberReference;
            }
        }

        // Extract from $or array (recursive)
        if (query.$or && Array.isArray(query.$or)) {
            for (const condition of query.$or) {
                const extracted = this.extractMemberCriteria(condition);
                if (extracted.memberUuid) result.memberUuid = extracted.memberUuid;
                if (extracted.memberSourceId) result.memberSourceId = extracted.memberSourceId;
                if (extracted.memberReference) result.memberReference = extracted.memberReference;
            }
        }

        logInfo('Extracted member criteria', {
            query: JSON.stringify(query),
            result
        });

        return result;
    }

    /**
     * Extracts the security tag conditions of a MongoDB query for ClickHouse filtering
     *
     * Security tags in MongoDB queries look like:
     * { 'meta.security': { $elemMatch: { system: 'https://...', code: { $in: ['tag1', 'tag2'] } } } }
     * or, with the access index, { '_access.tag1': 1 }.
     *
     * In ClickHouse, these are stored as:
     * - access_tags Array(String) - from meta.security with system=access
     * - owner_tags Array(String) - from meta.security with system=owner
     *
     * Each condition becomes a clause: a list of codes of which the resource must carry at least
     * one. Clauses are AND-ed, as the conditions are in the query, so a caller's `_security`
     * filter is applied next to the scope's access filter and can only narrow it. A clause
     * maps to one `hasAny` in ClickHouse; merging clauses into one list would either widen the
     * filter (union) or drop resources that carry tags from both clauses (intersection).
     *
     * An `$or` yields a clause only when every branch has one, holding the codes of all the
     * branches: any resource matching a branch carries one of them. Conditions that cannot be
     * read as a clause (`$nor`, `$not`, other operators) are left out. Leaving a condition out
     * widens the ClickHouse filter but never past the scope's access filter, which the server
     * always AND-s into the query at the top level.
     *
     * @param {Object} query - MongoDB query object
     * @returns {{accessTagClauses: string[][], ownerTagClauses: string[][]}} AND-ed clauses
     */
    static extractSecurityTags(query) {
        const ACCESS_SYSTEM = SECURITY_TAG_SYSTEMS.ACCESS;
        const OWNER_SYSTEM = SECURITY_TAG_SYSTEMS.OWNER;

        /**
         * Extract codes from $elemMatch condition
         * @param {Object} elemMatch - $elemMatch condition object
         * @param {string} targetSystem - System URL to match
         * @returns {string[]} Array of codes
         */
        const extractCodesFromElemMatch = (elemMatch, targetSystem) => {
            if (!elemMatch || typeof elemMatch !== 'object') {
                return [];
            }

            // Check if system matches
            if (elemMatch.system !== targetSystem) {
                return [];
            }

            // Extract code(s)
            if (elemMatch.code) {
                if (typeof elemMatch.code === 'string') {
                    return [elemMatch.code];
                }
                if (elemMatch.code.$in && Array.isArray(elemMatch.code.$in)) {
                    return elemMatch.code.$in;
                }
                if (elemMatch.code.$eq) {
                    return [elemMatch.code.$eq];
                }
            }

            return [];
        };

        /**
         * Collects the AND-ed access and owner clauses of a query object
         * @param {Object} obj - Query object to search
         * @returns {{access: string[][], owner: string[][]}}
         */
        const extractClauses = (obj) => {
            const access = [];
            const owner = [];
            if (!obj || typeof obj !== 'object') {
                return { access, owner };
            }

            // Check for meta.security $elemMatch
            if (obj['meta.security'] && obj['meta.security'].$elemMatch) {
                const elemMatch = obj['meta.security'].$elemMatch;
                const accessCodes = extractCodesFromElemMatch(elemMatch, ACCESS_SYSTEM);
                if (accessCodes.length > 0) {
                    access.push(accessCodes);
                }
                const ownerCodes = extractCodesFromElemMatch(elemMatch, OWNER_SYSTEM);
                if (ownerCodes.length > 0) {
                    owner.push(ownerCodes);
                }
            }

            // Check for _access.* index fields (alternative MongoDB index-based query format)
            for (const key of Object.keys(obj)) {
                if (key.startsWith('_access.') && obj[key] === 1) {
                    access.push([key.substring('_access.'.length)]);
                }
            }

            // $and branches must all hold: keep every branch's clauses
            if (Array.isArray(obj.$and)) {
                for (const condition of obj.$and) {
                    const branch = extractClauses(condition);
                    access.push(...branch.access);
                    owner.push(...branch.owner);
                }
            }

            // $or: one clause with the codes of every branch, when each branch has a clause
            if (Array.isArray(obj.$or) && obj.$or.length > 0) {
                const branches = obj.$or.map(extractClauses);
                for (const [kind, clauses] of [['access', access], ['owner', owner]]) {
                    if (branches.every((branch) => branch[kind].length > 0)) {
                        clauses.push(branches.flatMap((branch) => branch[kind].flat()));
                    }
                }
            }
            return { access, owner };
        };

        /**
         * Removes duplicate codes in a clause and duplicate clauses
         * @param {string[][]} clauses
         * @returns {string[][]}
         */
        const dedupe = (clauses) => {
            const byKey = new Map();
            for (const clause of clauses) {
                const codes = [...new Set(clause)];
                byKey.set(JSON.stringify([...codes].sort()), codes);
            }
            return [...byKey.values()];
        };

        const { access, owner } = extractClauses(query);
        const result = {
            accessTagClauses: dedupe(access),
            ownerTagClauses: dedupe(owner)
        };

        logDebug('Extracted security tag clauses from query', result);

        return result;
    }

    /**
     * Whether a query (or any $and/$or/$nor branch of it) filters on a Group member field
     * @param {Object} query
     * @returns {boolean}
     */
    static hasMemberField(query) {
        if (!query || typeof query !== 'object') {
            return false;
        }
        return Object.entries(query).some(([key, value]) =>
            key === 'member' || key.startsWith('member.') ||
            (['$and', '$or', '$nor'].includes(key) && Array.isArray(value) &&
                value.some((v) => QueryParser.hasMemberField(v)))
        );
    }

    /**
     * Extracts requested resource id constraints from a MongoDB query.
     *
     * A `_id` search parameter is rewritten upstream into one of several field
     * shapes before it reaches this provider:
     * - `_uuid` (when the id is a uuid)
     * - `_sourceId` (when the id is a plain source id)
     * - `id` (raw id field)
     * - `_id` (Mongo document id)
     * each as an equality (`{ field: value }` or `{ field: { $eq } }`) or an
     * `$in` (`{ field: { $in: [...] } }`), possibly nested inside `$and`/`$or`.
     *
     * All matching values are collected so the caller can intersect them with
     * the group ids returned by ClickHouse. Returns null when no id constraint
     * is present (so callers can leave behavior unchanged).
     *
     * @param {Object} query - MongoDB query object
     * @returns {string[]|null} Requested ids, or null if none were specified
     */
    static extractRequestedIds(query) {
        const idFields = new Set(['id', '_id', '_uuid', '_sourceId']);
        const ids = new Set();

        /**
         * Collects id value(s) from a single field value (equality or $in)
         * @param {*} value - The field value to collect from
         */
        const collectFromValue = (value) => {
            if (value && typeof value === 'object') {
                if (Array.isArray(value.$in)) {
                    value.$in.forEach((v) => ids.add(v));
                    return;
                }
                if (value.$eq !== undefined) {
                    ids.add(value.$eq);
                    return;
                }
                // Unsupported operator shape (e.g. $gt cursor) - ignore
                return;
            }
            if (value !== undefined && value !== null) {
                ids.add(value);
            }
        };

        /**
         * Recursively walks the query, collecting id constraints
         * @param {Object} obj - Query object to search
         */
        const walk = (obj) => {
            if (!obj || typeof obj !== 'object') {
                return;
            }

            for (const [key, value] of Object.entries(obj)) {
                // A membership predicate (e.g. `member OR _uuid in extended Groups` from
                // GroupMemberQueryRewriter): ClickHouse answers membership itself, so ids
                // inside it are not requested ids.
                if (key === '$or' && Array.isArray(value) && value.some((v) => QueryParser.hasMemberField(v))) {
                    continue;
                }
                if (idFields.has(key)) {
                    collectFromValue(value);
                } else if ((key === '$and' || key === '$or') && Array.isArray(value)) {
                    value.forEach(walk);
                }
            }
        };

        walk(query);

        return ids.size > 0 ? [...ids] : null;
    }

    /**
     * Validates extracted member criteria and maps to ClickHouse columns
     *
     * ReferenceQueryRewriter transforms references before they reach us:
     * - Patient/123|client → member.entity._uuid = Patient/<uuidv5("123|client")>
     * - Patient/123 (no owner) → member.entity._sourceId = Patient/123
     *
     * We map these to the corresponding ClickHouse columns:
     * - memberUuid → entity_reference_uuid column
     * - memberSourceId → entity_reference_source_id column
     *
     * @param {Object} criteria - Extracted member criteria
     * @param {string|null} criteria.memberReference - Direct entity reference (not used for search)
     * @param {string|null} criteria.memberSourceId - Source ID reference
     * @param {string|null} criteria.memberUuid - UUID reference
     * @returns {{valid: boolean, entityReferenceUuid?: string, entityReferenceSourceId?: string, reason?: string}}
     */
    static validateMemberCriteria({ memberReference, memberSourceId, memberUuid }) {
        // UUID path: Patient/<uuidv5> from ReferenceQueryRewriter
        if (memberUuid?.includes('/')) {
            return { valid: true, entityReferenceUuid: memberUuid };
        }

        // SourceId path: Patient/123 (no owner suffix)
        if (memberSourceId?.includes('/')) {
            return { valid: true, entityReferenceSourceId: memberSourceId };
        }

        // Invalid: has value but missing resource type prefix
        if (memberUuid) {
            return { valid: false, reason: 'uuid_without_resource_type' };
        }
        if (memberSourceId) {
            return { valid: false, reason: 'source_id_without_resource_type' };
        }

        return { valid: false, reason: 'no_criteria' };
    }
}

module.exports = { QueryParser };
