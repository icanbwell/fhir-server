const deepcopy = require('deepcopy');
const binary1Resource = require('./fixtures/binary1.json');
const { mergePersonAsync, mergeResourceAsync } = require('./binaryScopeTestHelpers');

const patientResource = {
    resourceType: 'Patient',
    id: 'patient1',
    meta: {
        source: 'client',
        security: [
            { system: 'https://www.icanbwell.com/owner', code: 'client' },
            { system: 'https://www.icanbwell.com/access', code: 'client' }
        ]
    },
    name: [{ family: 'TEST', given: ['PATIENT'] }]
};

/**
 * @param {import('supertest').Agent} request
 * @param {Object} headers
 * @return {Promise<{status: number, sourceIds: string[]}>} the response status and the
 * securityContext sourceId values (extension valueString) of the Binary resources returned
 */
async function everythingBinarySourceIdsAsync (request, headers, path = 'Patient/patient1', query = '') {
    const resp = await request.get(`/4_0_0/${path}/$everything${query}`).set(headers);
    const sourceIds = (resp.body.entry ?? [])
        .map((e) => e.resource)
        .filter((r) => r?.resourceType === 'Binary')
        .map((r) => r.securityContext?.extension?.find((x) => x.id === 'sourceId')?.valueString);
    return { status: resp.status, sourceIds };
}

/**
 * Seeds the Person linked to patient1, patient1, and three Binary resources
 * (owned by patient1, owned by someone else, and without a securityContext, the last one
 * referenced by a DocumentReference of patient1)
 * @param {import('supertest').Agent} request
 * @return {Promise<string>} the _uuid of the merged Person linked to patient1
 */
async function seedAsync (request) {
    const personUuid = await mergePersonAsync(request);
    await mergeResourceAsync(request, patientResource);

    const owned = deepcopy(binary1Resource);
    owned.id = 'binary-owned';
    owned.securityContext.reference = 'Patient/patient1';
    await mergeResourceAsync(request, owned);

    const other = deepcopy(binary1Resource);
    other.id = 'binary-other';
    other.securityContext.reference = 'Patient/someone-else';
    await mergeResourceAsync(request, other);

    const unowned = deepcopy(binary1Resource);
    unowned.id = 'binary-unowned';
    delete unowned.securityContext;
    await mergeResourceAsync(request, unowned);

    // a DocumentReference for patient1 that points at the unowned Binary must not pull it in
    await mergeResourceAsync(request, {
        resourceType: 'DocumentReference',
        id: 'docref-unowned',
        meta: patientResource.meta,
        status: 'current',
        subject: { reference: 'Patient/patient1' },
        content: [{ attachment: { contentType: 'text/plain', url: 'Binary/binary-unowned' } }]
    });
    return personUuid;
}

module.exports = { everythingBinarySourceIdsAsync, seedAsync };
