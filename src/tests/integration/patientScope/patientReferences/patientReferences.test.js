const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getHeadersWithCustomPayload,
    createTestRequest,
    getTestContainer,
    mockHttpContext
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { generateUUIDv5 } = require('../../../../utils/uid.util');

const personId = '9a0e3c1e-3c63-4a53-9f0a-3f9a4d9b7a11';
const ownPatient = '1c7b4f7e-5d1a-4c1b-9a63-0d0f8e2a6b22';
const otherPatient = '2d8c5a8f-6e2b-4d2c-8b74-1e1a9f3b7c33';
const sourceIdPatient = generateUUIDv5('mine|bwell');
const refusal = 'A patient scope can only add or remove references to patients it can access';

const meta = {
    source: 'bwell',
    security: ['owner', 'access', 'sourceAssigningAuthority'].map((name) => ({
        system: `https://www.icanbwell.com/${name}`,
        code: 'bwell'
    }))
};
const patient = (id) => ({ resourceType: 'Patient', id, meta });
const person = {
    resourceType: 'Person',
    id: personId,
    meta,
    link: [ownPatient, sourceIdPatient].map((id) => ({ target: { reference: `Patient/${id}` } }))
};
const appointment = (id, ...references) => ({
    resourceType: 'Appointment',
    id,
    meta,
    status: 'booked',
    participant: references.map((reference) => ({ actor: { reference }, status: 'accepted' }))
});

describe('patient references a patient token writes', () => {
    let requestId;
    let request;

    const patientHeaders = () => getHeadersWithCustomPayload({
        scope: 'patient/*.* user/*.* access/*.*',
        username: 'patient@example.com',
        clientFhirPersonId: personId,
        clientFhirPatientId: ownPatient,
        bwellFhirPersonId: personId,
        bwellFhirPatientId: ownPatient,
        token_use: 'access'
    });
    const flush = () => getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId });
    const merge = async (resource, headers) => {
        const resp = await request
            .post(`/4_0_0/${[resource].flat()[0].resourceType}/$merge`)
            .send(resource)
            .set(headers || getHeaders());
        await flush();
        return resp;
    };

    const writes = [
        ['create', () => request.post('/4_0_0/Appointment')
            .send(appointment(undefined, `Patient/${ownPatient}`, `Patient/${otherPatient}`))
            .set(patientHeaders())],
        ['PUT', () => request.put('/4_0_0/Appointment/existing')
            .send(appointment('existing', `Patient/${ownPatient}`, `Patient/${otherPatient}`))
            .set(patientHeaders())],
        ['$merge', () => request.post('/4_0_0/Appointment/$merge')
            .send(appointment('existing', `Patient/${ownPatient}`, `Patient/${otherPatient}`))
            .set(patientHeaders())],
        ['PATCH', () => request.patch('/4_0_0/Appointment/existing')
            .send([{
                op: 'add',
                path: '/participant/-',
                value: { actor: { reference: `Patient/${otherPatient}` }, status: 'accepted' }
            }])
            .set({ ...patientHeaders(), 'Content-Type': 'application/json-patch+json' })]
    ];
    const bodyText = (resp) => JSON.stringify(resp.body);

    beforeEach(async () => {
        delete process.env.ENFORCE_PATIENT_SCOPE_ALL_PATIENT_REFERENCES;
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createTestRequest();
        for (const id of [ownPatient, otherPatient]) {
            await merge(patient(id));
        }
        await merge(patient('mine'));
        await merge(person);
        await merge(appointment('existing', `Patient/${ownPatient}`));
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    describe('with the flag on', () => {
        beforeEach(() => {
            process.env.ENFORCE_PATIENT_SCOPE_ALL_PATIENT_REFERENCES = '1';
        });

        test.each(writes)('%s refuses another patient beside the own one', async (_name, write) => {
            const resp = await write();

            expect(bodyText(resp)).toContain(refusal);
        });

        describe('on a resource that already holds another patient', () => {
            const shared = appointment('shared', `Patient/${ownPatient}`, `Patient/${otherPatient}`);
            const updates = [
                ['PUT', () => request.put('/4_0_0/Appointment/shared')
                    .send({ ...shared, description: 'updated' }).set(patientHeaders())],
                ['$merge', () => request.post('/4_0_0/Appointment/$merge')
                    .send({ ...shared, description: 'updated' }).set(patientHeaders())],
                ['PATCH', () => request.patch('/4_0_0/Appointment/shared')
                    .send([{ op: 'add', path: '/description', value: 'updated' }])
                    .set({ ...patientHeaders(), 'Content-Type': 'application/json-patch+json' })]
            ];

            beforeEach(async () => {
                await merge(shared);
            });

            test.each(updates)('%s can still update it', async (_name, write) => {
                const resp = await write();
                await flush();

                expect(bodyText(resp)).not.toContain(refusal);
                expect(resp.status).toBe(200);
                const saved = await request.get('/4_0_0/Appointment/shared').set(getHeaders());
                expect(saved.body.description).toBe('updated');
                expect(saved.body.participant).toHaveLength(2);
            });

            test('it can still be deleted', async () => {
                const resp = await request.delete('/4_0_0/Appointment/shared').set(patientHeaders());
                await flush();

                expect(resp.status).toBe(204);
                const saved = await request.get('/4_0_0/Appointment/shared').set(getHeaders());
                expect(saved.status).not.toBe(200);
            });

            test('PUT cannot drop the other patient', async () => {
                const resp = await request.put('/4_0_0/Appointment/shared')
                    .send(appointment('shared', `Patient/${ownPatient}`)).set(patientHeaders());
                await flush();

                expect(resp.status).toBe(400);
                const saved = await request.get('/4_0_0/Appointment/shared').set(getHeaders());
                expect(saved.body.participant).toHaveLength(2);
            });
        });

        test('accepts a sourceId|authority reference to a linked patient', async () => {
            const resp = await merge(appointment('bySourceId', 'Patient/mine|bwell'), patientHeaders());

            expect(resp.body.created).toBe(true);
        });

        test('accepts a proxy patient of the caller', async () => {
            const resp = await merge(appointment('proxy', `Patient/person.${personId}`), patientHeaders());

            expect(resp.body.created).toBe(true);
        });

        test('fails only the offending item of a $merge batch', async () => {
            const resp = await merge([
                appointment('mineOnly', `Patient/${ownPatient}`),
                appointment('mixed', `Patient/${ownPatient}`, `Patient/${otherPatient}`)
            ], patientHeaders());

            expect(resp.body.map((entry) => [entry.id, entry.created])).toEqual([
                ['mineOnly', true], ['mixed', false]
            ]);
        });
    });

    test.each(writes)('with the flag off, %s is allowed', async (_name, write) => {
        const resp = await write();

        expect(bodyText(resp)).not.toContain(refusal);
        expect([200, 201]).toContain(resp.status);
    });
});
