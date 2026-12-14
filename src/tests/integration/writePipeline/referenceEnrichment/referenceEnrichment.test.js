const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    getHeadersJsonPatch,
    createTestRequest,
    getTestContainer,
    mockHttpContext
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { generateUUIDv5 } = require('../../../../utils/uid.util');

/**
 * Builds a synthetic Observation owned by `authority`, with the given extra fields.
 * @param {string} authority
 * @param {Object} fields
 * @returns {Object}
 */
const observation = (authority, fields = {}) => ({
    resourceType: 'Observation',
    status: 'final',
    code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
    meta: {
        source: 'client',
        security: [
            { system: 'https://www.icanbwell.com/access', code: authority },
            { system: 'https://www.icanbwell.com/owner', code: authority },
            { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: authority }
        ]
    },
    ...fields
});

/**
 * The enriched form of a reference to `<type>/<id>` written under `authority`.
 * @param {string} type
 * @param {string} id
 * @param {string} authority
 * @returns {Object}
 */
const enrichedReference = (type, id, authority) => ({
    reference: `${type}/${id}`,
    _uuid: `${type}/${generateUUIDv5(`${id}|${authority}`)}`,
    _sourceId: `${type}/${id}`,
    _sourceAssigningAuthority: authority
});

const enrichedPatientReference = (id, authority) => enrichedReference('Patient', id, authority);

