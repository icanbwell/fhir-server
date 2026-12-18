'use strict';

/**
 * The ClickHouse Group-by-member search gets a page of group ids from ClickHouse and re-fetches
 * those Groups from Mongo. Mongo can return fewer rows than ClickHouse listed (a Group deleted or
 * not yet synced), so the page looks short even though ClickHouse had more. The cursor carries the
 * storage layer's has-more signal, and both search paths must keep the `next` link when it is set.
 *
 * These tests go from QueryExecutor (ClickHouse client and Mongo collection faked at the driver
 * boundary) through searchBundleAsync and searchStreamingAsync with the real BundleManager. The
 * "wrapped" cases pass the cursor through a decorator that forwards only the cursor's declared
 * methods, as a future cursor wrapper would, so a signal carried in an undeclared field is lost.
 * The ClickHouse cursor cases pass a ClickHouseDatabaseCursor through both search paths, so its
 * own hasMore() is what keeps or drops `next`.
 */

const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

jest.mock('../../../../operations/common/logging', () => ({
    logError: jest.fn(),
    logInfo: jest.fn(),
    logDebug: jest.fn(),
    logWarn: jest.fn()
}));

jest.mock('../../../../operations/common/systemEventLogging', () => ({
    logTraceSystemEventAsync: jest.fn().mockResolvedValue(undefined),
    logSystemEventAsync: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../../../../utils/resourceUpdater', () => ({
    resourceReferenceUpdater: jest.fn().mockResolvedValue(undefined)
}));

jest.mock('../../../../fhir/serializers/4_0_0/custom_utils/referenceEnricher', () => ({
    enrichReferenceExtension: jest.fn()
}));

const { QueryExecutor } = require('../../../../dataLayer/providers/mongoWithClickHouse/queryExecutor');
const { MongoStorageProvider } = require('../../../../dataLayer/providers/mongoStorageProvider');
const { SearchBundleOperation } = require('../../../../operations/search/searchBundle');
const { SearchStreamingOperation } = require('../../../../operations/search/searchStreaming');
const { SearchManager } = require('../../../../operations/search/searchManager');
const { ResourceLocatorFactory } = require('../../../../operations/common/resourceLocatorFactory');
const { AuditLogger } = require('../../../../utils/auditLogger');
const { FhirLoggingManager } = require('../../../../operations/common/fhirLoggingManager');
const { ScopesValidator } = require('../../../../operations/security/scopesValidator');
const { BundleManager } = require('../../../../operations/common/bundleManager');
const { ResourceManager } = require('../../../../operations/common/resourceManager');
const { ConfigManager } = require('../../../../utils/configManager');
const { PostRequestProcessor } = require('../../../../utils/postRequestProcessor');
const { ParsedArgs } = require('../../../../operations/query/parsedArgs');
const { QueryItem } = require('../../../../operations/graph/queryItem');
const { ClickHouseDatabaseCursor } = require('../../../../dataLayer/databaseCursor/clickHouseDatabaseCursor');
const { RESOURCE_COLUMN_TYPES } = require('../../../../constants/clickHouseConstants');

const PAGE_SIZE = 3;

/**
 * Fake Mongo collection: `find` filters by `id $in` and sorts by id, like the Group re-fetch.
 * @param {Object[]} docs
 */
const createFakeCollection = (docs) => ({
    find: (query) => {
        const ids = query.id.$in;
        const matched = docs.filter(d => ids.includes(d.id)).sort((a, b) => a.id.localeCompare(b.id));
        let index = 0;
        return {
            namespace: { collection: 'Group_4_0_0', db: 'fhir' },
            hasNext: async () => index < matched.length,
            next: async () => (index < matched.length ? matched[index++] : null),
            maxTimeMS () { return this; },
            batchSize () { return this; },
            hint () { return this; }
        };
    }
});

/**
 * Decorator that forwards only the cursor class's declared methods, as a wrapper cursor would.
 * Fields set on the inner instance are not visible through it.
 * @param {Object} inner
 */
