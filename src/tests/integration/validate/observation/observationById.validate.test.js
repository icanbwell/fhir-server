const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    createTestRequest
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');

const OWNER = 'client';

/**
 * Returns a synthetic Observation with instant fields, which are stored as Dates.
 * @returns {Object}
 */
const buildObservation = () => ({
    resourceType: 'Observation',
    id: 'validate-by-id-1',
    meta: {
        source: 'http://example.com/source',
        security: [
            { system: 'https://www.icanbwell.com/access', code: OWNER },
            { system: 'https://www.icanbwell.com/owner', code: OWNER }
        ]
    },
    status: 'final',
    code: { text: 'synthetic code' },
    issued: '2020-01-01T05:30:00+05:30',
    effectiveInstant: '2020-02-02T00:00:00Z'
});

describe('Observation $validate by id', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('a stored Observation whose instants are stored as Dates validates', async () => {
        const request = await createTestRequest();
        const created = await request
            .post('/4_0_0/Observation/')
            .send(buildObservation())
            .set(getHeaders())
            .expect(201);

        const resp = await request
            .get(`/4_0_0/Observation/${created.body.id}/$validate`)
            .set(getHeaders())
            .expect(200);

        expect(resp.body.resourceType).toBe('OperationOutcome');
        expect(resp.body.issue).toEqual([
            expect.objectContaining({
                severity: 'information',
                code: 'informational',
                details: { text: 'OK' }
            })
        ]);
    });
});
