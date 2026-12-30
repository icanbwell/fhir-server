const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { commonBeforeEach, commonAfterEach, createTestRequest, getHeaders } = require('../../common');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { tag, insertStoredAsync, readStoredAsync, sendAndWaitAsync } = require('./rootStepTestHelpers');

const RESOURCE_TYPE = 'Observation';
const TENANT = 'client';
const FORMER_OWNER = 'formerowner';
const SOURCE_ID = 'synthetic-observation-1';
const REQUESTED_UUID = generateUUIDv5(`${SOURCE_ID}|${FORMER_OWNER}`);
const OTHER_UUID = generateUUIDv5(`${SOURCE_ID}|${TENANT}`);

/**
 * Builds a stored Observation with the shared source id.
 * @param {string} uuid
 * @param {Object[]} security
 * @param {string} authority
 * @returns {Object}
 */
const buildStored = (uuid, security, authority) => ({
    resourceType: RESOURCE_TYPE,
    id: SOURCE_ID,
    meta: {
        versionId: '1',
        lastUpdated: new Date('2020-01-01T00:00:00.000Z'),
        source: 'http://example.com/source',
        security
    },
    status: 'final',
    code: { text: 'synthetic code' },
    _uuid: uuid,
    _sourceId: SOURCE_ID,
    _access: { [TENANT]: 1 },
    ...(authority && { _sourceAssigningAuthority: authority })
});

describe('DELETE of a document whose tags no longer give its _uuid', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('removes the requested document and leaves the one its tags would name', async () => {
        const request = await createTestRequest();
        await insertStoredAsync(buildStored(REQUESTED_UUID, [tag('access', TENANT)]));
        await insertStoredAsync(
            buildStored(OTHER_UUID, [tag('access', TENANT), tag('owner', TENANT)], TENANT)
        );

        const response = await sendAndWaitAsync(
            request.delete(`/4_0_0/${RESOURCE_TYPE}/${REQUESTED_UUID}`).set(getHeaders())
        );

        expect(response.status).toBe(204);
        expect(await readStoredAsync(RESOURCE_TYPE, REQUESTED_UUID)).toBeNull();
        expect(await readStoredAsync(RESOURCE_TYPE, OTHER_UUID)).not.toBeNull();
    });
});
