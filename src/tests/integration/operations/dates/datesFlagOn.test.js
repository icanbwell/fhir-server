const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    createTestRequest,
    getTestContainer
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');

const OWNER = 'client';
const INSTANT_AS_SENT = '2020-01-01T00:00:00Z';
const INSTANT_CANONICAL = '2020-01-01T00:00:00.000Z';
const MAX_POLLS = 50;
const POLL_INTERVAL_MS = 100;
const SECURITY = [
    { system: 'https://www.icanbwell.com/access', code: OWNER },
    { system: 'https://www.icanbwell.com/owner', code: OWNER }
];
const META = { source: 'http://example.com/source', security: SECURITY };

const ROWS = [
    {
        name: 'CarePlan.instantiatesCanonical is stored and returned as sent',
        resource: {
            resourceType: 'CarePlan',
            id: 'dates-flag-on-careplan-1',
            meta: META,
            status: 'active',
            intent: 'plan',
            subject: { reference: 'Patient/dates-flag-on-patient-1' },
            instantiatesCanonical: ['PlanDefinition/1']
        },
        valueOf: (resource) => resource.instantiatesCanonical,
        storedValue: ['PlanDefinition/1'],
        returnedValue: ['PlanDefinition/1']
    },
    {
        name: 'Substance.instance.expiry is stored and returned as sent',
        resource: {
            resourceType: 'Substance',
            id: 'dates-flag-on-substance-1',
            meta: META,
            code: { text: 'synthetic substance' },
            instance: [{ expiry: '2021-05' }]
        },
        valueOf: (resource) => resource.instance[0].expiry,
        storedValue: '2021-05',
        returnedValue: '2021-05'
    },
    {
        name: 'Contract.signer.signature.when is stored as a Date',
        resource: {
            resourceType: 'Contract',
            id: 'dates-flag-on-contract-1',
            meta: META,
            signer: [
                {
                    type: { code: 'AUT' },
                    party: { reference: 'Organization/dates-flag-on-organization-1' },
                    signature: [
                        {
                            type: [
                                {
                                    system: 'urn:iso-astm:E1762-95:2013',
                                    code: '1.2.840.10065.1.12.1.1'
                                }
                            ],
                            when: INSTANT_AS_SENT,
                            who: { reference: 'Organization/dates-flag-on-organization-1' }
                        }
                    ]
                }
            ]
        },
        valueOf: (resource) => resource.signer[0].signature[0].when,
        storedValue: new Date(INSTANT_CANONICAL),
        returnedValue: INSTANT_CANONICAL
    },
    {
        name: 'a contained Observation.issued is stored as a Date and returned as the canonical string',
        resource: {
            resourceType: 'DiagnosticReport',
            id: 'dates-flag-on-report-1',
            meta: META,
            status: 'final',
            code: { text: 'synthetic report' },
            contained: [
                {
                    resourceType: 'Observation',
                    id: 'contained-observation-1',
                    status: 'final',
                    code: { text: 'synthetic code' },
                    issued: INSTANT_AS_SENT
                }
            ],
            result: [{ reference: '#contained-observation-1' }]
        },
        valueOf: (resource) => resource.contained[0].issued,
        storedValue: new Date(INSTANT_CANONICAL),
        returnedValue: INSTANT_CANONICAL
    },
    {
        name: 'DocumentReference.date is stored as a Date and returned as the canonical string',
        resource: {
            resourceType: 'DocumentReference',
            id: 'dates-flag-on-document-1',
            meta: META,
            status: 'current',
            date: INSTANT_AS_SENT,
            content: [
                { attachment: { contentType: 'text/plain', url: 'http://example.com/document' } }
            ]
        },
        valueOf: (resource) => resource.date,
        storedValue: new Date(INSTANT_CANONICAL),
        returnedValue: INSTANT_CANONICAL
    }
];

const DOCUMENT_REFERENCE_ROW = ROWS[4];

/**
 * Reads the stored resource with the type and id straight from MongoDB.
 * @param {string} resourceType
 * @param {string} id
 * @returns {Promise<Object>}
 */
