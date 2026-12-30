const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const { Collection } = require('mongodb');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeaders,
    getTestContainer
} = require('../../common');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const {
    tag,
    collectionOfAsync,
    insertStoredAsync,
    readStoredAsync,
    sendAndWaitAsync,
    putAsync,
    mergeAsync,
    patchAsync
} = require('./rootStepTestHelpers');

const RESOURCE_TYPE = 'Observation';
const TENANT = 'client';
const SOURCE_ID = 'synthetic-observation-history';
const UUID = generateUUIDv5(`${SOURCE_ID}|${TENANT}`);
const MAX_POLLS = 100;
const POLL_MILLISECONDS = 50;

/**
 * Builds the Observation the requests send.
 * @param {Object} [changes]
 * @returns {Object}
 */
const buildObservation = (changes = {}) => ({
    resourceType: RESOURCE_TYPE,
    id: SOURCE_ID,
    meta: {
        source: 'http://example.com/source',
        security: [tag('owner', TENANT), tag('access', TENANT)]
    },
    status: 'final',
    code: { coding: [{ system: 'http://loinc.org', code: 'synthetic' }] },
    subject: { reference: 'Patient/synthetic-patient' },
    issued: '2021-01-01T00:00:00.000Z',
    ...changes
});

/**
 * Returns the history entries of the Observation in the order they were recorded, once there are
 * as many as expected or the wait is over.
 * @param {number} expectedCount
 * @returns {Promise<Object[]>}
 */
const historyEntriesAsync = async (expectedCount) => {
    const db = await getTestContainer().mongoDatabaseManager.getResourceHistoryDbAsync();
    const collection = db.collection(`${RESOURCE_TYPE}_4_0_0_History`);
    let entries = [];
    for (let poll = 0; poll < MAX_POLLS && entries.length < expectedCount; poll++) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MILLISECONDS));
        entries = await collection.find({ id: UUID }).sort({ _recorded: 1, _id: 1 }).toArray();
    }
    return entries;
};

/**
 * Reads the stored Observation without its `_id`.
 * @returns {Promise<Object>}
 */
const readStoredWithoutIdAsync = async () => {
    const { _id, ...stored } = await readStoredAsync(RESOURCE_TYPE, UUID);
    expect(_id).toBeDefined();
    return stored;
};

describe('history entry of a write', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await commonAfterEach();
    });

    test('a create saves the stored document without its _id', async () => {
        const request = await createTestRequest();

        await mergeAsync(request, buildObservation());

        const [entry, ...others] = await historyEntriesAsync(1);
        expect(others).toEqual([]);
        expect(entry.resource).toStrictEqual(await readStoredWithoutIdAsync());
        expect(entry.request).toMatchObject({ method: 'POST', url: `/4_0_0/${RESOURCE_TYPE}/${SOURCE_ID}` });
        expect(Object.keys(entry)).toEqual(['_id', 'id', 'resource', 'request', '_recorded']);
    });

    test.each([
        ['$merge', (request) => mergeAsync(request, buildObservation({ status: 'amended' }))],
        ['PUT', (request) => putAsync(request, buildObservation({ id: UUID, status: 'amended' }))],
        [
            'PATCH',
            (request) => patchAsync(
                request,
                { resourceType: RESOURCE_TYPE, id: UUID },
                [{ op: 'replace', path: '/status', value: 'amended' }]
            )
        ]
    ])('an update with %s saves the stored document without its _id', async (_name, updateAsync) => {
        const request = await createTestRequest();
        await mergeAsync(request, buildObservation());

        await updateAsync(request);

        const entries = await historyEntriesAsync(2);
        expect(entries.map(({ resource }) => resource.meta.versionId)).toEqual(['1', '2']);
        expect(entries[1].resource.status).toBe('amended');
        expect(entries[1].resource).toStrictEqual(await readStoredWithoutIdAsync());
    });

    test('a write that is retried after a version conflict saves the document as stored', async () => {
        const request = await createTestRequest();
        await mergeAsync(request, buildObservation());
        const collection = await collectionOfAsync(RESOURCE_TYPE);
        const realBulkWrite = Collection.prototype.bulkWrite;
        let conflicted = false;
        jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (operations, options) {
            if (!conflicted && this.collectionName === collection.collectionName) {
                conflicted = true;
                await collection.updateOne(
                    { _uuid: UUID },
                    {
                        $set: {
                            'meta.versionId': '2',
                            category: [{ coding: [{ system: 'http://example.com/category', code: 'other-writer' }] }]
                        }
                    }
                );
            }
            return realBulkWrite.call(this, operations, options);
        });

        await mergeAsync(request, buildObservation({ status: 'amended' }));

        expect(conflicted).toBe(true);
        const entries = await historyEntriesAsync(2);
        const stored = await readStoredWithoutIdAsync();
        expect(stored).toMatchObject({ status: 'amended', meta: { versionId: '3' } });
        expect(stored.category[0].coding[0]).toMatchObject({ code: 'other-writer', id: expect.any(String) });
        expect(entries).toHaveLength(2);
        expect(entries[1].resource).toStrictEqual(stored);
    });

    test('a DELETE saves the stored document serialized, without its _id', async () => {
        const request = await createTestRequest();
        const stored = {
            ...buildObservation({ issued: new Date('2021-01-01T00:00:00.000Z') }),
            _uuid: UUID,
            _sourceId: SOURCE_ID,
            _access: { [TENANT]: 1 },
            _sourceAssigningAuthority: TENANT
        };
        stored.meta = { ...stored.meta, versionId: '1', lastUpdated: new Date('2020-01-01T00:00:00.000Z') };
        await insertStoredAsync({ ...stored, notAFhirField: 'x', extension: [], text: {} });

        const response = await sendAndWaitAsync(
            request.delete(`/4_0_0/${RESOURCE_TYPE}/${UUID}`).set(getHeaders())
        );

        expect(response.status).toBe(204);
        const [entry, ...others] = await historyEntriesAsync(1);
        expect(others).toEqual([]);
        expect(entry.request.method).toBe('DELETE');
        expect(entry.resource).toStrictEqual({
            ...stored,
            meta: {
                ...stored.meta,
                lastUpdated: expect.any(Date),
                security: stored.meta.security.map((entry) => ({ ...entry, id: expect.any(String) }))
            },
            code: { coding: [{ ...stored.code.coding[0], id: expect.any(String) }] }
        });
    });
});
