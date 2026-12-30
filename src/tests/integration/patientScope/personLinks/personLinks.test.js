const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getHeadersWithCustomPayload,
    createTestRequest,
    getTestContainer,
    mockHttpContext
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const personId = '9a0e3c1e-3c63-4a53-9f0a-3f9a4d9b7a11';
const patientId = '1c7b4f7e-5d1a-4c1b-9a63-0d0f8e2a6b22';
const proxy = 'Patient/person.3e9d6b9a-7f3c-4e3d-9c85-2f2b0a4c8d44';
const proxyRefusal = 'Person.link cannot reference a proxy patient';
const createRefusal = 'A patient scope cannot create a Person';

const meta = {
    source: 'bwell',
    security: ['owner', 'access', 'sourceAssigningAuthority'].map((name) => ({
        system: `https://www.icanbwell.com/${name}`,
        code: 'bwell'
    }))
};
const person = (id, ...references) => ({
    resourceType: 'Person',
    id,
    meta,
    link: references.map((reference) => ({ target: { reference } }))
});

describe('Person writes', () => {
    let requestId;
    let request;

    const flush = () => getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId });
    const merge = async (resource) => {
        const resp = await request.post(`/4_0_0/${resource.resourceType}/$merge`).send(resource).set(getHeaders());
        await flush();
        return resp;
    };

    beforeEach(async () => {
        delete process.env.BLOCK_PATIENT_SCOPE_PERSON_CREATE;
        delete process.env.BLOCK_PROXY_PATIENT_PERSON_LINK;
        delete process.env.ENFORCE_PATIENT_SCOPE_ALL_PATIENT_REFERENCES;
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createTestRequest();
        await merge({ resourceType: 'Patient', id: patientId, meta });
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await commonAfterEach();
    });

    describe('a patient token whose Person is not found by the write', () => {
        const headers = () => getHeadersWithCustomPayload({
            scope: 'patient/*.* user/*.* access/*.*',
            username: 'patient@example.com',
            clientFhirPersonId: personId,
            clientFhirPatientId: patientId,
            bwellFhirPersonId: personId,
            bwellFhirPatientId: patientId,
            token_use: 'access'
        });
        const resource = person(personId, `Patient/person.${personId}`, `Patient/${patientId}`);
        const writes = [
            ['PUT', () => request.put(`/4_0_0/Person/${personId}`).send(resource).set(headers())],
            ['$merge', () => request.post('/4_0_0/Person/$merge').send(resource).set(headers())]
        ];

        beforeEach(() => {
            // authentication sees the Person that the write no longer finds
            jest.spyOn(getTestContainer().callerPersonLoader, 'loadAsync').mockResolvedValue({ _uuid: personId });
        });

        test.each(writes)('%s cannot create it with the flag on', async (_name, write) => {
            process.env.BLOCK_PATIENT_SCOPE_PERSON_CREATE = '1';

            const resp = await write();

            expect(JSON.stringify(resp.body)).toContain(createRefusal);
        });

        test.each(writes)('%s can create it with the flag off', async (_name, write) => {
            const resp = await write();

            expect(JSON.stringify(resp.body)).not.toContain(createRefusal);
            expect([200, 201]).toContain(resp.status);
        });
    });

    describe('a proxy patient link from a service token', () => {
        const existing = person('existing', `Patient/${patientId}`);
        const added = person('existing', `Patient/${patientId}`, proxy);
        const writes = [
            ['create', () => request.post('/4_0_0/Person')
                .send(person(undefined, proxy)).set(getHeaders())],
            ['PUT', () => request.put('/4_0_0/Person/existing').send(added).set(getHeaders())],
            ['$merge', () => request.post('/4_0_0/Person/$merge').send(added).set(getHeaders())],
            ['PATCH', () => request.patch('/4_0_0/Person/existing')
                .send([{ op: 'add', path: '/link/-', value: { target: { reference: proxy } } }])
                .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })]
        ];

        beforeEach(async () => {
            await merge(existing);
        });

        test.each(writes)('%s is refused with the flag on', async (_name, write) => {
            process.env.BLOCK_PROXY_PATIENT_PERSON_LINK = '1';

            const resp = await write();

            expect(JSON.stringify(resp.body)).toContain(proxyRefusal);
        });

        test.each(writes)('%s is allowed with the flag off', async (_name, write) => {
            const resp = await write();

            expect(JSON.stringify(resp.body)).not.toContain(proxyRefusal);
            expect([200, 201]).toContain(resp.status);
        });

        const hidden = `Patient/${patientId}/${proxy.split('/')[1]}`;
        const hiddenLink = person('existing', `Patient/${patientId}`, hidden);

        test.each([
            ['create', () => request.post('/4_0_0/Person').send(person(undefined, hidden)).set(getHeaders())],
            ['PUT', () => request.put('/4_0_0/Person/existing').send(hiddenLink).set(getHeaders())],
            ['$merge', () => request.post('/4_0_0/Person/$merge').send(hiddenLink).set(getHeaders())],
            ['PATCH', () => request.patch('/4_0_0/Person/existing')
                .send([{ op: 'add', path: '/link/-', value: { target: { reference: hidden } } }])
                .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })]
        ])('%s rejects a reference with an extra path segment, even with the flag off', async (_name, write) => {
            const resp = await write();

            expect(JSON.stringify(resp.body)).toContain('is an invalid reference');
        });

        test('$validate does not apply the write restrictions', async () => {
            process.env.BLOCK_PROXY_PATIENT_PERSON_LINK = '1';

            const resp = await request.post('/4_0_0/Person/$validate').send(added).set(getHeaders());

            expect(resp.status).toBe(200);
            expect(JSON.stringify(resp.body)).not.toContain(proxyRefusal);
        });

        test('a stored proxy link does not block a later update', async () => {
            await merge(added);
            process.env.BLOCK_PROXY_PATIENT_PERSON_LINK = '1';

            const resp = await request
                .put('/4_0_0/Person/existing')
                .send({ ...added, active: true })
                .set(getHeaders());

            expect(resp.status).toBe(200);
        });
    });
});
