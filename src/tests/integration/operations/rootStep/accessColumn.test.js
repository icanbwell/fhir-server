const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const { Collection } = require('mongodb');
const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const {
    tag,
    codesOf,
    collectionOfAsync,
    readStoredAsync,
    putAsync,
    mergeAsync,
    patchAsync
} = require('./rootStepTestHelpers');

const RESOURCE_TYPE = 'Observation';
const TENANT = 'client';
const TENANT_B = 'clientb';
const TENANT_C = 'clientc';
const SOURCE_ID = 'synthetic-observation-2';
const UUID = generateUUIDv5(`${SOURCE_ID}|${TENANT}`);

/**
 * Builds an Observation owned by `client` with the access tags.
 * @param {string[]} accessCodes
 * @param {string} [text]
 * @param {string} [id]
 * @returns {Object}
 */
const buildObservation = (accessCodes, text = 'synthetic code', id = UUID) => ({
    resourceType: RESOURCE_TYPE,
    id,
    meta: {
        source: 'http://example.com/source',
        security: [tag('owner', TENANT), ...accessCodes.map((code) => tag('access', code))]
    },
    status: 'final',
    code: { text }
});

/**
 * Two `$merge` entries that name one Observation, by its source id and by its uuid, so they are
 * not combined before the write and the second is merged into the queued write of the first.
 */
const TWO_ENTRIES = [
    buildObservation([TENANT, TENANT_B], 'first entry', SOURCE_ID),
    buildObservation([TENANT, TENANT_C], 'second entry', UUID)
];

/**
 * Sends the `$merge` while another write changes the stored version just before the bulk write
 * reaches MongoDB, so the write is replayed on the latest stored document.
 * @param {import('supertest').SuperTest} request
 * @param {Object} body
 * @returns {Promise<import('supertest').Response>}
 */
const mergeAfterConflictAsync = async (request, body) => {
    const collection = await collectionOfAsync(RESOURCE_TYPE);
    const realBulkWrite = Collection.prototype.bulkWrite;
    let conflicted = false;
    jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (operations, options) {
        if (
            !conflicted &&
            this.collectionName === collection.collectionName &&
            operations.some((operation) => operation.replaceOne)
        ) {
            conflicted = true;
            await collection.updateOne(
                { _uuid: UUID },
                {
                    $set: { 'meta.versionId': '2', [`_access.${TENANT_C}`]: 1 },
                    $push: { 'meta.security': tag('access', TENANT_C) }
                }
            );
        }
        return realBulkWrite.call(this, operations, options);
    });
    const response = await mergeAsync(request, body);
    expect(conflicted).toBe(true);
    return response;
};

describe('The stored _access column after a write that changes the access tags', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await commonAfterEach();
    });

    test.each([
        {
            name: 'PUT',
            sendAsync: (request) => putAsync(request, buildObservation([TENANT_B])),
            expected: [TENANT_B]
        },
        {
            name: '$merge',
            sendAsync: (request) => mergeAsync(request, buildObservation([TENANT_B])),
            expected: [TENANT, TENANT_B]
        },
        {
            name: 'PATCH',
            sendAsync: (request) =>
                patchAsync(request, { resourceType: RESOURCE_TYPE, id: UUID }, [
                    {
                        op: 'replace',
                        path: '/meta/security',
                        value: buildObservation([TENANT_B]).meta.security
                    }
                ]),
            expected: [TENANT_B]
        },
        {
            name: 'two $merge entries that update one resource in one request',
            sendAsync: (request) => mergeAsync(request, TWO_ENTRIES),
            expected: [TENANT, TENANT_B, TENANT_C]
        },
        {
            name: 'a $merge replayed after a version conflict',
            sendAsync: (request) =>
                mergeAfterConflictAsync(request, buildObservation([TENANT, TENANT_B], 'changed')),
            expected: [TENANT, TENANT_B, TENANT_C]
        }
    ])('$name: has exactly the codes of the stored access tags', async ({ sendAsync, expected }) => {
        const request = await createTestRequest();
        const createResponse = await mergeAsync(request, buildObservation([TENANT]));
        expect(createResponse.body.created).toBe(true);

        const response = await sendAsync(request);

        expect(response.status).toBe(200);
        const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
        expect(codesOf(stored, 'access').toSorted()).toEqual(expected);
        expect(Object.keys(stored._access).toSorted()).toEqual(expected);
    });

    test('two $merge entries that create one resource in one request: has exactly the codes of the stored access tags', async () => {
        const request = await createTestRequest();

        const response = await mergeAsync(request, TWO_ENTRIES);

        expect(response.status).toBe(200);
        const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
        const expected = [TENANT, TENANT_B, TENANT_C];
        expect(codesOf(stored, 'access').toSorted()).toEqual(expected);
        expect(Object.keys(stored._access).toSorted()).toEqual(expected);
    });
});
