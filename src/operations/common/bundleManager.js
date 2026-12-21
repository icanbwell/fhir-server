const moment = require('moment-timezone');
const { mongoQueryAndOptionsStringify, mongoQueryStringify } = require('../../utils/mongoQueryStringify');
const { logDebug } = require('./logging');
const { MongoExplainPlanHelper } = require('../../utils/mongoExplainPlanHelper');
const { assertTypeEquals } = require('../../utils/assertType');
const { ResourceManager } = require('./resourceManager');
const { removeDuplicatesWithLambda } = require('../../utils/list.util');
const { getCircularReplacer } = require('../../utils/getCircularReplacer');
const { QueryItem } = require('../graph/queryItem');

/**
 * This class creates a Bundle resource out of a list of resources
 */
class BundleManager {
    /**
     * constructor
     * @param {ResourceManager} resourceManager
     */
    constructor (
        {
            resourceManager
        }
    ) {
        /**
         * @type {ResourceManager}
         */
        this.resourceManager = resourceManager;
        assertTypeEquals(resourceManager, ResourceManager);
    }

    /**
     * creates a bundle from the given resources
     * @param {string|null} requestId
     * @param {string} type
     * @param {string | null} originalUrl
     * @param {string | null} host
     * @param {string | null} protocol
     * @param {string | null} [last_id]
     * @param {Resource[]} resources
     * @param {string} base_version
     * @param {number|null} [total_count]
     * @param {ParsedArgs} parsedArgs
     * @param {QueryItem|Query[]|QueryItem[]} originalQuery
     * @param {string | undefined} [databaseName]
     * @param {import('mongodb').FindOneOptions | import('mongodb').FindOneOptions[]| import('mongodb').FindOptions<import('mongodb').DefaultSchema>[]} originalOptions
     * @param {Set|undefined} [columns]
     * @param {number} stopTime
     * @param {number} startTime
     * @param {string|undefined} [indexHint]
     * @param {number | undefined} [cursorBatchSize]
     * @param {string | null} user
     * @param {import('mongodb').Document[]} explanations
     * @param {string[]|undefined} [allCollectionsToSearch]
     * @param {import('../../queryRewriters/rewriters/queryRewriter').AdditionalRewriteQuery[]} [additionalRewriteQueries] queries query rewriters ran on their own, listed in the `_debug` / `_explain` tags
     * @param {string|undefined} [externalReqUrlPrefix]
     * @param {boolean} [omitNextOnShortPage] when true, a page with fewer entries than the query limit
     *   gets no `id:above` next link: the cursor ran out, and the last row's id is not a cursor
     *   when the results are sorted by something other than that id
     *   (search callers pass true or false and the decision is logged either way; leave undefined elsewhere)
     * @param {number} [resourceCount] rows in the page when `resources` does not hold them (streaming); defaults to resources.length
     * @param {boolean} [storageHasMore] the storage layer's own signal that rows remain beyond this page; when true the next link is kept even if fewer rows came back
     * @return {Bundle}
     */
    createRawBundle({
        requestId,
        type,
        originalUrl,
        host,
        protocol,
        last_id,
        resources,
        base_version,
        total_count,
        parsedArgs,
        originalQuery,
        databaseName,
        originalOptions,
        columns,
        stopTime,
        startTime,
        indexHint,
        cursorBatchSize,
        user,
        explanations,
        allCollectionsToSearch,
        additionalRewriteQueries,
        externalReqUrlPrefix,
        omitNextOnShortPage,
        resourceCount,
        storageHasMore = false
    }) {
        /**
         * @type {BundleEntry[]}
         */
        const entries = resources.map((resource) => {
            return {
                id: resource.id,
                resource,
                fullUrl: this.resourceManager.getFullUrlForResource({ protocol, host, base_version, resource, externalReqUrlPrefix })
            };
        });

        const rowCount = resourceCount ?? entries.length;
        const isShortPage = omitNextOnShortPage && !storageHasMore &&
            this.isShortPage(rowCount, originalOptions);
        const nextCursorId = isShortPage ? null : last_id;
        // search callers always pass the flag (true or false), so the decision is logged for both;
        // other bundle builders leave it undefined and are not logged
        if (omitNextOnShortPage !== undefined) {
            // counts and booleans only: no ids, query or resource content
            logDebug('Search page next link decision', {
                args: {
                    limit: this.getSingleQueryLimit(originalOptions) ?? null,
                    rowCount,
                    storageHasMore,
                    nextOmitted: isShortPage,
                    nextKept: !isShortPage && Boolean(last_id)
                }
            });
        }

        return this.createRawBundleFromEntries(
            {
                requestId,
                type,
                originalUrl,
                host,
                protocol,
                last_id: nextCursorId,
                entries,
                base_version,
                total_count,
                parsedArgs,
                originalQuery,
                databaseName,
                originalOptions,
                columns,
                stopTime,
                startTime,
                indexHint,
                cursorBatchSize,
                user,
                explanations,
                allCollectionsToSearch,
                additionalRewriteQueries,
                externalReqUrlPrefix
            });

    }