describe('References are enriched on every write operation', () => {
    let requestId;
    beforeEach(async () => {
        await commonBeforeEach();
        requestId = mockHttpContext();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    const waitForWrites = async () => {
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId, timeoutInSeconds: 20 });
    };

    const findStored = async (collection, id) => {
        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        return await db.collection(`${collection}_4_0_0`).findOne({ id });
    };

    test.each([
        {
            name: 'POST',
            write: async (request) => {
                const resp = await request
                    .post('/4_0_0/Observation')
                    .send(observation('client', { subject: { reference: 'Patient/123' } }))
                    .set(getHeaders());
                expect(resp).toHaveStatusCode(201);
                return resp.body.id;
            }
        },
        {
            name: 'PUT',
            write: async (request) => {
                const resp = await request
                    .put('/4_0_0/Observation/put-observation-1')
                    .send(
                        observation('client', { id: 'put-observation-1', subject: { reference: 'Patient/123' } })
                    )
                    .set(getHeaders());
                expect(resp).toHaveStatusCode(201);
                return 'put-observation-1';
            }
        },
        {
            name: '$merge',
            write: async (request) => {
                const resp = await request
                    .post('/4_0_0/Observation/1/$merge')
                    .send([
                        observation('client', {
                            id: 'merge-observation-1',
                            subject: { reference: 'Patient/123' }
                        })
                    ])
                    .set(getHeaders());
                expect(resp).toHaveStatusCode(200);
                expect(resp.body[0].created).toBe(true);
                return 'merge-observation-1';
            }
        }
    ])('$name stores a reference with its uuid, source id and source assigning authority', async ({ write }) => {
        const request = await createTestRequest();

        const id = await write(request);
        await waitForWrites();

        const stored = await findStored('Observation', id);
        expect(stored.subject).toEqual(enrichedPatientReference('123', 'client'));
    });

    test('PATCH stores the enrichment of a reference the patch adds', async () => {
        const request = await createTestRequest();
        const createResp = await request
            .post('/4_0_0/Observation')
            .send(observation('client'))
            .set(getHeaders());
        expect(createResp).toHaveStatusCode(201);
        await waitForWrites();
        const id = createResp.body.id;

        const patchResp = await request
            .patch(`/4_0_0/Observation/${id}`)
            .send([{ op: 'add', path: '/performer', value: [{ reference: 'Practitioner/456' }] }])
            .set(getHeadersJsonPatch());
        expect(patchResp).toHaveStatusCode(200);
        await waitForWrites();

        const stored = await findStored('Observation', id);
        expect(stored.performer).toEqual([enrichedReference('Practitioner', '456', 'client')]);
    });

    test('a $merge batch writes the allowed item and reports the one the access check rejects', async () => {
        const request = await createTestRequest();

        const resp = await request
            .post('/4_0_0/Observation/1/$merge')
            .send([
                observation('foo', { id: 'allowed-observation', subject: { reference: 'Patient/123' } }),
                observation('client', { id: 'rejected-observation', subject: { reference: 'Patient/123' } })
            ])
            .set(getHeaders('user/*.read user/*.write access/foo.*'));
        await waitForWrites();

        expect(resp).toHaveStatusCode(200);
        expect(resp.body[0].created).toBe(true);
        expect(resp.body[1].created).not.toBe(true);
        expect(resp.body[1].operationOutcome).toBeDefined();
        const allowed = await findStored('Observation', 'allowed-observation');
        expect(allowed.subject).toEqual(enrichedPatientReference('123', 'foo'));
        expect(await findStored('Observation', 'rejected-observation')).toBeNull();
    });

    test('the same bare reference gets the authority of the resource that holds it', async () => {
        const request = await createTestRequest();

        const resp = await request
            .post('/4_0_0/Observation/1/$merge')
            .send([
                observation('clientA', { id: 'tenant-a', subject: { reference: 'Patient/123' } }),
                observation('clientB', { id: 'tenant-b', subject: { reference: 'Patient/123' } }),
                observation('clientA', { id: 'tenant-a-override', subject: { reference: 'Patient/123|clientC' } })
            ])
            .set(getHeaders());
        await waitForWrites();

        expect(resp).toHaveStatusCode(200);
        expect((await findStored('Observation', 'tenant-a')).subject).toEqual(
            enrichedPatientReference('123', 'clientA')
        );
        expect((await findStored('Observation', 'tenant-b')).subject).toEqual(
            enrichedPatientReference('123', 'clientB')
        );
        const overridden = (await findStored('Observation', 'tenant-a-override')).subject;
        expect(overridden._sourceAssigningAuthority).toBe('clientC');
        expect(overridden._uuid).toBe(`Patient/${generateUUIDv5('123|clientC')}`);
    });

    test('a $merge update that adds a reference stores it enriched', async () => {
        const request = await createTestRequest();
        const first = await request
            .post('/4_0_0/Observation/1/$merge')
            .send([observation('client', { id: 'merge-update-1' })])
            .set(getHeaders());
        expect(first.body[0].created).toBe(true);
        await waitForWrites();

        const second = await request
            .post('/4_0_0/Observation/1/$merge')
            .send([
                observation('client', {
                    id: 'merge-update-1',
                    performer: [{ reference: 'Practitioner/456' }]
                })
            ])
            .set(getHeaders());
        expect(second.body[0].updated).toBe(true);
        await waitForWrites();

        const stored = await findStored('Observation', 'merge-update-1');
        expect(stored.performer).toEqual([enrichedReference('Practitioner', '456', 'client')]);
    });

    test('a PUT that changes a reference stores the new reference with a recomputed uuid', async () => {
        const request = await createTestRequest();
        const create = await request
            .put('/4_0_0/Observation/put-update-1')
            .send(observation('client', { id: 'put-update-1', performer: [{ reference: 'Practitioner/old' }] }))
            .set(getHeaders());
        expect(create).toHaveStatusCode(201);
        await waitForWrites();

        const update = await request
            .put('/4_0_0/Observation/put-update-1')
            .send(observation('client', { id: 'put-update-1', performer: [{ reference: 'Practitioner/new' }] }))
            .set(getHeaders());
        expect(update).toHaveStatusCode(200);
        await waitForWrites();

        const stored = await findStored('Observation', 'put-update-1');
        expect(stored.performer).toEqual([enrichedReference('Practitioner', 'new', 'client')]);
    });

    test('writing the same body twice does not create a second version', async () => {
        const request = await createTestRequest();
        const body = observation('client', { id: 'same-body-1', performer: [{ reference: 'Practitioner/456' }] });
        for (let i = 0; i < 2; i++) {
            const resp = await request
                .post('/4_0_0/Observation/1/$merge')
                .send([body])
                .set(getHeaders());
            expect(resp).toHaveStatusCode(200);
            await waitForWrites();
        }

        const stored = await findStored('Observation', 'same-body-1');
        expect(stored.meta.versionId).toBe('1');
    });

    describe('Group members of an extended Group', () => {
        let originalEnableExtendedGroup;

        beforeEach(() => {
            originalEnableExtendedGroup = process.env.ENABLE_EXTENDED_GROUP;
            process.env.ENABLE_EXTENDED_GROUP = '1';
        });

        afterEach(() => {
            if (originalEnableExtendedGroup === undefined) {
                delete process.env.ENABLE_EXTENDED_GROUP;
            } else {
                process.env.ENABLE_EXTENDED_GROUP = originalEnableExtendedGroup;
            }
        });

        test('a member added to an extended Group is stored with its entity reference enriched', async () => {
            const request = await createTestRequest();
            const groupResp = await request
                .post('/4_0_0/Group')
                .send({
                    resourceType: 'Group',
                    type: 'person',
                    actual: true,
                    name: 'synthetic group',
                    meta: observation('client').meta
                })
                .set(getHeaders());
            expect(groupResp).toHaveStatusCode(201);
            await waitForWrites();
            const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
            await db.collection('Group_4_0_0').updateOne({ id: groupResp.body.id }, { $set: { _extended: true } });

            const patchResp = await request
                .patch(`/4_0_0/Group/${groupResp.body.id}`)
                .send([{ op: 'add', path: '/member/-', value: { entity: { reference: 'Patient/member-1' } } }])
                .set(getHeadersJsonPatch());
            expect(patchResp).toHaveStatusCode(200);
            await waitForWrites();

            const members = await db.collection('GroupMember_4_0_0').find({}).toArray();
            expect(members).toHaveLength(1);
            expect(members[0].member.entity).toEqual(enrichedPatientReference('member-1', 'client'));
        });

        test('a member added to an extended Group has the references in its extensions enriched and the uuid extension removed', async () => {
            const request = await createTestRequest();
            const groupResp = await request
                .post('/4_0_0/Group')
                .send({
                    resourceType: 'Group',
                    type: 'person',
                    actual: true,
                    name: 'synthetic group',
                    meta: observation('client').meta
                })
                .set(getHeaders());
            expect(groupResp).toHaveStatusCode(201);
            await waitForWrites();
            const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
            await db.collection('Group_4_0_0').updateOne({ id: groupResp.body.id }, { $set: { _extended: true } });

            const patchResp = await request
                .patch(`/4_0_0/Group/${groupResp.body.id}`)
                .send([
                    {
                        op: 'add',
                        path: '/member/-',
                        value: {
                            entity: {
                                reference: 'Patient/member-1',
                                extension: [{ url: 'https://www.icanbwell.com/uuid', valueString: 'stale' }]
                            },
                            extension: [
                                {
                                    url: 'https://example.test/related',
                                    valueReference: { reference: 'Practitioner/practitioner-1' }
                                }
                            ]
                        }
                    }
                ])
                .set(getHeadersJsonPatch());
            expect(patchResp).toHaveStatusCode(200);
            await waitForWrites();

            const members = await db.collection('GroupMember_4_0_0').find({}).toArray();
            expect(members).toHaveLength(1);
            expect(members[0].member.entity).toEqual(enrichedPatientReference('member-1', 'client'));
            expect(members[0].member.extension[0].valueReference).toEqual(
                enrichedReference('Practitioner', 'practitioner-1', 'client')
            );
        });
    });
});