const readStoredAsync = async (resourceType, id) => {
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    return db.collection(`${resourceType}_4_0_0`).findOne({ id });
};

/**
 * Waits for every post-request task, then reads the history documents of the resource with the
 * type and id, oldest version first, polling until there are at least the expected number of them.
 * @param {string} resourceType
 * @param {string} id
 * @param {number} expectedCount
 * @returns {Promise<Object[]>}
 */
const readHistoryAsync = async (resourceType, id, expectedCount) => {
    await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({
        timeoutInSeconds: 20
    });
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    const read = () =>
        db
            .collection(`${resourceType}_4_0_0_History`)
            .find({ 'resource.id': id })
            .sort({ 'resource.meta.versionId': 1 })
            .toArray();
    let history = await read();
    for (let poll = 0; poll < MAX_POLLS && history.length < expectedCount; poll++) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        history = await read();
    }
    return history;
};

describe('Dates with the field-type date rule on', () => {
    beforeEach(async () => {
        process.env.DATE_FIELDS_FROM_FIELD_TYPES = '1';
        await commonBeforeEach();
    });

    afterEach(async () => {
        delete process.env.DATE_FIELDS_FROM_FIELD_TYPES;
        await commonAfterEach();
    });

    test.each(ROWS)('$name', async ({ resource, valueOf, storedValue, returnedValue }) => {
        const request = await createTestRequest();
        const { resourceType } = resource;

        const {
            body: { id }
        } = await request
            .post(`/4_0_0/${resourceType}/`)
            .send(resource)
            .set(getHeaders())
            .expect(201);

        const stored = await readStoredAsync(resourceType, id);
        expect(valueOf(stored)).toEqual(storedValue);

        const [history] = await readHistoryAsync(resourceType, id, 1);
        expect(valueOf(history.resource)).toEqual(storedValue);

        const resp = await request
            .get(`/4_0_0/${resourceType}/${id}`)
            .set(getHeaders())
            .expect(200);
        expect(valueOf(resp.body)).toEqual(returnedValue);
    });

    test.each(['PUT', '$merge'])(
        '%s of an unchanged Task whose input holds a Meta value writes no new version',
        async (operation) => {
            const request = await createTestRequest();
            const task = {
                resourceType: 'Task',
                id: 'dates-flag-on-task-1',
                meta: META,
                status: 'requested',
                intent: 'order',
                input: [
                    { type: { text: 'synthetic' }, valueMeta: { lastUpdated: INSTANT_AS_SENT } }
                ]
            };
            const {
                body: { id }
            } = await request.post('/4_0_0/Task/').send(task).set(getHeaders()).expect(201);

            const resend =
                operation === 'PUT'
                    ? request.put(`/4_0_0/Task/${id}`)
                    : request.post('/4_0_0/Task/$merge');
            await resend.send({ ...task, id }).set(getHeaders()).expect(200);

            const stored = await readStoredAsync('Task', id);
            expect(stored.meta.versionId).toBe('1');
            expect(stored.input[0].valueMeta.lastUpdated).toEqual(new Date(INSTANT_CANONICAL));
        }
    );

    test('GET Substance?expiry finds a Substance whose expiry is stored as sent', async () => {
        const request = await createTestRequest();
        const substance = ROWS[1].resource;
        const {
            body: { id }
        } = await request.post('/4_0_0/Substance/').send(substance).set(getHeaders()).expect(201);

        const resp = await request
            .get('/4_0_0/Substance/?expiry=2021-05')
            .set(getHeaders())
            .expect(200);

        expect(resp.body.map((found) => found.id)).toEqual([id]);
    });

    test('GET DocumentReference?date=ge finds a DocumentReference whose date is stored as a Date', async () => {
        const request = await createTestRequest();
        const {
            body: { id }
        } = await request
            .post('/4_0_0/DocumentReference/')
            .send(DOCUMENT_REFERENCE_ROW.resource)
            .set(getHeaders())
            .expect(201);

        const resp = await request
            .get('/4_0_0/DocumentReference/?date=ge2020-01-01')
            .set(getHeaders())
            .expect(200);

        expect(resp.body.map((found) => found.id)).toEqual([id]);
    });
});