    /**
     * Whether a page returned fewer rows than the query asked for. Only a single query with a
     * positive numeric limit can say so; without one this returns false (keep next). The search
     * paths always pass a single options object here: the extra queries that query rewriters run
     * on their own (for example the extended-group lookups) are appended to the options later,
     * inside createRawBundleFromEntries for the `_debug` / `_explain` tags, so they never affect
     * this decision. The several-queries guard only protects other callers.
     * Relies on no row being dropped between the query and the bundle: a dropped row would make a
     * full page look short and lose `next`. Where the storage layer can drop rows after it has
     * applied the limit (the ClickHouse roster re-fetched from Mongo), callers pass the storage's
     * own has-more signal to createRawBundle instead of relying on this row count.
     * Known gap, not covered by that signal: when every id on a full ClickHouse page is missing
     * from Mongo, the page has no rows, so there is no last id to build `next` from and the later
     * pages are unreachable. The behaviour predates the short-page check.
     * @param {number} count rows in the page
     * @param {import('mongodb').FindOptions|import('mongodb').FindOptions[]|undefined} originalOptions
     * @return {boolean}
     */
    isShortPage (count, originalOptions) {
        const limit = this.getSingleQueryLimit(originalOptions);
        if (limit === undefined) {
            return false;
        }
        return count < limit;
    }

    /**
     * The limit of a single query's options, or undefined when there are several queries or no
     * positive numeric limit.
     * @param {import('mongodb').FindOptions|import('mongodb').FindOptions[]|undefined} originalOptions
     * @return {number|undefined}
     */
    getSingleQueryLimit (originalOptions) {
        const options = Array.isArray(originalOptions) && originalOptions.length === 1
            ? originalOptions[0]
            : originalOptions;
        const limit = Array.isArray(options) ? undefined : options?.limit;
        return typeof limit === 'number' && limit > 0 ? limit : undefined;
    }

