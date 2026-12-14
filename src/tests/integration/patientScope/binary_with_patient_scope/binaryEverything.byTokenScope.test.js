// Patient $everything returns a Binary through its securityContext, with no DocumentReference
// pointing at it, and never returns one owned by another patient.
const { personScopedHeaders } = require('./binaryScopeTestHelpers');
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
        ['an admin token', () => getHeaders('user/*.* access/*.* admin/*.*')],
        ['a patient-scoped token', (personUuid) => personScopedHeaders(personUuid, 'patient/*.read access/*.*')]
    ])('returns only the Binary owned by the patient for %s', async (_name, headersFor) => {
        const request = await createTestRequest();
        const personUuid = await seedAsync(request);

        const { status, sourceIds } = await everythingBinarySourceIdsAsync(
            request,
            headersFor(personUuid)
        );

        expect(status).toBe(200);
        expect(sourceIds).toEqual(['Patient/patient1']);
    });
});