const wrapCursor = (inner) => {
    const wrapper = {};
    for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(inner))) {
        if (name !== 'constructor' && typeof inner[name] === 'function') {
            wrapper[name] = (...args) => inner[name](...args);
        }
    }
    return wrapper;
};

/**
 * Runs the ClickHouse Group member search: ClickHouse lists `groupIdsFromClickHouse`, Mongo holds
 * `groupIdsInMongo`.
 */
const executeGroupMemberSearchAsync = async ({ groupIdsFromClickHouse, groupIdsInMongo }) => {
    const docs = groupIdsInMongo.map(id => ({
        resourceType: 'Group',
        id,
        _uuid: `uuid-${id}`
    }));
    const resourceLocator = {
        _resourceType: 'Group',
        _base_version: '4_0_0',
        getCollectionAsync: async () => createFakeCollection(docs)
    };
    const mongoProvider = new MongoStorageProvider({ resourceLocator, databaseAttachmentManager: null });
    const clickHouseManager = {
        queryAsync: jest.fn().mockResolvedValue(groupIdsFromClickHouse.map(id => ({ group_id: id })))
    };
    return QueryExecutor.executeGroupMemberSearch({
        clickHouseManager,
        mongoProvider,
        queryDef: { query: 'SELECT group_id', query_params: {} },
        limit: PAGE_SIZE,
        options: { limit: PAGE_SIZE },
        extraInfo: {}
    });
};

const drainCursorAsync = async (cursor) => {
    const rows = [];
    while (await cursor.hasNext()) {
        rows.push(await cursor.next());
    }
    return rows;
};

const hasNextLink = (bundle) => (bundle.link || []).some(l => l.relation === 'next');

