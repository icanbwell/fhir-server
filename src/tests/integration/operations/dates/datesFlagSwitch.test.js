const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getHeadersJsonPatch,
    createTestRequest,
    getTestContainer
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');

const OWNER = 'client';
const INSTANT_AS_SENT = '2020-01-01T00:00:00Z';
const INSTANT_CANONICAL = '2020-01-01T00:00:00.000Z';
const EXPIRY_AS_SENT = '2021-05';
const SECURITY = [
    { system: 'https://www.icanbwell.com/access', code: OWNER },
    { system: 'https://www.icanbwell.com/owner', code: OWNER }
];
const META = { source: 'http://example.com/source', security: SECURITY };

const OBSERVATION = {
    resourceType: 'Observation',
    meta: META,
    status: 'final',
    code: { text: 'synthetic code' },
    issued: INSTANT_AS_SENT
};

const SUBSTANCE = {
    resourceType: 'Substance',
    meta: META,
    code: { text: 'synthetic substance' },
    instance: [{ expiry: EXPIRY_AS_SENT }]
};

const CONTRACT = {
    resourceType: 'Contract',
    meta: META,
    signer: [
        {
            type: { code: 'AUT' },
            party: { reference: 'Organization/dates-switch-organization-1' },
            signature: [
                {
                    type: [
                        { system: 'urn:iso-astm:E1762-95:2013', code: '1.2.840.10065.1.12.1.1' }
                    ],
                    when: INSTANT_AS_SENT,
                    who: { reference: 'Organization/dates-switch-organization-1' }
                }
            ]
        }
    ]
};

const issuedOf = (resource) => resource.issued;
const expiryOf = (resource) => resource.instance[0].expiry;
const whenOf = (resource) => resource.signer[0].signature[0].when;

const SCENARIOS = [
    {
        name: 'flag on: an Observation whose issued is a Date, as both rules store it, writes nothing',
        resource: OBSERVATION,
        savedWithFlag: false,
        resentWithFlag: true,
        valueOf: issuedOf,
        storedBefore: new Date(INSTANT_CANONICAL),
        versionAfterFirstResend: '1',
        storedAfter: new Date(INSTANT_CANONICAL)
    },
    {
        name: 'flag on: a Substance whose expiry is a Date is written once with the expiry sent',
        resource: SUBSTANCE,
        savedWithFlag: false,
        resentWithFlag: true,
        valueOf: expiryOf,
        storedBefore: new Date('2021-05-01T00:00:00.000Z'),
        versionAfterFirstResend: '2',
        storedAfter: EXPIRY_AS_SENT
    },
    {
        name: 'flag on: a Contract whose signature when is a string stays a string and writes nothing',
        resource: CONTRACT,
        savedWithFlag: false,
        resentWithFlag: true,
        valueOf: whenOf,
        storedBefore: INSTANT_AS_SENT,
        versionAfterFirstResend: '1',
        storedAfter: INSTANT_AS_SENT
    },
    {
        name: 'flag off: an Observation whose issued is a Date, as both rules store it, writes nothing',
        resource: OBSERVATION,
        savedWithFlag: true,
        resentWithFlag: false,
        valueOf: issuedOf,
        storedBefore: new Date(INSTANT_CANONICAL),
        versionAfterFirstResend: '1',
        storedAfter: new Date(INSTANT_CANONICAL)
    },
    {
        name: 'flag off: a Contract whose signature when is a Date is written once with the when sent',
        resource: CONTRACT,
        savedWithFlag: true,
        resentWithFlag: false,
        valueOf: whenOf,
        storedBefore: new Date(INSTANT_CANONICAL),
        versionAfterFirstResend: '2',
        storedAfter: INSTANT_AS_SENT
    },
    {
        name: 'flag off: a Substance whose expiry is a string stays a string and writes nothing',
        resource: SUBSTANCE,
        savedWithFlag: true,
        resentWithFlag: false,
        valueOf: expiryOf,
        storedBefore: EXPIRY_AS_SENT,
        versionAfterFirstResend: '1',
        storedAfter: EXPIRY_AS_SENT
    }
];

/**
 * Sets the field-type date rule flag, which the config manager reads on every use.
 * @param {boolean} on
 * @returns {void}
 */
const setFieldTypeDateRule = (on) => {
    if (on) {
        process.env.DATE_FIELDS_FROM_FIELD_TYPES = '1';
    } else {
        delete process.env.DATE_FIELDS_FROM_FIELD_TYPES;
    }
};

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

const RESEND_OPERATIONS = [
    {
        operation: 'PUT',
        sendAsync: (request, resource, id) =>
            request
                .put(`/4_0_0/${resource.resourceType}/${id}`)
                .send({ ...resource, id })
                .set(getHeaders())
                .expect(200)
    },
    {
        operation: '$merge with smartMerge=false',
        sendAsync: (request, resource, id) =>
            request
                .post(`/4_0_0/${resource.resourceType}/$merge?smartMerge=false`)
                .send({ ...resource, id })
                .set(getHeaders())
                .expect(200)
    }
];

const CASES = SCENARIOS.flatMap((scenario) =>
    RESEND_OPERATIONS.map((resendOperation) => ({ ...scenario, ...resendOperation }))
);

