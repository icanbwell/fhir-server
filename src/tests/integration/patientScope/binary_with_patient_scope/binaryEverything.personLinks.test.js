// Patient $everything returns a Binary through its securityContext, with no DocumentReference
// pointing at it, and never returns one owned by another patient.
const { personScopedHeaders } = require('./binaryScopeTestHelpers');
const { everythingBinarySourceIdsAsync, seedAsync } = require('./binaryEverythingHelpers');

const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const {
    commonBeforeEach,
    createCallerPersonsAsync,
    commonAfterEach,
    createTestRequest,
    getHeaders
} = require('../../common');

describe('Binary patient $everything by securityContext', () => {
    beforeEach(async () => {
        await commonBeforeEach();
        await createCallerPersonsAsync('00000000-0000-4000-8000-000000000000');
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('Person $everything returns only the Binary owned by a linked patient', async () => {
        const request = await createTestRequest();
        await seedAsync(request);

        const { status, sourceIds } = await everythingBinarySourceIdsAsync(
            request,
            getHeaders('user/*.* access/*.* admin/*.*'),
            'Person/person1'
        );

        expect(status).toBe(200);
        expect(sourceIds).toEqual(['Patient/patient1']);
    });

    test('returns no Binary to a patient-scoped token whose Person is not linked to the patient', async () => {
        const request = await createTestRequest();
        const personUuid = await seedAsync(request);

        // control: the linked Person sees the owned Binary, so an empty result below is filtering
        const linked = await everythingBinarySourceIdsAsync(
            request,
            personScopedHeaders(personUuid, 'patient/*.read access/*.*')
        );
        expect(linked.status).toBe(200);
        expect(linked.sourceIds).toEqual(['Patient/patient1']);

        const { status, sourceIds } = await everythingBinarySourceIdsAsync(
            request,
            personScopedHeaders('00000000-0000-4000-8000-000000000000', 'patient/*.read access/*.*')
        );

        expect(status).toBe(200);
        expect(sourceIds).toEqual([]);
    });
});