describe('search paths keep next when the ClickHouse storage reports more rows', () => {
    let searchManager;
    let deps;
    let parsedArgs;
    let requestInfo;

    beforeEach(() => {
        searchManager = Object.create(SearchManager.prototype);
        searchManager.constructQueryAsync = jest.fn().mockResolvedValue({ query: {}, columns: new Set() });
        searchManager.getCursorForQueryAsync = jest.fn();
        searchManager.readResourcesFromCursorAsync = jest.fn(({ cursor }) => drainCursorAsync(cursor));
        searchManager.streamResourcesFromCursorAsync = jest.fn();

        const resourceLocatorFactory = Object.create(ResourceLocatorFactory.prototype);
        resourceLocatorFactory.createResourceLocator = jest.fn().mockReturnValue({
            getCollectionName: () => 'Group_4_0_0'
        });
        const auditLogger = Object.create(AuditLogger.prototype);
        auditLogger.logAuditEntryAsync = jest.fn().mockResolvedValue(undefined);
        const fhirLoggingManager = Object.create(FhirLoggingManager.prototype);
        fhirLoggingManager.logOperationSuccessAsync = jest.fn().mockResolvedValue(undefined);
        fhirLoggingManager.logOperationFailureAsync = jest.fn().mockResolvedValue(undefined);
        const scopesValidator = Object.create(ScopesValidator.prototype);
        scopesValidator.verifyHasValidScopesAsync = jest.fn().mockResolvedValue(undefined);
        scopesValidator.isAdminScope = jest.fn().mockReturnValue(false);
        const resourceManager = Object.create(ResourceManager.prototype);
        resourceManager.getFullUrlForResource = jest.fn(({ protocol, host, base_version, resource }) =>
            `${protocol}://${host}/${base_version}/${resource.resourceType}/${resource.id}`);
        const configManager = Object.create(ConfigManager.prototype);
        Object.defineProperty(configManager, 'useAccessIndex', { get: () => false });
        Object.defineProperty(configManager, 'mongoTimeout', { get: () => 30000 });
        Object.defineProperty(configManager, 'defaultSortId', { get: () => '_uuid' });
        Object.defineProperty(configManager, 'enableReturnBundle', { get: () => true });
        const postRequestProcessor = Object.create(PostRequestProcessor.prototype);
        postRequestProcessor.add = jest.fn();

        deps = {
            searchManager,
            resourceLocatorFactory,
            auditLogger,
            fhirLoggingManager,
            scopesValidator,
            bundleManager: new BundleManager({ resourceManager }),
            configManager,
            postRequestProcessor
        };

        parsedArgs = Object.create(ParsedArgs.prototype);
        parsedArgs.base_version = '4_0_0';
        parsedArgs.parsedArgItems = [];
        parsedArgs.getRawArgs = jest.fn().mockReturnValue({});
        parsedArgs.isRequestById = jest.fn().mockReturnValue(false);

        requestInfo = {
            user: 'test-user',
            scope: 'user/*.read access/*.*',
            originalUrl: `/4_0_0/Group?member=Patient/synthetic-patient&_count=${PAGE_SIZE}`,
            personIdFromJwtToken: null,
            isUser: false,
            protocol: 'https',
            host: 'fhir.example.com',
            requestId: 'req-1',
            userRequestId: 'ureq-1',
            actor: null,
            userType: null,
            externalReqUrlPrefix: undefined,
            headers: {},
            accept: 'application/fhir+json'
        };
    });

    // The flag is read from the real ConfigManager getter (OMIT_NEXT_ON_SHORT_PAGE); unset is the default.
    const originalOmitNext = process.env.OMIT_NEXT_ON_SHORT_PAGE;
    const setOmitNextOnShortPage = (value) => {
        if (value === undefined) {
            delete process.env.OMIT_NEXT_ON_SHORT_PAGE;
        } else {
            process.env.OMIT_NEXT_ON_SHORT_PAGE = value;
        }
    };

    afterEach(() => {
        setOmitNextOnShortPage(originalOmitNext);
    });

    const cursorResult = (cursor) => ({
        columns: new Set(),
        originalQuery: new QueryItem({ query: {}, resourceType: 'Group', collectionName: 'Group_4_0_0' }),
        originalOptions: [{ limit: PAGE_SIZE }],
        resources: [],
        total_count: 0,
        indexHint: null,
        cursorBatchSize: 100,
        cursor
    });

    const runBufferedAsync = async (cursor) => {
        searchManager.getCursorForQueryAsync.mockResolvedValue(cursorResult(cursor));
        const operation = new SearchBundleOperation(deps);
        const bundle = await operation.searchBundleAsync({
            requestInfo,
            parsedArgs,
            resourceType: 'Group',
            useAggregationPipeline: false
        });
        return { bundle, ids: bundle.entry.map(e => e.resource.id) };
    };

    const runStreamingAsync = async (cursor) => {
        searchManager.getCursorForQueryAsync.mockResolvedValue(cursorResult(cursor));
        let bundle = null;
        let ids = [];
        // stands in for the stream writer: drains the cursor, counts the rows, builds the bundle
        searchManager.streamResourcesFromCursorAsync.mockImplementation(async ({ cursor: c, fnBundle }) => {
            const rows = await drainCursorAsync(c);
            const lastId = rows.length > 0 ? rows[rows.length - 1]._uuid : null;
            bundle = fnBundle(lastId, Date.now(), rows.length);
            ids = rows.map(r => r.id);
            return ids;
        });
        const operation = new SearchStreamingOperation(deps);
        const res = {
            setHeader: jest.fn(),
            type: jest.fn().mockReturnThis(),
            json: jest.fn().mockReturnThis(),
            status: jest.fn().mockReturnThis(),
            end: jest.fn(),
            headersSent: false
        };
        await operation.searchStreamingAsync({ requestInfo, res, parsedArgs, resourceType: 'Group' });
        return { bundle, ids };
    };

    const paths = { buffered: runBufferedAsync, streaming: runStreamingAsync };
    const wrappings = { unwrapped: (c) => c, wrapped: wrapCursor };

    test.each([
        ['buffered', 'unwrapped', ['g-1', 'g-2', 'g-3'], ['g-1', 'g-3'], '1', true],
        ['buffered', 'wrapped', ['g-1', 'g-2', 'g-3'], ['g-1', 'g-3'], '1', true],
        ['streaming', 'unwrapped', ['g-1', 'g-2', 'g-3'], ['g-1', 'g-3'], '1', true],
        ['streaming', 'wrapped', ['g-1', 'g-2', 'g-3'], ['g-1', 'g-3'], '1', true],
        ['buffered', 'wrapped', ['g-1', 'g-2'], ['g-1', 'g-2'], '1', false],
        ['streaming', 'wrapped', ['g-1', 'g-2'], ['g-1', 'g-2'], '1', false],
        ['buffered', 'wrapped', ['g-1', 'g-2'], ['g-1', 'g-2'], undefined, true],
        ['streaming', 'wrapped', ['g-1', 'g-2'], ['g-1', 'g-2'], undefined, true],
        ['buffered', 'wrapped', ['g-1', 'g-2', 'g-3'], ['g-1', 'g-3'], undefined, true],
        ['streaming', 'wrapped', ['g-1', 'g-2', 'g-3'], ['g-1', 'g-3'], undefined, true]
    ])('%s path, %s cursor, ClickHouse ids %j, Mongo rows %j, OMIT_NEXT_ON_SHORT_PAGE %s: next link present is %s',
        async (pathName, wrapping, groupIdsFromClickHouse, groupIdsInMongo, omitNextEnv, expectNext) => {
            setOmitNextOnShortPage(omitNextEnv);
            const cursor = await executeGroupMemberSearchAsync({ groupIdsFromClickHouse, groupIdsInMongo });

            const { bundle, ids } = await paths[pathName](wrappings[wrapping](cursor));

            expect(ids).toEqual(groupIdsInMongo);
            expect(hasNextLink(bundle)).toBe(expectNext);
        });

    /**
     * Builds a ClickHouseDatabaseCursor over synthetic Group rows. The page of fewer rows than
     * the limit with `hasMore` true is how a ClickHouse page looks when rows are dropped after
     * the limit was applied; it isolates the cursor's own has-more signal from the row count.
     */
    const createClickHouseCursor = ({ groupIds, hasMore }) => new ClickHouseDatabaseCursor({
        rows: groupIds.map(id => ({
            resource: JSON.stringify({ resourceType: 'Group', id, _uuid: `uuid-${id}` })
        })),
        resourceType: 'Group',
        base_version: '4_0_0',
        fhirResourceColumn: 'resource',
        fhirResourceColumnType: RESOURCE_COLUMN_TYPES.STRING,
        hasMore
    });

    test.each([
        ['buffered', ['g-1', 'g-2'], true, '1', true],
        ['streaming', ['g-1', 'g-2'], true, '1', true],
        ['buffered', ['g-1', 'g-2', 'g-3'], true, '1', true],
        ['streaming', ['g-1', 'g-2', 'g-3'], true, '1', true],
        ['buffered', ['g-1', 'g-2'], false, '1', false],
        ['streaming', ['g-1', 'g-2'], false, '1', false],
        ['buffered', ['g-1', 'g-2'], false, undefined, true],
        ['streaming', ['g-1', 'g-2'], false, undefined, true]
    ])('%s path, ClickHouse cursor with rows %j and hasMore %s, OMIT_NEXT_ON_SHORT_PAGE %s: next link present is %s',
        async (pathName, groupIds, hasMore, omitNextEnv, expectNext) => {
            setOmitNextOnShortPage(omitNextEnv);
            const cursor = createClickHouseCursor({ groupIds, hasMore });

            const { bundle, ids } = await paths[pathName](cursor);

            expect(ids).toEqual(groupIds);
            expect(hasNextLink(bundle)).toBe(expectNext);
        });
});