describe('Resending a document saved under the other date rule', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        setFieldTypeDateRule(false);
        await commonAfterEach();
    });

    test.each(CASES)(
        '$name ($operation)',
        async ({
            resource,
            savedWithFlag,
            resentWithFlag,
            valueOf,
            storedBefore,
            versionAfterFirstResend,
            storedAfter,
            sendAsync
        }) => {
            const request = await createTestRequest();
            setFieldTypeDateRule(savedWithFlag);
            const {
                body: { id }
            } = await request
                .post(`/4_0_0/${resource.resourceType}/`)
                .send(resource)
                .set(getHeaders())
                .expect(201);
            const saved = await readStoredAsync(resource.resourceType, id);
            expect(valueOf(saved)).toEqual(storedBefore);
            expect(saved.meta.versionId).toBe('1');

            setFieldTypeDateRule(resentWithFlag);
            await sendAsync(request, resource, id);
            const afterFirstResend = await readStoredAsync(resource.resourceType, id);
            await sendAsync(request, resource, id);
            const afterSecondResend = await readStoredAsync(resource.resourceType, id);

            expect(afterFirstResend.meta.versionId).toBe(versionAfterFirstResend);
            expect(valueOf(afterFirstResend)).toEqual(storedAfter);
            expect(afterSecondResend.meta.versionId).toBe(versionAfterFirstResend);
            expect(valueOf(afterSecondResend)).toEqual(storedAfter);
        }
    );

    test('flag on: a smart $merge of a Substance whose expiry is a Date rewrites it as an ISO string and appends the sent instance', async () => {
        const request = await createTestRequest();
        setFieldTypeDateRule(false);
        const {
            body: { id }
        } = await request.post('/4_0_0/Substance/').send(SUBSTANCE).set(getHeaders()).expect(201);

        setFieldTypeDateRule(true);
        const mergeAsync = () =>
            request
                .post('/4_0_0/Substance/$merge')
                .send({ ...SUBSTANCE, id })
                .set(getHeaders())
                .expect(200);
        await mergeAsync();
        const afterFirstMerge = await readStoredAsync('Substance', id);
        await mergeAsync();
        const afterSecondMerge = await readStoredAsync('Substance', id);

        expect(afterFirstMerge.meta.versionId).toBe('2');
        expect(afterFirstMerge.instance).toEqual([
            { expiry: '2021-05-01T00:00:00.000Z' },
            { expiry: EXPIRY_AS_SENT }
        ]);
        expect(afterSecondMerge.meta.versionId).toBe('2');
        expect(afterSecondMerge.instance).toEqual(afterFirstMerge.instance);
    });
});

const PARTIAL_UPDATE_OPERATIONS = [
    {
        operation: 'PATCH',
        sendAsync: (request, id) =>
            request
                .patch(`/4_0_0/Contract/${id}`)
                .send([{ op: 'add', path: '/language', value: 'en' }])
                .set(getHeadersJsonPatch())
                .expect(200)
    },
    {
        operation: 'smart $merge',
        sendAsync: (request, id) =>
            request
                .post('/4_0_0/Contract/$merge')
                .send({ resourceType: 'Contract', id, meta: META, language: 'en' })
                .set(getHeaders())
                .expect(200)
    }
];

describe('Changing another field of a document saved with the flag on, once it is off', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        setFieldTypeDateRule(false);
        await commonAfterEach();
    });

    test.each(PARTIAL_UPDATE_OPERATIONS)(
        '$operation is accepted and keeps the signature time as a string',
        async ({ sendAsync }) => {
            const request = await createTestRequest();
            setFieldTypeDateRule(true);
            const {
                body: { id }
            } = await request.post('/4_0_0/Contract/').send(CONTRACT).set(getHeaders()).expect(201);
            expect(whenOf(await readStoredAsync('Contract', id))).toBeInstanceOf(Date);

            setFieldTypeDateRule(false);
            await sendAsync(request, id);

            const stored = await readStoredAsync('Contract', id);
            expect(stored.meta.versionId).toBe('2');
            expect(stored.language).toBe('en');
            expect(whenOf(stored)).toBe(INSTANT_CANONICAL);
        }
    );
});

describe.each([true, false])('With the flag %s', (flag) => {
    beforeEach(async () => {
        setFieldTypeDateRule(flag);
        await commonBeforeEach();
    });

    afterEach(async () => {
        setFieldTypeDateRule(false);
        await commonAfterEach();
    });

    test.each([
        [
            'CarePlan',
            {
                status: 'active',
                intent: 'plan',
                subject: { reference: 'Patient/dates-switch-patient-1' },
                instantiatesCanonical: ['PlanDefinition/1'],
                instantiatesUri: ['urn:oid:1.2.3']
            }
        ],
        ['Task', { status: 'requested', intent: 'order', instantiatesUri: 'urn:oid:1.2.3' }],
        ['Contract', { instantiatesCanonical: { reference: 'Library/2', display: 'May 2020' } }]
    ])('the instantiates values of a %s are stored as sent', async (resourceType, fields) => {
        const request = await createTestRequest();

        const {
            body: { id }
        } = await request
            .post(`/4_0_0/${resourceType}/`)
            .send({ resourceType, meta: META, ...fields })
            .set(getHeaders())
            .expect(201);

        expect(await readStoredAsync(resourceType, id)).toMatchObject(fields);
    });

    test('a PATCH that puts a partial date in an instant field is rejected and changes nothing', async () => {
        const request = await createTestRequest();
        const {
            body: { id }
        } = await request
            .post('/4_0_0/Observation/')
            .send(OBSERVATION)
            .set(getHeaders())
            .expect(201);

        await request
            .patch(`/4_0_0/Observation/${id}`)
            .send([{ op: 'replace', path: '/issued', value: '2021-01-01' }])
            .set(getHeadersJsonPatch())
            .expect(400);

        const stored = await readStoredAsync('Observation', id);
        expect(stored.meta.versionId).toBe('1');
        expect(stored.issued).toEqual(new Date(INSTANT_CANONICAL));
    });
});
