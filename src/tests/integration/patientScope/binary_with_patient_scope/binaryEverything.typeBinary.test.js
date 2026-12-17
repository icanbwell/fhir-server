// Patient $everything returns a Binary through its securityContext, with no DocumentReference
// pointing at it, and never returns one owned by another patient.
const { everythingBinarySourceIdsAsync, seedAsync } = require('./binaryEverythingHelpers');

const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeaders
} = require('../../common');

describe('Binary patient $everything by securityContext', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test.each([
        ['Patient', 'Patient/patient1'],
        ['Person', 'Person/person1']
    ])('%s $everything with _type=Binary returns only the Binary owned by the patient', async (_name, path) => {
        const request = await createTestRequest();
        await seedAsync(request);

        const { status, sourceIds } = await everythingBinarySourceIdsAsync(
            request,
            getHeaders('user/*.* access/*.* admin/*.*'),
            path,
            '?_type=Binary'
        );

        expect(status).toBe(200);
        expect(sourceIds).toEqual(['Patient/patient1']);
    });
});
