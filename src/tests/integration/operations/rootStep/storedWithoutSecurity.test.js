const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { tag, insertStoredAsync, readStoredAsync, mergeAsync } = require('./rootStepTestHelpers');

const RESOURCE_TYPE = 'Observation';
const TENANT = 'client';
const SOURCE_ID = 'synthetic-observation-4';
const UUID = generateUUIDv5(`${SOURCE_ID}|${TENANT}`);

describe('$merge onto a document stored without meta.security', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test.each([
        ['a source id', SOURCE_ID, 500, 'Internal Server Error'],
        ['a uuid id', UUID, 200, `sourceAssigningAuthority is null for ${RESOURCE_TYPE}/${UUID}`]
    ])('with %s: is refused and changes nothing', async (_name, id, status, message) => {
        const request = await createTestRequest();
        await insertStoredAsync({
            resourceType: RESOURCE_TYPE,
            id,
            meta: { versionId: '1', lastUpdated: new Date('2020-01-01T00:00:00.000Z') },
            status: 'final',
            code: { text: 'synthetic code' },
            _uuid: UUID,
            _sourceId: id
        });
        const before = await readStoredAsync(RESOURCE_TYPE, UUID);

        const response = await mergeAsync(request, {
            resourceType: RESOURCE_TYPE,
            id,
            meta: {
                source: 'http://example.com/source',
                security: [tag('owner', TENANT), tag('access', TENANT)]
            },
            status: 'amended',
            code: { text: 'synthetic code' }
        });

        expect(response.status).toBe(status);
        expect(JSON.stringify(response.body)).toContain(message);
        expect(await readStoredAsync(RESOURCE_TYPE, UUID)).toEqual(before);
    });
});
