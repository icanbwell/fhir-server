'use strict';

const { describe, test, expect } = require('@jest/globals');
const { ObjectId } = require('mongodb');
const {
    parseArgs,
    parseResourceTypes,
    toBoundSummary,
    findBoundAsync,
    findHistoryBoundsAsync,
    reportHistoryBoundsAsync
} = require('../../../../admin/scripts/showHistoryBounds');

/** Synthetic history document; identifiers and timestamps only. */
const historyDoc = (mongoId, uuid, lastUpdated) => ({
    _id: mongoId,
    resource: { _uuid: uuid, meta: { lastUpdated: lastUpdated === null ? null : new Date(lastUpdated) } }
});

/**
 * Fake MongoDB collection that honours the sort direction on resource.meta.lastUpdated and records the query.
 * @param {Object[]} docs
 */
const fakeCollection = (docs) => {
    const calls = [];
    return {
        calls,
        estimatedDocumentCount: async () => docs.length,
        find(filter, options) {
            const call = { filter, options };
            calls.push(call);
            const chain = {
                sort(sort) {
                    call.sort = sort;
                    return chain;
                },
                hint(name) {
                    call.hint = name;
                    return chain;
                },
                maxTimeMS(ms) {
                    call.maxTimeMS = ms;
                    return chain;
                },
                limit(n) {
                    call.limit = n;
                    return chain;
                },
                async toArray() {
                    const direction = call.sort['resource.meta.lastUpdated'];
                    const matching = docs.filter(
                        (doc) => doc.resource?.meta?.lastUpdated instanceof Date
                    );
                    const ordered = matching.sort(
                        (a, b) =>
                            direction * (a.resource.meta.lastUpdated - b.resource.meta.lastUpdated)
                    );
                    return ordered.slice(0, call.limit);
                }
            };
            return chain;
        }
    };
};

