'use strict';

/**
 * Unit tests for BundleManager
 *
 * Top 2 largest methods:
 * 1. createRawBundleFromEntries
 * 2. createRawBundle
 */

const { describe, beforeEach, afterEach, it, expect, jest } = require('@jest/globals');

// registered before BundleManager is required: this config does not hoist jest.mock
jest.mock('../../../../operations/common/logging', () => ({
    logError: jest.fn(),
    logInfo: jest.fn(),
    logDebug: jest.fn()
}));

const { BundleManager } = require('../../../../operations/common/bundleManager');
const { ResourceManager } = require('../../../../operations/common/resourceManager');
const { QueryItem } = require('../../../../operations/graph/queryItem');
const { logDebug } = require('../../../../operations/common/logging');

describe('BundleManager', () => {
    let bundleManager;
    let mockResourceManager;

    beforeEach(() => {
        mockResourceManager = Object.create(ResourceManager.prototype);
        mockResourceManager.getFullUrlForResource = jest.fn().mockImplementation(({ protocol, host, base_version, resource }) => {
            return `${protocol}://${host}/${base_version}/${resource.resourceType}/${resource.id}`;
        });

        bundleManager = new BundleManager({ resourceManager: mockResourceManager });
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    describe('createRawBundle', () => {
        it('creates bundle with entries from resources', () => {
            const resources = [
                { id: 'obs-1', resourceType: 'Observation', _uuid: 'uuid-1' },
                { id: 'obs-2', resourceType: 'Observation', _uuid: 'uuid-2' }
            ];
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundle({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation',
                host: 'localhost:3000',
                protocol: 'http',
                last_id: null,
                resources,
                base_version: '4_0_0',
                total_count: 2,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 1000,
                startTime: 0,
                user: 'test-user',
                explanations: []
            });

            expect(result.id).toBe('req-1');
            expect(result.total).toBe(2);
            expect(result.type).toBe('searchset');
            expect(result.entry.map(e => e.fullUrl)).toStrictEqual([
                'http://localhost:3000/4_0_0/Observation/obs-1',
                'http://localhost:3000/4_0_0/Observation/obs-2'
            ]);
            expect(mockResourceManager.getFullUrlForResource).toHaveBeenCalledTimes(2);
        });

        it('creates bundle with 0 resources', () => {
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundle({
                requestId: 'req-2',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation',
                host: 'localhost:3000',
                protocol: 'http',
                resources: [],
                base_version: '4_0_0',
                total_count: 0,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: []
            });

            expect(result.total).toBe(0);
        });

        it('creates bundle with single resource', () => {
            const resources = [{ id: 'obs-1', resourceType: 'Observation', _uuid: 'uuid-1' }];
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundle({
                requestId: 'req-3',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation',
                host: 'localhost:3000',
                protocol: 'http',
                resources,
                base_version: '4_0_0',
                total_count: 1,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: []
            });

            expect(result.total).toBe(1);
        });
    });

    describe('createRawBundle omitNextOnShortPage', () => {
        const buildBundle = ({ count, originalOptions, omitNextOnShortPage, resourceCount, storageHasMore }) => {
            const resources = Array.from({ length: count }, (_, i) => (
                { id: `obs-${i}`, resourceType: 'Observation', _uuid: `uuid-${i}` }
            ));
            return bundleManager.createRawBundle({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation?_count=3&_sort=-meta.lastUpdated',
                host: 'localhost:3000',
                protocol: 'http',
                last_id: count > 0 || resourceCount ? `uuid-${(resourceCount ?? count) - 1}` : null,
                resources,
                base_version: '4_0_0',
                total_count: count,
                parsedArgs: { _explain: false, _debug: false },
                originalQuery: new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' }),
                originalOptions,
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: [],
                omitNextOnShortPage,
                resourceCount,
                storageHasMore
            });
        };
        const hasNext = (bundle) => (bundle.link || []).some(l => l.relation === 'next');

        it.each([
            ['short page, flag on', 2, { limit: 3 }, true, undefined, false, false],
            ['empty page, flag on', 0, { limit: 3 }, true, undefined, false, false],
            ['full page, flag on', 3, { limit: 3 }, true, undefined, true, false],
            ['short page, flag off keeps old behavior', 2, { limit: 3 }, false, undefined, true, false],
            ['short page, options in a one element array', 2, [{ limit: 3 }], true, undefined, false, false],
            ['no limit in options keeps next', 2, {}, true, undefined, true, false],
            ['limit 0 keeps next', 2, { limit: 0 }, true, undefined, true, false],
            ['non numeric limit keeps next', 2, { limit: NaN }, true, undefined, true, false],
            ['undefined options keep next', 2, undefined, true, undefined, true, false],
            ['several queries keep next', 2, [{ limit: 3 }, { limit: 3 }], true, undefined, true, false],
            ['streamed count overrides entries (short)', 0, { limit: 3 }, true, 2, false, false],
            ['streamed count overrides entries (full)', 0, { limit: 3 }, true, 3, true, false],
            ['short page but storage reports more rows keeps next', 2, { limit: 3 }, true, undefined, true, true],
            ['streamed short page but storage reports more rows keeps next', 0, { limit: 3 }, true, 2, true, true],
            ['short page, storage reports no more rows', 2, { limit: 3 }, true, undefined, false, false]
        ])('%s', (name, count, originalOptions, omitNextOnShortPage, resourceCount, expectNext, storageHasMore) => {
            const bundle = buildBundle({ count, originalOptions, omitNextOnShortPage, resourceCount, storageHasMore });
            expect(hasNext(bundle)).toBe(expectNext);
        });

        it.each([
            ['short page omits next', 2, { limit: 3 }, false,
                { limit: 3, rowCount: 2, storageHasMore: false, nextOmitted: true, nextKept: false }],
            ['full page keeps next', 3, { limit: 3 }, false,
                { limit: 3, rowCount: 3, storageHasMore: false, nextOmitted: false, nextKept: true }],
            ['short page with storage reporting more keeps next', 2, { limit: 3 }, true,
                { limit: 3, rowCount: 2, storageHasMore: true, nextOmitted: false, nextKept: true }],
            ['empty page has no next to keep', 0, { limit: 3 }, false,
                { limit: 3, rowCount: 0, storageHasMore: false, nextOmitted: true, nextKept: false }],
            ['no limit logs a null limit', 2, {}, false,
                { limit: null, rowCount: 2, storageHasMore: false, nextOmitted: false, nextKept: true }]
        ])('logs the next link decision: %s', (name, count, originalOptions, storageHasMore, expectedArgs) => {
            buildBundle({ count, originalOptions, omitNextOnShortPage: true, resourceCount: undefined, storageHasMore });

            expect(logDebug).toHaveBeenCalledWith('Search page next link decision', { args: expectedArgs });
        });

        it('logs the next link decision as kept when the short-page check is off', () => {
            buildBundle({ count: 2, originalOptions: { limit: 3 }, omitNextOnShortPage: false, resourceCount: undefined, storageHasMore: false });

            expect(logDebug).toHaveBeenCalledWith('Search page next link decision', {
                args: { limit: 3, rowCount: 2, storageHasMore: false, nextOmitted: false, nextKept: true }
            });
        });

        it('does not log the next link decision when the caller does not pass the flag', () => {
            buildBundle({ count: 2, originalOptions: { limit: 3 }, omitNextOnShortPage: undefined, resourceCount: undefined, storageHasMore: false });

            expect(logDebug).not.toHaveBeenCalledWith('Search page next link decision', expect.anything());
        });
    });

    describe('createRawBundleFromEntries', () => {
        it('creates raw bundle with self link when no last_id', () => {
            const entries = [{ id: 'obs-1', resource: { id: 'obs-1', resourceType: 'Observation' }, fullUrl: 'http://localhost/Observation/obs-1' }];
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation',
                host: 'localhost:3000',
                protocol: 'http',
                last_id: null,
                entries,
                total_count: 1,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: []
            });

            expect(result.resourceType).toBe('Bundle');
            expect(result.link).toBeDefined();
            expect(result.link.length).toBe(1);
            expect(result.link[0].relation).toBe('self');
        });

        it('creates raw bundle with next link when last_id is present', () => {
            const entries = [{ id: 'obs-1', resource: { id: 'obs-1', resourceType: 'Observation' }, fullUrl: 'http://localhost/Observation/obs-1' }];
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation',
                host: 'localhost:3000',
                protocol: 'http',
                last_id: 'obs-1',
                entries,
                total_count: 10,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: []
            });

            expect(result.link.length).toBe(2);
            expect(result.link[0].relation).toBe('self');
            expect(result.link[1].relation).toBe('next');
            expect(result.link[1].url).toContain('id%3Aabove=obs-1');
        });

        it('sets null entry when entries is empty', () => {
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation',
                host: 'localhost:3000',
                protocol: 'http',
                entries: [],
                total_count: 0,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: []
            });

            expect(result.entry).toBeNull();
        });

        it('handles array of QueryItems', () => {
            const entries = [];
            const originalQuery = [
                new QueryItem({ query: { a: 1 }, resourceType: 'Observation', collectionName: 'Observation_4_0_0' }),
                new QueryItem({ query: { b: 2 }, resourceType: 'Condition', collectionName: 'Condition_4_0_0' })
            ];
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation',
                host: 'localhost:3000',
                protocol: 'http',
                entries,
                total_count: 0,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 200,
                startTime: 100,
                user: null,
                explanations: []
            });

            expect(result.total).toBe(0);
            expect(result.entry).toBeNull();
        });

        it('omits link when originalUrl is null', () => {
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: null,
                host: null,
                protocol: null,
                entries: [],
                total_count: null,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: []
            });

            expect(result.link).toBeNull();
        });

        it('uses externalReqUrlPrefix in link URLs when provided', () => {
            const entries = [{ id: 'obs-1', resource: { id: 'obs-1', resourceType: 'Observation' }, fullUrl: 'http://example.com/Observation/obs-1' }];
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation',
                host: 'localhost:3000',
                protocol: 'http',
                last_id: 'obs-1',
                entries,
                total_count: 1,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: [],
                externalReqUrlPrefix: 'https://api.example.com/fhir'
            });

            expect(result.link[0].url).toContain('https://api.example.com/fhir');
            expect(result.link[0].url).not.toContain('localhost');
        });

        it('uses lastResourceLastUpdated for next link when provided', () => {
            const entries = [{ id: 'obs-1', resource: { id: 'obs-1', resourceType: 'Observation' } }];
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation',
                host: 'localhost:3000',
                protocol: 'http',
                last_id: null,
                entries,
                total_count: 10,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: [],
                lastResourceLastUpdated: '2024-01-15T10:00:00.000Z'
            });

            expect(result.link.length).toBe(2);
            expect(result.link[1].url).toContain('_lastUpdated=lt2024-01-15T10%3A00%3A00.000Z');
        });

        it('omits link for $everything operations', () => {
            const entries = [{ id: 'obs-1', resource: { id: 'obs-1', resourceType: 'Observation' } }];
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Patient/123/$everything',
                host: 'localhost:3000',
                protocol: 'http',
                last_id: 'obs-1',
                entries,
                total_count: 10,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: []
            });

            // For $everything, link is null since the url condition excludes everything operations
            expect(result.link).toBeNull();
        });

        it('includes debug/explain tags when _explain is true', () => {
            const entries = [];
            const originalQuery = new QueryItem({ query: { a: 1 }, resourceType: 'Observation', collectionName: 'Observation_4_0_0' });
            const parsedArgs = { _explain: true, _debug: false };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Observation',
                host: 'localhost:3000',
                protocol: 'http',
                entries,
                total_count: 0,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(['_uuid', 'meta.security']),
                stopTime: 1000,
                startTime: 0,
                user: null,
                explanations: []
            });

            expect(result.meta).toBeDefined();
            expect(result.meta.tag).toBeDefined();
            const queryTag = result.meta.tag.find(t => t.system === 'https://www.icanbwell.com/query');
            expect(queryTag).toBeDefined();
        });

        describe('additionalRewriteQueries (queries a query rewriter ran on its own)', () => {
            const mainQuery = { $and: [{ 'member.entity._uuid': 'x' }] };
            const memberQuery = { 'member.entity._uuid': 'x' };

            function createBundleWith (additionalRewriteQueries) {
                const parsedArgs = { _debug: true };
                return bundleManager.createRawBundleFromEntries({
                    requestId: 'req-1',
                    type: 'searchset',
                    originalUrl: '/4_0_0/Group',
                    host: 'localhost:3000',
                    protocol: 'http',
                    entries: [],
                    total_count: 0,
                    parsedArgs,
                    additionalRewriteQueries,
                    originalQuery: new QueryItem({ query: mainQuery, resourceType: 'Group', collectionName: 'Group_4_0_0' }),
                    originalOptions: { limit: 100 },
                    databaseName: 'fhir',
                    columns: new Set(['_uuid']),
                    allCollectionsToSearch: ['Group_4_0_0'],
                    stopTime: 1000,
                    startTime: 0,
                    user: null,
                    explanations: [{ queryPlanner: { namespace: 'fhir.Group_4_0_0' } }]
                });
            }

            const tagOf = (bundle, name) => bundle.meta.tag.find(t => t.system === `https://www.icanbwell.com/${name}`);

            it('pipe-joins the recorded query into the query, collection, options, fields and explain tags', () => {
                const result = createBundleWith([{
                    queryItem: new QueryItem({ query: memberQuery, resourceType: 'GroupMember', collectionName: 'GroupMember_4_0_0' }),
                    options: { projection: { groupUuid: 1, _id: 0 } },
                    explanations: [{ queryPlanner: { namespace: 'fhir.GroupMember_4_0_0' } }],
                    columns: new Set(['member.entity._uuid'])
                }]);

                expect(tagOf(result, 'query').display).toContain('db.Group_4_0_0.find(');
                expect(tagOf(result, 'query').display).toContain(' | db.GroupMember_4_0_0.find(');
                expect(tagOf(result, 'queryCollection').code).toBe('Group_4_0_0|GroupMember_4_0_0');
                expect(JSON.parse(tagOf(result, 'queryOptions').display.replace(/'/g, '"'))).toHaveLength(2);
                expect(tagOf(result, 'queryFields').display).toContain('member.entity._uuid');
                expect(tagOf(result, 'queryFields').display).toContain('_uuid');
                expect(JSON.parse(tagOf(result, 'queryExplain').display)).toHaveLength(2);
                expect(JSON.parse(tagOf(result, 'queryExplainSimple').display)).toHaveLength(2);
                expect(tagOf(result, 'queryDatabase').code).toBe('fhir');
            });

            it('leaves every tag as before when there are no additional queries', () => {
                const result = createBundleWith([]);

                expect(tagOf(result, 'queryCollection').code).toBe('Group_4_0_0');
                expect(tagOf(result, 'query').display).not.toContain('GroupMember');
                expect(JSON.parse(tagOf(result, 'queryExplain').display)).toHaveLength(1);
            });
        });

        it('appends parsedArgs.chainDebugDisplay onto the existing query tag rather than adding a new tag', () => {
            const entries = [];
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Patient', collectionName: 'Patient_4_0_0' });
            const parsedArgs = {
                _explain: false,
                _debug: true,
                chainDebugDisplay: 'patient.identifier -> Patient?identifier=X: db.Patient_4_0_0.find(...)'
            };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Patient/123/$everything',
                host: 'localhost:3000',
                protocol: 'http',
                entries,
                total_count: 0,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: []
            });

            // no new tag system introduced -- same single 'query' tag, extended
            const queryTags = result.meta.tag.filter(t => t.system === 'https://www.icanbwell.com/query');
            expect(queryTags).toHaveLength(1);
            expect(queryTags[0].display.endsWith(
                ' | patient.identifier -> Patient?identifier=X: db.Patient_4_0_0.find(...)'
            )).toBe(true);
            expect(result.meta.tag.some(t => t.system === 'https://www.icanbwell.com/chainedQuery')).toBe(false);
        });

        it('does not add meta.tag at all when neither debug info nor chainDebugDisplay apply', () => {
            const entries = [];
            const originalQuery = new QueryItem({ query: {}, resourceType: 'Patient', collectionName: 'Patient_4_0_0' });
            const parsedArgs = { _explain: false, _debug: false };

            const result = bundleManager.createRawBundleFromEntries({
                requestId: 'req-1',
                type: 'searchset',
                originalUrl: '/4_0_0/Patient/123/$everything',
                host: 'localhost:3000',
                protocol: 'http',
                entries,
                total_count: 0,
                parsedArgs,
                originalQuery,
                originalOptions: {},
                columns: new Set(),
                stopTime: 100,
                startTime: 0,
                user: null,
                explanations: []
            });

            expect(result.meta).toBeUndefined();
        });
    });

    describe('removeDuplicateEntries', () => {
        it('returns empty array for empty input', () => {
            const result = bundleManager.removeDuplicateEntries({ entries: [] });
            expect(result).toEqual([]);
        });

        it('removes duplicates based on resourceType and _uuid', () => {
            const entries = [
                { id: 'e1', resource: { resourceType: 'Observation', _uuid: 'uuid-1' } },
                { id: 'e2', resource: { resourceType: 'Observation', _uuid: 'uuid-1' } },
                { id: 'e3', resource: { resourceType: 'Observation', _uuid: 'uuid-2' } }
            ];

            const result = bundleManager.removeDuplicateEntries({ entries });
            expect(result.length).toBe(2);
        });

        it('keeps entries with different resourceTypes even if same uuid', () => {
            const entries = [
                { id: 'e1', resource: { resourceType: 'Observation', _uuid: 'uuid-1' } },
                { id: 'e2', resource: { resourceType: 'Condition', _uuid: 'uuid-1' } }
            ];

            const result = bundleManager.removeDuplicateEntries({ entries });
            expect(result.length).toBe(2);
        });

        it('handles single entry', () => {
            const entries = [{ id: 'e1', resource: { resourceType: 'Observation', _uuid: 'uuid-1' } }];
            const result = bundleManager.removeDuplicateEntries({ entries });
            expect(result.length).toBe(1);
        });
    });

    describe('addAdditionalRewriteQueries', () => {
        const main = {
            originalQuery: new QueryItem({ query: { a: 1 }, resourceType: 'Group', collectionName: 'Group_4_0_0' }),
            originalOptions: { limit: 100 },
            explanations: [{ queryPlanner: { namespace: 'fhir.Group_4_0_0' } }],
            columns: new Set(['_uuid']),
            allCollectionsToSearch: ['Group_4_0_0']
        };
        const additional = {
            queryItem: new QueryItem({ query: { b: 2 }, resourceType: 'GroupMember', collectionName: 'GroupMember_4_0_0' }),
            options: { projection: { groupUuid: 1, _id: 0 } },
            explanations: [{ queryPlanner: { namespace: 'fhir.GroupMember_4_0_0' } }],
            columns: new Set(['member.entity._uuid'])
        };

        it.each([[undefined], [[]]])('returns the inputs unchanged when there are no additional rewrite queries (%p)', (additionalRewriteQueries) => {
            expect(bundleManager.addAdditionalRewriteQueries({ ...main, additionalRewriteQueries })).toEqual({ ...main });
        });

        it('lists the additional queries after the main one, index-aligned across query, options and explanations', () => {
            const result = bundleManager.addAdditionalRewriteQueries({ ...main, additionalRewriteQueries: [additional] });

            expect(result.originalQuery).toEqual([main.originalQuery, additional.queryItem]);
            expect(result.originalOptions).toEqual([main.originalOptions, additional.options]);
            expect(result.explanations).toEqual([...main.explanations, ...additional.explanations]);
        });

        it('keeps a main query that is already a list, and several additional queries in order', () => {
            const second = { ...additional, queryItem: new QueryItem({ query: { c: 3 }, collectionName: 'GroupMember_4_0_0' }) };

            const result = bundleManager.addAdditionalRewriteQueries({
                ...main,
                originalQuery: [main.originalQuery],
                originalOptions: [main.originalOptions],
                additionalRewriteQueries: [additional, second]
            });

            expect(result.originalQuery).toEqual([main.originalQuery, additional.queryItem, second.queryItem]);
            expect(result.originalOptions).toHaveLength(3);
        });

        it('drops allCollectionsToSearch so each query reports its own collection', () => {
            expect(bundleManager.addAdditionalRewriteQueries({ ...main, additionalRewriteQueries: [additional] }).allCollectionsToSearch)
                .toBeUndefined();
        });

        it('unions the columns without changing the input set', () => {
            const result = bundleManager.addAdditionalRewriteQueries({ ...main, additionalRewriteQueries: [additional] });

            expect(result.columns).toEqual(new Set(['_uuid', 'member.entity._uuid']));
            expect(main.columns).toEqual(new Set(['_uuid']));
        });

        it('works when the main query has no explanations or columns', () => {
            const result = bundleManager.addAdditionalRewriteQueries({
                originalQuery: main.originalQuery,
                originalOptions: undefined,
                additionalRewriteQueries: [additional]
            });

            expect(result.explanations).toEqual(additional.explanations);
            expect(result.columns).toEqual(additional.columns);
            expect(result.originalOptions).toEqual([{}, additional.options]);
        });
    });

    describe('getQueryCollection', () => {
        it('returns joined collection names when allCollectionsToSearch is provided', () => {
            const result = bundleManager.getQueryCollection(['Observation_4_0_0', 'Condition_4_0_0'], 'default');
            expect(result).toBe('Observation_4_0_0,Condition_4_0_0');
        });

        it('returns collectionName when allCollectionsToSearch is undefined', () => {
            const result = bundleManager.getQueryCollection(undefined, 'Observation_4_0_0');
            expect(result).toBe('Observation_4_0_0');
        });
    });

    describe('getQueryOptions', () => {
        it('returns stringified options', () => {
            const result = bundleManager.getQueryOptions({ limit: 10, skip: 0 });
            expect(result).toContain('limit');
        });

        it('returns null for null input', () => {
            const result = bundleManager.getQueryOptions(null);
            expect(result).toBeNull();
        });
    });

    describe('getQueryFields', () => {
        it('returns stringified columns set', () => {
            const result = bundleManager.getQueryFields(new Set(['_uuid', 'meta.security']));
            expect(result).toContain('_uuid');
        });

        it('returns null for undefined columns', () => {
            const result = bundleManager.getQueryFields(undefined);
            expect(result).toBeNull();
        });
    });
});