    /**
     * creates a raw bundle from the given resources
     * @param {string} requestId
     * @param {string} type
     * @param {string | null} originalUrl
     * @param {string | null} host
     * @param {string | null} protocol
     * @param {string | null} [last_id]
     * @param {BundleEntry[]} entries
     * @param {number|null} [total_count]
     * @param {ParsedArgs} parsedArgs
     * @param {QueryItem|QueryItem[]} originalQuery
     * @param {string | undefined} [databaseName]
     * @param {import('mongodb').FindOneOptions | import('mongodb').FindOneOptions[]} originalOptions
     * @param {Set|undefined} [columns]
     * @param {number} stopTime
     * @param {number} startTime
     * @param {string|undefined} [indexHint]
     * @param {number | undefined} [cursorBatchSize]
     * @param {string | null} user
     * @param {import('mongodb').Document[]} explanations
     * @param {string[]|undefined} [allCollectionsToSearch]
     * @param {import('../../queryRewriters/rewriters/queryRewriter').AdditionalRewriteQuery[]} [additionalRewriteQueries] queries query rewriters ran on their own, listed in the `_debug` / `_explain` tags
     * @param {string | null} [lastResourceLastUpdated]
     * @param {string|undefined} [externalReqUrlPrefix]
     * @param {string|null|undefined} [historyCursor] token of the next page of a ClickHouse history read
     * @return {Bundle}
     */
    createRawBundleFromEntries (
        {
            requestId,
            type,
            originalUrl,
            host,
            protocol,
            last_id,
            entries,
            total_count,
            parsedArgs,
            originalQuery,
            databaseName,
            originalOptions,
            columns,
            stopTime,
            startTime,
            indexHint,
            cursorBatchSize,
            user,
            explanations,
            allCollectionsToSearch,
            additionalRewriteQueries,
            lastResourceLastUpdated,
            externalReqUrlPrefix,
            historyCursor
    }) {

        if (Array.isArray(originalQuery)) {
            for (const q of originalQuery) {
                assertTypeEquals(q, QueryItem);
            }
        } else {
            assertTypeEquals(originalQuery, QueryItem);
        }

        /**
         * array of links
         */
        let link = null;

        const isEverythingOperation = originalUrl && originalUrl.includes('$everything');

        // find id of last resource
        if (originalUrl && !isEverythingOperation) {
            /**
             * Builds a bundle link URL, stripping protocol/host and base_version when externalReqUrlPrefix is set
             * @param {string} path
             * @return {string}
             */
            const buildLinkUrl = (path) => {
                if (externalReqUrlPrefix) {
                    // strip the base_version prefix (e.g., /4_0_0) from the path
                    return externalReqUrlPrefix + path.replace(/^\/\d+_\d+_\d+/, '');
                }
                return `${protocol}`.concat('://', `${host}`, `${path}`);
            };

            if (last_id || lastResourceLastUpdated || historyCursor) {
                // have to use a base url or URL() errors
                const baseUrl = 'https://example.org';
                /**
                 * url to get next page
                 * @type {URL}
                 */
                const nextUrl = new URL(originalUrl, baseUrl);
                // add pagination param
                if (last_id) {
                    nextUrl.searchParams.set('id:above', `${last_id}`);
                }
                else if (historyCursor) {
                    nextUrl.searchParams.set('_historyCursor', historyCursor);
                }
                else if (lastResourceLastUpdated) {
                    nextUrl.searchParams.set('_lastUpdated', `lt${lastResourceLastUpdated}`);
                }
                // remove the _getpagesoffset param since that will skip again from this id
                nextUrl.searchParams.delete('_getpagesoffset');
                link = [
                    {
                        relation: 'self',
                        url: buildLinkUrl(originalUrl)
                    },
                    {
                        relation: 'next',
                        url: buildLinkUrl(nextUrl.toString().replace(baseUrl, ''))
                    }
                ];
            } else {
                link = [
                    {
                        relation: 'self',
                        url: buildLinkUrl(originalUrl)
                    }
                ];
            }
        }
        // noinspection JSValidateTypes
        /**
         * @type {Bundle}
         */
        const bundle = {
            type,
            timestamp: moment.utc().format('YYYY-MM-DDThh:mm:ss.sss') + 'Z',
            entry: entries.length > 0 ? entries : null,
            link,
            resourceType: "Bundle"
        };
        if (total_count !== null) {
            bundle.total = total_count;
        }
        if (requestId) {
            bundle.id = requestId;
        }

        if (parsedArgs._explain || parsedArgs._debug || process.env.LOGLEVEL === 'DEBUG') {
            // add the queries the query rewriters ran on their own (e.g. the GroupMember lookup)
            ({ originalQuery, originalOptions, explanations, columns, allCollectionsToSearch } =
                this.addAdditionalRewriteQueries({
                    originalQuery,
                    originalOptions,
                    explanations,
                    columns,
                    allCollectionsToSearch,
                    additionalRewriteQueries
                }));
            /**
             * @type {[{[system]: string|undefined, [display]: string|undefined, [code]: string|undefined}]}
             */
            const tag = [
                {
                    system: 'https://www.icanbwell.com/query',
                    display: mongoQueryAndOptionsStringify({ query: originalQuery, options: originalOptions })
                },
                {
                    system: 'https://www.icanbwell.com/queryCollection',
                    code: Array.isArray(originalQuery)
                        ? originalQuery.map((q) => this.getQueryCollection(allCollectionsToSearch, q.collectionName)).join('|')
                        : this.getQueryCollection(allCollectionsToSearch, originalQuery.collectionName)
                },
                {
                    system: 'https://www.icanbwell.com/queryOptions',
                    display: this.getQueryOptions(originalOptions)
                },
                {
                    system: 'https://www.icanbwell.com/queryFields',
                    display: this.getQueryFields(columns)
                },
                {
                    system: 'https://www.icanbwell.com/queryTime',
                    display: `${(stopTime - startTime) / 1000}`
                }
            ];
            if (databaseName) {
                tag.push({
                    system: 'https://www.icanbwell.com/queryDatabase',
                    code: databaseName
                });
            }
            if (indexHint) {
                tag.push({
                    system: 'https://www.icanbwell.com/queryIndexHint',
                    code: indexHint
                });
            }
            if (explanations && explanations.length > 0) {
                tag.push({
                    system: 'https://www.icanbwell.com/queryExplain',
                    display: JSON.stringify(explanations, getCircularReplacer())
                });
                const explainer = new MongoExplainPlanHelper();
                // noinspection JSCheckFunctionSignatures
                const simpleExplanations = explanations
                    ? explanations.map((/** @type {{queryPlanner: Object, executionStats: Object, serverInfo: Object}} */ e, index) =>
                          explainer.quick_explain({
                              explanation: e,
                              query:
                                  Array.isArray(originalQuery) && originalQuery.length > index
                                      ? mongoQueryAndOptionsStringify({
                                            query: originalQuery[`${index}`],
                                            options: originalOptions || {}
                                        })
                                      : mongoQueryAndOptionsStringify({
                                            query: originalQuery,
                                            options: originalOptions || {}
                                        })
                          })
                      )
                    : [];
                tag.push({
                    system: 'https://www.icanbwell.com/queryExplainSimple',
                    display: JSON.stringify(simpleExplanations, getCircularReplacer())
                });
            }
            if (cursorBatchSize && cursorBatchSize > 0) {
                tag.push({
                    system: 'https://www.icanbwell.com/queryCursorBatchSize',
                    display: `${cursorBatchSize}`
                });
            }
            if (parsedArgs.chainDebugDisplay) {
                // append to the existing query tag rather than introducing a new tag system,
                // mirroring how this same tag already pipe-joins multiple collections' queries
                // for $everything (mongoQueryAndOptionsStringify above)
                tag[0].display += ` | ${parsedArgs.chainDebugDisplay}`;
            }
            bundle.meta = {
                tag
            };
            logDebug('', { user, args: bundle });
        }
        return bundle;
    }

