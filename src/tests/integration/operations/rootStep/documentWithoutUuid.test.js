const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeaders,
    getHeadersJsonPatch,
    getHeadersWithCustomPayload,
    getTestContainer,
    getTestRequestInfo
} = require('../../common');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { tag, collectionOfAsync, insertStoredAsync, readStoredAsync, sendAndWaitAsync } = require('./rootStepTestHelpers');

const TENANT = 'client';
const PATIENT_ID = 'synthetic-patient-1';
const PATIENT_UUID = generateUUIDv5(`${PATIENT_ID}|${TENANT}`);
const PERSON_ID = 'synthetic-person-1';
const PERSON_UUID = generateUUIDv5(`${PERSON_ID}|${TENANT}`);
const FAMILY = 'Synthetic';
const GRAPH = {
    resourceType: 'GraphDefinition',
    id: 'synthetic-graph',
    name: 'synthetic_graph',
    status: 'active',
    start: 'Patient',
    link: [{ target: [{ type: 'Observation', params: 'patient={ref}' }] }]
};

/**
 * Builds a stored document with every tag and every column; a change set to undefined is left out.
 * @param {Object} fields
 * @returns {Object}
 */
const buildStored = (fields) => {
    const stored = {
        meta: {
            versionId: '1',
            lastUpdated: new Date('2020-01-01T00:00:00.000Z'),
            source: 'http://example.com/source',
            security: [
                tag('access', TENANT),
                tag('owner', TENANT),
                tag('sourceAssigningAuthority', TENANT)
            ]
        },
        _uuid: generateUUIDv5(`${fields.id}|${TENANT}`),
        _sourceId: fields.id,
        _access: { [TENANT]: 1 },
        _sourceAssigningAuthority: TENANT,
        ...fields
    };
    return Object.fromEntries(Object.entries(stored).filter(([, value]) => value !== undefined));
};

/**
 * Builds a stored Observation of the test Patient.
 * @param {string} id
 * @param {Object} [changes]
 * @returns {Object}
 */
const buildObservation = (id, changes = {}) =>
    buildStored({
        resourceType: 'Observation',
        id,
        status: 'final',
        code: { text: 'synthetic code' },
        subject: {
            reference: `Patient/${PATIENT_ID}`,
            _uuid: `Patient/${PATIENT_UUID}`,
            _sourceId: `Patient/${PATIENT_ID}`,
            _sourceAssigningAuthority: TENANT
        },
        ...changes
    });

/**
 * Returns the ids of every stored document of the type, sorted.
 * @param {string} resourceType
 * @returns {Promise<string[]>}
 */
const storedIdsAsync = async (resourceType) => {
    const documents = await (await collectionOfAsync(resourceType)).find({}).toArray();
    return documents.map(({ id }) => id).sort();
};

/**
 * Returns the ids of the documents in the history collection of the type, sorted.
 * @param {string} resourceType
 * @returns {Promise<string[]>}
 */
const historyIdsAsync = async (resourceType) => {
    const db = await getTestContainer().mongoDatabaseManager.getResourceHistoryDbAsync();
    const rows = await db.collection(`${resourceType}_4_0_0_History`).find({}).toArray();
    return rows.map(({ resource }) => resource.id).sort();
};

