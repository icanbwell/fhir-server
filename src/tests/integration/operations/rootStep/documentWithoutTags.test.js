const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeadersWithCustomPayload
} = require('../../common');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { tag, insertStoredAsync, readStoredAsync, sendAndWaitAsync } = require('./rootStepTestHelpers');

const TENANT = 'client';
const PATIENT_ID = 'synthetic-patient-1';
const PATIENT_UUID = generateUUIDv5(`${PATIENT_ID}|${TENANT}`);
const PERSON_ID = 'synthetic-person-1';
const PERSON_UUID = generateUUIDv5(`${PERSON_ID}|${TENANT}`);
const SOURCE_ID = 'synthetic-observation-5';
const UUID = generateUUIDv5(`${SOURCE_ID}|${TENANT}`);
const PATIENT_REFERENCE = {
    reference: `Patient/${PATIENT_ID}`,
    _uuid: `Patient/${PATIENT_UUID}`,
    _sourceId: `Patient/${PATIENT_ID}`,
    _sourceAssigningAuthority: TENANT
};

/**
 * Builds a stored document with the tags.
 * @param {Object} fields
 * @param {Object[]} security
 * @returns {Object}
 */
const buildStored = (fields, security) => ({
    meta: {
        versionId: '1',
        lastUpdated: new Date('2020-01-01T00:00:00.000Z'),
        source: 'http://example.com/source',
        security
    },
    _sourceId: fields.id,
    ...fields
});

/**
 * Stores the caller's Patient and Person, and an Observation of that Patient without any tag.
 * @param {string} id the `id` of the Observation
 * @returns {Promise<void>}
 */
const storeAsync = async (id) => {
    const tags = [tag('access', TENANT), tag('owner', TENANT), tag('sourceAssigningAuthority', TENANT)];
    const columns = { _access: { [TENANT]: 1 }, _sourceAssigningAuthority: TENANT };
    await insertStoredAsync(
        buildStored({ resourceType: 'Patient', id: PATIENT_ID, _uuid: PATIENT_UUID, ...columns }, tags)
    );
    await insertStoredAsync(
        buildStored(
            {
                resourceType: 'Person',
                id: PERSON_ID,
                _uuid: PERSON_UUID,
                link: [{ target: PATIENT_REFERENCE }],
                ...columns
            },
            tags
        )
    );
    await insertStoredAsync(
        buildStored(
            {
                resourceType: 'Observation',
                id,
                _uuid: UUID,
                status: 'final',
                code: { text: 'synthetic code' },
                subject: PATIENT_REFERENCE
            },
            []
        )
    );
};

/**
 * Returns the headers of the patient caller.
 * @param {string} contentType
 * @returns {Object}
 */
const patientHeaders = (contentType) => ({
    ...getHeadersWithCustomPayload({
        scope: 'patient/*.* user/*.* access/*.*',
        username: 'synthetic-user',
        clientFhirPersonId: PERSON_UUID,
        clientFhirPatientId: PATIENT_ID,
        bwellFhirPersonId: PERSON_UUID,
        bwellFhirPatientId: PATIENT_ID,
        token_use: 'access'
    }),
    'Content-Type': contentType
});

describe("A patient caller's own document stored without tags", () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('DELETE leaves it when its id is a source id', async () => {
        const request = await createTestRequest();
        await storeAsync(SOURCE_ID);

        await sendAndWaitAsync(
            request.delete(`/4_0_0/Observation/${UUID}`).set(patientHeaders('application/fhir+json'))
        );

        expect(await readStoredAsync('Observation', UUID)).not.toBeNull();
    });

    test('DELETE removes it when its id is a uuid', async () => {
        const request = await createTestRequest();
        await storeAsync(UUID);

        await sendAndWaitAsync(
            request.delete(`/4_0_0/Observation/${UUID}`).set(patientHeaders('application/fhir+json'))
        );

        expect(await readStoredAsync('Observation', UUID)).toBeNull();
    });

    test('PATCH is refused and changes nothing when its id is a source id', async () => {
        const request = await createTestRequest();
        await storeAsync(SOURCE_ID);

        const response = await sendAndWaitAsync(
            request
                .patch(`/4_0_0/Observation/${UUID}`)
                .send([{ op: 'replace', path: '/status', value: 'amended' }])
                .set(patientHeaders('application/json-patch+json'))
        );

        expect(response.status).toBe(500);
        const stored = await readStoredAsync('Observation', UUID);
        expect(stored.status).toBe('final');
        expect(stored.meta.versionId).toBe('1');
    });
});