    /**
     * @param {string} collectionName
     * @param {string[]|undefined} [allCollectionsToSearch]
     * @return {string|undefined}
     */
    getQueryCollection (allCollectionsToSearch, collectionName) {
        return allCollectionsToSearch ? allCollectionsToSearch.join(',') : collectionName;
    }

    /**
     * @param {import('mongodb').FindOneOptions | import('mongodb').FindOneOptions[]} originalOptions
     * @return {string|undefined}
     */
    getQueryOptions (originalOptions) {
        return originalOptions ? mongoQueryStringify(originalOptions) : null;
    }

    /**
     * Adds the queries that query rewriters ran on their own (e.g. the GroupMember lookup of
     * GroupMemberQueryRewriter) to the main query, the way $everything lists its queries: parallel
     * arrays of query / options / explanations, so the `query`, `queryCollection`, `queryOptions`,
     * `queryExplain` and `queryExplainSimple` tags pipe-join them. Returns the inputs unchanged
     * when there are none.
     * @param {QueryItem|QueryItem[]} originalQuery
     * @param {import('mongodb').FindOneOptions | import('mongodb').FindOneOptions[]} originalOptions
     * @param {import('mongodb').Document[]} [explanations]
     * @param {Set} [columns]
     * @param {string[]|undefined} [allCollectionsToSearch]
     * @param {import('../../queryRewriters/rewriters/queryRewriter').AdditionalRewriteQuery[]|undefined} [additionalRewriteQueries]
     * @return {{originalQuery: QueryItem|QueryItem[], originalOptions: Object|Object[], explanations: import('mongodb').Document[]|undefined, columns: Set|undefined, allCollectionsToSearch: string[]|undefined}}
     */
    addAdditionalRewriteQueries ({
        originalQuery,
        originalOptions,
        explanations,
        columns,
        allCollectionsToSearch,
        additionalRewriteQueries
    }) {
        if (!additionalRewriteQueries || additionalRewriteQueries.length === 0) {
            return { originalQuery, originalOptions, explanations, columns, allCollectionsToSearch };
        }
        return {
            originalQuery: [].concat(originalQuery, additionalRewriteQueries.map(q => q.queryItem)),
            originalOptions: [].concat(originalOptions || {}, additionalRewriteQueries.map(q => q.options)),
            explanations: [...(explanations || []), ...additionalRewriteQueries.flatMap(q => q.explanations || [])],
            columns: new Set([...(columns || []), ...additionalRewriteQueries.flatMap(q => [...(q.columns || [])])]),
            // the per-item collection names are what give `queryCollection` its `a|b` form
            allCollectionsToSearch: undefined
        };
    }

    /**
     * @param {Set|undefined} columns
     * @return {string|undefined}
     */
    getQueryFields (columns) {
        return columns ? mongoQueryStringify(Array.from(columns)) : null;
    }

    /**
     * Removes duplicate bundle entries
     * @param {BundleEntry[]} entries
     * @return {BundleEntry[]}
     */
    removeDuplicateEntries ({ entries }) {
        if (entries.length === 0) {
            return entries;
        }
        return removeDuplicatesWithLambda(entries,
            (a, b) => a.resource.resourceType === b.resource.resourceType && a.resource._uuid === b.resource._uuid
        );
    }
}

module.exports = {
    BundleManager
};