describe('showHistoryBounds', () => {
    describe('parseArgs', () => {
        test.each([
            [['--resource-type', 'Encounter'], { help: false, resourceTypes: ['Encounter'] }],
            [
                ['--resource-type', 'Encounter,Coverage,Goal'],
                { help: false, resourceTypes: ['Encounter', 'Coverage', 'Goal'] }
            ],
            [
                ['--resource-type', ' Encounter , Coverage '],
                { help: false, resourceTypes: ['Encounter', 'Coverage'] }
            ],
            [['--resource-type', 'Goal,Goal'], { help: false, resourceTypes: ['Goal'] }],
            [['--help'], { help: true }],
            [['-h'], { help: true }]
        ])('parses %j', (argv, expected) => {
            expect(parseArgs(argv)).toEqual(expected);
        });

        test.each([
            [[], '--resource-type is required'],
            [['--resource-type'], '--resource-type requires a value'],
            [['--resource-type', '--help'], '--resource-type requires a value'],
            [['--resource-type', 'Encounter,'], '--resource-type has an empty entry'],
            [['--resource-type', ',Goal'], '--resource-type has an empty entry'],
            [['--resource-type', 'Encounter,,Goal'], '--resource-type has an empty entry'],
            [['--resource-type', 'encounter'], '--resource-type is not a resource type: encounter'],
            [
                ['--resource-type', 'Goal,Enc0unter'],
                '--resource-type is not a resource type: Enc0unter'
            ],
            [
                ['--resource-type', 'Goal', '--resource-type', 'Coverage'],
                '--resource-type may only be given once'
            ],
            [['--bogus'], 'Unknown argument: --bogus']
        ])('rejects %j', (argv, message) => {
            expect(() => parseArgs(argv)).toThrow(message);
        });
    });

    describe('parseResourceTypes', () => {
        test('keeps the order of first appearance', () => {
            expect(parseResourceTypes('Goal,Coverage,Goal,Encounter')).toEqual([
                'Goal',
                'Coverage',
                'Encounter'
            ]);
        });
    });

    describe('toBoundSummary', () => {
        test('returns null when there is no document', () => {
            expect(toBoundSummary(null)).toBeNull();
        });

        test('reports the MongoDB _id, _uuid and lastUpdated as ISO text', () => {
            const id = new ObjectId();
            const summary = toBoundSummary(historyDoc(id, 'uuid-1', '2025-03-01T10:00:00.000Z'));
            expect(summary).toEqual({
                mongoId: id.toString(),
                uuid: 'uuid-1',
                lastUpdated: '2025-03-01T10:00:00.000Z'
            });
        });

        test.each([
            ['a string', '2025-03-01T10:00:00.000Z', '2025-03-01T10:00:00.000Z'],
            ['null', null, null],
            ['missing', undefined, undefined]
        ])('passes through a non-Date lastUpdated (%s)', (_label, stored, expected) => {
            const id = new ObjectId();
            const summary = toBoundSummary({
                _id: id,
                resource: { _uuid: 'uuid-1', meta: { lastUpdated: stored } }
            });
            expect(summary.lastUpdated).toBe(expected);
        });

        test('tolerates a document with no resource', () => {
            const id = new ObjectId();
            expect(toBoundSummary({ _id: id })).toEqual({
                mongoId: id.toString(),
                uuid: undefined,
                lastUpdated: undefined
            });
        });
    });

    describe('findBoundAsync', () => {
        test('returns null for an empty collection', async () => {
            expect(await findBoundAsync(fakeCollection([]), 1)).toBeNull();
        });

        test('reads one record, projecting only the reported fields', async () => {
            const collection = fakeCollection([
                historyDoc(new ObjectId(), 'uuid-1', '2025-03-01T00:00:00.000Z')
            ]);
            await findBoundAsync(collection, 1);
            const [call] = collection.calls;
            expect(call.limit).toBe(1);
            expect(call.filter).toEqual({ 'resource.meta.lastUpdated': { $type: 'date' } });
            expect(call.sort).toEqual({ 'resource.meta.lastUpdated': 1 });
            expect(call.hint).toBe('history_resource_lastUpdated');
            expect(call.maxTimeMS).toBeGreaterThan(0);
            expect(call.options.projection).toEqual({
                _id: 1,
                'resource._uuid': 1,
                'resource.meta.lastUpdated': 1
            });
        });
    });

    describe('findHistoryBoundsAsync', () => {
        test('never reports a document without a date lastUpdated as a bound', async () => {
            const goodId = new ObjectId();
            const collection = fakeCollection([
                historyDoc(new ObjectId(), 'uuid-null', null),
                { _id: new ObjectId(), resource: { _uuid: 'uuid-no-meta' } },
                historyDoc(goodId, 'uuid-good', '2025-06-01T00:00:00.000Z')
            ]);
            const { oldest, newest } = await findHistoryBoundsAsync(collection);
            expect(oldest.mongoId).toBe(goodId.toString());
            expect(newest.mongoId).toBe(goodId.toString());
        });

        test('returns the oldest and the newest record by lastUpdated', async () => {
            const oldId = new ObjectId();
            const midId = new ObjectId();
            const newId = new ObjectId();
            const collection = fakeCollection([
                historyDoc(midId, 'uuid-mid', '2025-06-01T00:00:00.000Z'),
                historyDoc(newId, 'uuid-new', '2026-02-01T00:00:00.000Z'),
                historyDoc(oldId, 'uuid-old', '2024-11-04T00:00:00.000Z')
            ]);

            const { oldest, newest } = await findHistoryBoundsAsync(collection);

            expect(oldest).toEqual({
                mongoId: oldId.toString(),
                uuid: 'uuid-old',
                lastUpdated: '2024-11-04T00:00:00.000Z'
            });
            expect(newest).toEqual({
                mongoId: newId.toString(),
                uuid: 'uuid-new',
                lastUpdated: '2026-02-01T00:00:00.000Z'
            });
        });

        test('returns the same record for both when there is only one', async () => {
            const id = new ObjectId();
            const collection = fakeCollection([
                historyDoc(id, 'uuid-only', '2025-01-01T00:00:00.000Z')
            ]);
            const { oldest, newest } = await findHistoryBoundsAsync(collection);
            expect(oldest).toEqual(newest);
            expect(oldest.mongoId).toBe(id.toString());
        });

        test('returns null for both on an empty collection', async () => {
            expect(await findHistoryBoundsAsync(fakeCollection([]))).toEqual({
                oldest: null,
                newest: null
            });
        });
    });

    describe('reportHistoryBoundsAsync', () => {
        /** Fake Db: `collections` maps collection name to a fake collection, or to an Error to throw on read. */
        const fakeDb = (collections) => ({
            listCollections: ({ name }) => ({ hasNext: async () => name in collections }),
            collection(name) {
                const entry = collections[name];
                if (entry instanceof Error) {
                    return {
                        find: () => {
                            throw entry;
                        }
                    };
                }
                return entry;
            }
        });
        const seeded = () =>
            fakeCollection([historyDoc(new ObjectId(), 'uuid-1', '2025-01-01T00:00:00.000Z')]);

        test('returns 0 when every type is read', async () => {
            const db = fakeDb({ Goal_4_0_0_History: seeded(), Coverage_4_0_0_History: seeded() });
            expect(await reportHistoryBoundsAsync(db, ['Goal', 'Coverage'])).toBe(0);
        });

        test('returns 1 for a type with no collection and still reads the others', async () => {
            const goal = seeded();
            const db = fakeDb({ Goal_4_0_0_History: goal });
            expect(await reportHistoryBoundsAsync(db, ['Goall', 'Goal'])).toBe(1);
            expect(goal.calls).toHaveLength(2);
        });

        test('returns 1 when a read fails and still reads the others', async () => {
            const goal = seeded();
            const db = fakeDb({
                Coverage_4_0_0_History: new Error('boom'),
                Goal_4_0_0_History: goal
            });
            expect(await reportHistoryBoundsAsync(db, ['Coverage', 'Goal'])).toBe(1);
            expect(goal.calls).toHaveLength(2);
        });
    });
});