describe('The authority a reference is enriched with comes from the resource and its stored copy', () => {
    let requestId;
    beforeEach(async () => {
        await commonBeforeEach();
        requestId = mockHttpContext();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    const waitForWrites = async () => {
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId, timeoutInSeconds: 20 });
    };

    const findStored = async (collection, query) => {
        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        return await db.collection(`${collection}_4_0_0`).findOne(query);
    };

    const taglessUpdate = (id, fields = {}) => ({
        resourceType: 'Observation',
        id,
        status: 'amended',
        code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] },
        ...fields
    });

    test('a $merge update by uuid with no security tags takes the authority of the stored resource', async () => {
        const request = await createTestRequest();
        const id = '11111111-1111-4111-8111-111111111111';
        await request
            .post('/4_0_0/Observation/1/$merge')
            .send([observation('client', { id, subject: { reference: 'Patient/123' } })])
            .set(getHeaders());
        await waitForWrites();

        const resp = await request
            .post('/4_0_0/Observation/1/$merge')
            .send([
                taglessUpdate(id, { performer: [{ reference: 'Practitioner/9' }] }),
                observation('client', { id: 'other-new', subject: { reference: 'Patient/123' } })
            ])
            .set(getHeaders());
        await waitForWrites();

        expect(resp).toHaveStatusCode(200);
        expect(resp.body.map((r) => r.updated || r.created)).toEqual([true, true]);
        const stored = await findStored('Observation', { id });
        expect(stored.status).toBe('amended');
        expect(stored.performer[0]).toEqual(enrichedReference('Practitioner', '9', 'client'));
        expect(await findStored('Observation', { id: 'other-new' })).not.toBeNull();
    });

    test('a PUT by uuid with no security tags takes the authority of the stored resource', async () => {
        const request = await createTestRequest();
        const id = '33333333-3333-4333-8333-333333333333';
        await request
            .post('/4_0_0/Observation/1/$merge')
            .send([observation('client', { id, subject: { reference: 'Patient/123' } })])
            .set(getHeaders());
        await waitForWrites();

        const resp = await request
            .put(`/4_0_0/Observation/${id}`)
            .send(
                taglessUpdate(id, {
                    subject: { reference: 'Patient/123' },
                    performer: [{ reference: 'Practitioner/9' }]
                })
            )
            .set(getHeaders());
        await waitForWrites();

        expect(resp.status).toBeLessThan(300);
        const stored = await findStored('Observation', { id });
        expect(stored.performer[0]).toEqual(enrichedReference('Practitioner', '9', 'client'));
    });

    test('a client-sent _sourceAssigningAuthority does not decide the authority of a reference', async () => {
        const request = await createTestRequest();
        const id = '22222222-2222-4222-8222-222222222222';
        const resp = await request
            .post('/4_0_0/Observation/1/$merge')
            .send([
                observation('client', {
                    id,
                    _sourceAssigningAuthority: 'tenantX',
                    subject: { reference: 'Patient/123' }
                })
            ])
            .set(getHeaders());
        await waitForWrites();

        expect(resp).toHaveStatusCode(200);
        const stored = await findStored('Observation', { id });
        expect(stored._sourceAssigningAuthority).toBe('client');
        expect(stored.subject).toEqual(enrichedPatientReference('123', 'client'));
    });

    test.each(['POST', '$merge'])(
        'a %s of a Person whose link names a Patient of another authority stores the link under that authority',
        async (mode) => {
            const request = await createTestRequest();
            const security = (a) => [
                { system: 'https://www.icanbwell.com/access', code: a },
                { system: 'https://www.icanbwell.com/owner', code: a }
            ];
            await request
                .post('/4_0_0/Patient/1/$merge')
                .send([{ resourceType: 'Patient', id: 'pat-x', meta: { source: 'tenantB', security: security('tenantB') } }])
                .set(getHeaders());
            await waitForWrites();

            const person = {
                resourceType: 'Person',
                id: 'person-a',
                meta: { source: 'tenantA', security: security('tenantA') },
                link: [{ target: { reference: 'Patient/pat-x' } }]
            };
            const scope = 'user/*.read user/*.write access/tenantA.* access/tenantB.*';
            const resp = mode === 'POST'
                ? await request.post('/4_0_0/Person').send(person).set(getHeaders(scope))
                : await request.post('/4_0_0/Person/1/$merge').send([person]).set(getHeaders(scope));
            await waitForWrites();

            expect(resp.status).toBeLessThan(300);
            const stored = await findStored('Person', mode === 'POST' ? { _uuid: resp.body.id } : { id: 'person-a' });
            expect(stored.link[0].target._uuid).toBe(`Patient/${generateUUIDv5('pat-x|tenantB')}`);
            expect(stored.link[0].target._sourceAssigningAuthority).toBe('tenantB');
        }
    );
});
