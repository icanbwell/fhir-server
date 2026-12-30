const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { commonBeforeEach, commonAfterEach, createTestRequest } = require('../../common');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { tag, readStoredAsync, mergeAsync } = require('./rootStepTestHelpers');

const RESOURCE_TYPE = 'Observation';
const TENANT = 'client';
const SOURCE_ID = 'synthetic-observation-3';
const UUID = generateUUIDv5(`${SOURCE_ID}|${TENANT}`);

/**
 * Builds an Observation of the Patient.
 * @param {string} id
 * @param {string} patientId
 * @param {Object} [fields]
 * @returns {Object}
 */
const buildObservation = (id, patientId, fields = {}) => ({
    resourceType: RESOURCE_TYPE,
    id,
    meta: {
        source: 'http://example.com/source',
        security: [tag('owner', TENANT), tag('access', TENANT)]
    },
    status: 'final',
    code: { text: 'synthetic code' },
    subject: { reference: `Patient/${patientId}` },
    ...fields
});

/**
 * Returns the internal fields a stored reference to the resource must have.
 * @param {string} resourceType
 * @param {string} id
 * @returns {Object}
 */
const enrichedReference = (resourceType, id) => ({
    reference: `${resourceType}/${id}`,
    _uuid: `${resourceType}/${generateUUIDv5(`${id}|${TENANT}`)}`,
    _sourceId: `${resourceType}/${id}`,
    _sourceAssigningAuthority: TENANT
});

describe('References of a resource created by two $merge entries in one request', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('the internal fields of a changed and an added reference name the stored reference', async () => {
        const request = await createTestRequest();

        const response = await mergeAsync(request, [
            buildObservation(SOURCE_ID, 'synthetic-patient-1'),
            buildObservation(UUID, 'synthetic-patient-2', {
                performer: [{ reference: 'Practitioner/synthetic-practitioner-1' }]
            })
        ]);

        expect(response.status).toBe(200);
        const stored = await readStoredAsync(RESOURCE_TYPE, UUID);
        expect(stored.subject).toMatchObject(enrichedReference('Patient', 'synthetic-patient-2'));
        expect(stored.performer).toHaveLength(1);
        expect(stored.performer[0]).toMatchObject(
            enrichedReference('Practitioner', 'synthetic-practitioner-1')
        );
    });
});