describe('Documents stored without a _uuid', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test('DELETE by query deletes the others, leaves that one and answers 200 with the count', async () => {
        const request = await createTestRequest();
        for (const patient of [
            buildStored({ resourceType: 'Patient', id: 'synthetic-patient-a', name: [{ family: FAMILY }] }),
            buildStored({
                resourceType: 'Patient',
                id: 'synthetic-patient-b',
                name: [{ family: FAMILY }],
                _uuid: undefined
            }),
            buildStored({ resourceType: 'Patient', id: 'synthetic-patient-c', name: [{ family: FAMILY }] })
        ]) {
            await insertStoredAsync(patient);
        }

        const response = await sendAndWaitAsync(
            request.delete(`/4_0_0/Patient?family=${FAMILY}`).set(getHeaders())
        );

        expect(response.status).toBe(200);
        expect(response.body).toEqual({ deleted: 2 });
        expect(await storedIdsAsync('Patient')).toEqual(['synthetic-patient-b']);
        expect(await historyIdsAsync('Patient')).toEqual(['synthetic-patient-a', 'synthetic-patient-c']);
    });

    test.each([
        ['a linked document', {}, { _uuid: undefined }],
        ['the start document', { _uuid: undefined }, {}]
    ])('$graph DELETE is refused and deletes nothing when %s has no _uuid', async (_name, patient, observation) => {
        const request = await createTestRequest();
        await insertStoredAsync(buildStored({ resourceType: 'Patient', id: PATIENT_ID, ...patient }));
        await insertStoredAsync(buildObservation('synthetic-observation-a', observation));

        const response = await sendAndWaitAsync(
            request.delete(`/4_0_0/Patient/${PATIENT_ID}/$graph`).send(GRAPH).set(getHeaders())
        );

        expect(response.status).toBe(200);
        expect(response.body.entry.map(({ resource }) => resource.resourceType)).toEqual(['OperationOutcome']);
        expect(await storedIdsAsync('Patient')).toEqual([PATIENT_ID]);
        expect(await storedIdsAsync('Observation')).toEqual(['synthetic-observation-a']);
    });

    test.each([
        ['a service caller', () => getHeadersJsonPatch()],
        [
            'a patient caller',
            () => ({
                ...getHeadersWithCustomPayload({
                    scope: 'patient/*.* user/*.* access/*.*',
                    username: 'synthetic-user',
                    clientFhirPersonId: PERSON_UUID,
                    clientFhirPatientId: PATIENT_ID,
                    bwellFhirPersonId: PERSON_UUID,
                    bwellFhirPatientId: PATIENT_ID,
                    token_use: 'access'
                }),
                'Content-Type': 'application/json-patch+json'
            })
        ]
    ])('PATCH by %s is allowed and writes the document with its _uuid', async (_name, headersOf) => {
        const request = await createTestRequest();
        const { subject } = buildObservation('synthetic-observation-a');
        await insertStoredAsync(buildStored({ resourceType: 'Patient', id: PATIENT_ID }));
        await insertStoredAsync(
            buildStored({ resourceType: 'Person', id: PERSON_ID, link: [{ target: subject }] })
        );
        await insertStoredAsync(buildObservation('synthetic-observation-a', { _uuid: undefined }));

        const response = await sendAndWaitAsync(
            request
                .patch('/4_0_0/Observation/synthetic-observation-a')
                .send([{ op: 'replace', path: '/status', value: 'amended' }])
                .set(headersOf())
        );

        expect(response.status).toBe(200);
        expect(response.body.status).toBe('amended');
        const written = await readStoredAsync(
            'Observation',
            generateUUIDv5(`synthetic-observation-a|${TENANT}`)
        );
        expect(written.status).toBe('amended');
    });

    test.each([
        ['their own Person', { id: PERSON_ID }, true],
        ['their own Person with only an access tag', { id: PERSON_ID, accessTagOnly: true }, true],
        ['the Person of someone else', { id: 'synthetic-person-2' }, false],
        ['a Person with the same id in another tenant', { id: PERSON_ID, tenant: 'other-client' }, false]
    ])('the scope check of a patient caller on %s', async (_name, { id, tenant = TENANT, accessTagOnly }, allowed) => {
        await createTestRequest();
        const link = [{ target: { reference: `Patient/person.${PERSON_UUID}` } }];
        const person = buildStored({
            resourceType: 'Person',
            id,
            link,
            _uuid: undefined,
            _sourceAssigningAuthority: accessTagOnly ? undefined : tenant
        });
        person.meta.security = accessTagOnly
            ? [tag('access', tenant)]
            : [tag('access', tenant), tag('owner', tenant), tag('sourceAssigningAuthority', tenant)];
        const requestInfo = Object.assign(
            getTestRequestInfo({ requestId: '1234', scope: 'patient/*.* user/*.* access/*.*' }),
            { isUser: true, personIdFromJwtToken: PERSON_UUID, user: 'synthetic-user' }
        );

        const check = getTestContainer().scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes({
            requestInfo,
            resource: person,
            base_version: '4_0_0'
        });

        if (allowed) {
            await expect(check).resolves.toBeUndefined();
        } else {
            await expect(check).rejects.toThrow('do not allow writing the Person resource');
        }
    });
});
