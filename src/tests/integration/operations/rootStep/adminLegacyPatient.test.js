const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeadersWithScopeAndGroups
} = require('../../common');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { tag, codesOf, collectionOfAsync, insertStoredAsync, sendAndWaitAsync } = require('./rootStepTestHelpers');

const TENANT = 'client';
const PATIENT_ID = 'synthetic-patient-1';
const PATIENT_UUID = generateUUIDv5(`${PATIENT_ID}|${TENANT}`);
const MISSING_PERSON_UUID = '00000000-0000-4000-8000-000000000005';
const ADMIN_SCOPE = 'user/*.* access/*.* admin/*.*';

/**
 * Builds a stored Patient that has only an access tag and no `_sourceAssigningAuthority`.
 * @returns {Object}
 */
const buildStoredPatient = () => ({
    resourceType: 'Patient',
    id: PATIENT_ID,
    meta: {
        versionId: '1',
        lastUpdated: new Date('2020-01-01T00:00:00.000Z'),
        source: 'http://example.com/source',
        security: [tag('access', TENANT)]
    },
    _uuid: PATIENT_UUID,
    _sourceId: PATIENT_ID,
    _access: { [TENANT]: 1 }
});

describe('Creating a Person linked to a Patient stored under older rules', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('a Patient with only an access tag gives the Person the owner and authority of that tag', async () => {
        const request = await createTestRequest();
        await insertStoredAsync(buildStoredPatient());

        const response = await sendAndWaitAsync(
            request
                .post('/admin/createPersonToPatientLink')
                .send({ externalPersonId: MISSING_PERSON_UUID, patientId: PATIENT_UUID })
                .set(getHeadersWithScopeAndGroups({ scope: ADMIN_SCOPE }))
        );

        expect(response.status).toBe(200);
        const persons = await (await collectionOfAsync('Person')).find({}).toArray();
        expect(persons).toHaveLength(1);
        const [person] = persons;
        expect(codesOf(person, 'access')).toEqual([TENANT]);
        expect(codesOf(person, 'owner')).toEqual([TENANT]);
        expect(codesOf(person, 'sourceAssigningAuthority')).toEqual([TENANT]);
        expect(person._access).toEqual({ [TENANT]: 1 });
        expect(person._sourceAssigningAuthority).toBe(TENANT);
        expect(person.link[0].target._uuid).toBe(`Patient/${PATIENT_UUID}`);
        const patient = await (await collectionOfAsync('Patient')).findOne({ _uuid: PATIENT_UUID });
        expect(codesOf(patient, 'owner')).toEqual([]);
        expect(patient.meta.versionId).toBe('1');
    });
});
