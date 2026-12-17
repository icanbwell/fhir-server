process.env.ENABLE_BULK_IMPORT = '1';

const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getCustomGraphQLHeaders
} = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const metrics = require('../../../../utils/metrics');
const {
    CONSENTS,
    PATIENT_A_ID,
    PATIENT_B_ID,
    CONSENT_FORBIDDEN_TEXT,
    LABEL,
    UNCLASSIFIED,
    DelegatedWritesConfigManager,
    delegatedPayload,
    consentHeaders,
    delegatedHeaders,
    delegatedPatchHeaders,
    organizationActorHeaders,
    questionnaireResponse,
    composition,
    condition,
    seedAsync,
    readStoredAsync,
    countStoredAsync,
    expectForbidden,
    UPDATE_WRITES,
    ALL_WRITES,
    writeOutcome
} = require('./delegatedWritesCommon');

/**
 * The suite config with delegated writes on.
 */
class MockConfigManager extends DelegatedWritesConfigManager {
    get enableDelegatedAccessWrites() {
        return true;
    }
}

const GRAPH_DEFINITION = {
    resourceType: 'GraphDefinition',
    id: 'synthetic-graph',
    name: 'synthetic_graph',
    status: 'active',
    start: 'Patient',
    link: [{ target: [{ type: 'QuestionnaireResponse', params: 'subject={ref}' }] }]
};

const PATIENT_SCOPE_WRITE_TEXT =
    'The current patient scope and person id in the JWT token do not allow writing the QuestionnaireResponse resource.';

const COMPOSITION_WRITES = Object.freeze({
    ...UPDATE_WRITES,
    'merge with smartMerge=false': (request, resource, headers = delegatedHeaders()) =>
        request
            .post(`/4_0_0/${resource.resourceType}/$merge?smartMerge=false`)
            .send({ ...resource, status: 'amended' })
            .set(headers)
});

/**
 * Returns an QuestionnaireResponse stored with no subject at all, which no patient scope can reach.
 * @returns {Object}
 */
function subjectlessQuestionnaireResponse() {
    const resource = questionnaireResponse({ id: 'd1000000-0000-4000-8000-0000000000c1' });
    delete resource.subject;
    return resource;
}

/**
 * The writes that add the given subject to a stored resource that has none. The patch adds the
 * whole element, since a replace of a path that is not there is not a patch a server applies.
 */
const ADD_SUBJECT_WRITES = Object.freeze({
    update: (request, resource, reference) =>
        request
            .put(`/4_0_0/QuestionnaireResponse/${resource.id}`)
            .send({ ...resource, subject: { reference } })
            .set(delegatedHeaders()),
    patch: (request, resource, reference) =>
        request
            .patch(`/4_0_0/QuestionnaireResponse/${resource.id}`)
            .send([{ op: 'add', path: '/subject', value: { reference } }])
            .set(delegatedPatchHeaders()),
    merge: (request, resource, reference) =>
        request
            .post('/4_0_0/QuestionnaireResponse/$merge')
            .send({ ...resource, subject: { reference } })
            .set(delegatedHeaders())
});

/**
 * Returns the questionnaireResponse of grantor B, a Patient the delegate for grantor A has no access to.
 * @returns {Object}
 */
function grantorBQuestionnaireResponse(labels = []) {
    const resource = questionnaireResponse({ id: 'd1000000-0000-4000-8000-0000000000b1', labels });
    resource.subject = { reference: `Patient/${PATIENT_B_ID}` };
    return resource;
}

describe('Delegated writes, writes flag on', () => {
    let request;
    let hintSpy;

    beforeEach(async () => {
        hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
        await commonBeforeEach();
        request = await createTestRequest((c) => {
            c.register('configManager', () => new MockConfigManager());
            return c;
        });
    });

    afterEach(async () => {
        await commonAfterEach();
        hintSpy.mockRestore();
    });

    describe('Operation gate', () => {
        test.each([
            [
                'DELETE on a resource',
                (stored) =>
                    request.delete(`/4_0_0/QuestionnaireResponse/${stored.id}`).set(delegatedHeaders()),
                'User does not have access to REMOVE method'
            ],
            [
                'DELETE ...$graph',
                () =>
                    request
                        .delete(`/4_0_0/Patient/${PATIENT_A_ID}/$graph`)
                        .send(GRAPH_DEFINITION)
                        .set(delegatedHeaders()),
                'User does not have access to GRAPH method'
            ],
            [
                'history of a resource',
                (stored) =>
                    request.get(`/4_0_0/QuestionnaireResponse/${stored.id}/_history`).set(delegatedHeaders()),
                'User does not have access to HISTORYBYID method'
            ],
            [
                'history of a type',
                () => request.get('/4_0_0/QuestionnaireResponse/_history').set(delegatedHeaders()),
                'User does not have access to HISTORY method'
            ],
            [
                '$import',
                () => request.post('/4_0_0/$import').send({}).set(delegatedHeaders()),
                'User does not have access to IMPORT method'
            ]
        ])('%s returns 403 and leaves the stored resource in place', async (_name, send, text) => {
            const stored = questionnaireResponse();
            await seedAsync(request, { resources: [stored] });

            const resp = await send(stored);

            expectForbidden(resp, text);
            expect(await readStoredAsync('QuestionnaireResponse', stored.id)).not.toBeNull();
        });

        test('a GraphQL mutation is refused', async () => {
            await seedAsync(request);

            const resp = await request
                .post('/$graphql')
                .send({
                    operationName: null,
                    variables: {},
                    query: `mutation { updateGeneralPractitioner(patientId: "${PATIENT_A_ID}", practitionerId: "synthetic-practitioner", remove: false) { id } }`
                })
                .set(getCustomGraphQLHeaders(delegatedPayload()));

            expect(resp.body.errors[0].message).toContain(
                'User does not have access to MUTATION method'
            );
            expect(resp.body.data?.updateGeneralPractitioner ?? null).toBeNull();
        });

        test.each(Object.keys(ALL_WRITES))(
            'an Organization actor token is refused %s with 403',
            async (operation) => {
                const stored = questionnaireResponse();
                await seedAsync(request, { resources: operation === 'create' ? [] : [stored] });
                const headers =
                    operation === 'patch'
                        ? {
                              ...organizationActorHeaders(),
                              'Content-Type': 'application/json-patch+json'
                          }
                        : organizationActorHeaders();

                const resp = await ALL_WRITES[operation](request, stored, headers);

                expectForbidden(
                    resp,
                    `User does not have access to ${operation.toUpperCase()} method`
                );
                if (operation !== 'create') {
                    expect((await readStoredAsync('QuestionnaireResponse', stored.id)).status).toBe('completed');
                }
            }
        );
    });

    describe('Scope letters', () => {
        test('a create the scope does not grant c for is refused even when the Consent does', async () => {
            await seedAsync(request);

            const resp = await request
                .post('/4_0_0/QuestionnaireResponse')
                .send(questionnaireResponse())
                .set(delegatedHeaders({ scope: 'patient/QuestionnaireResponse.rus access/*.cruds' }));

            expect(resp.status).toBe(403);
            expect(resp.body.issue[0].code).toBe('forbidden');
            expect(resp.body.issue[0].details.text).not.toBe(CONSENT_FORBIDDEN_TEXT);
        });
    });

    describe('Consent letters', () => {
        test('create with the Consent granting c for QuestionnaireResponse returns 201', async () => {
            await seedAsync(request);
            const resource = questionnaireResponse();

            const resp = await ALL_WRITES.create(request, resource);

            expect(resp.status).toBe(201);
            expect(await readStoredAsync('QuestionnaireResponse', resp.body.id)).not.toBeNull();
        });

        test.each(Object.keys(UPDATE_WRITES))(
            '%s with the Consent granting u for QuestionnaireResponse succeeds',
            async (operation) => {
                const stored = questionnaireResponse();
                await seedAsync(request, { resources: [stored] });

                const resp = await UPDATE_WRITES[operation](request, stored);

                expect(writeOutcome(operation, resp)).toEqual({ status: 200, text: undefined });
                expect((await readStoredAsync('QuestionnaireResponse', stored.id)).status).toBe('amended');
            }
        );

        test('create without c for QuestionnaireResponse in the Consent returns 403', async () => {
            await seedAsync(request, { consent: CONSENTS.questionnaireResponseNoCreate });
            const resource = questionnaireResponse();

            const resp = await ALL_WRITES.create(
                request,
                resource,
                consentHeaders(CONSENTS.questionnaireResponseNoCreate, 'create')
            );

            expectForbidden(resp, CONSENT_FORBIDDEN_TEXT);
            expect(await countStoredAsync('QuestionnaireResponse')).toBe(0);
        });

        test.each(Object.keys(UPDATE_WRITES))(
            '%s without u for QuestionnaireResponse in the Consent returns 403',
            async (operation) => {
                const stored = questionnaireResponse();
                await seedAsync(request, {
                    consent: CONSENTS.questionnaireResponseNoUpdate,
                    resources: [stored]
                });

                const resp = await UPDATE_WRITES[operation](
                    request,
                    stored,
                    consentHeaders(CONSENTS.questionnaireResponseNoUpdate, operation)
                );

                expect(writeOutcome(operation, resp)).toEqual({
                    status: 403,
                    text: CONSENT_FORBIDDEN_TEXT
                });
                expect((await readStoredAsync('QuestionnaireResponse', stored.id)).status).toBe('completed');
            }
        );

        test.each(Object.keys(ALL_WRITES))(
            '%s of a type the Consent does not list returns 403',
            async (operation) => {
                const resource = condition();
                await seedAsync(request, { resources: operation === 'create' ? [] : [resource] });
                const send = ALL_WRITES[operation];

                const resp =
                    operation === 'patch'
                        ? await request
                              .patch(`/4_0_0/Condition/${resource.id}`)
                              .send([
                                  { op: 'add', path: '/note', value: [{ text: 'synthetic note' }] }
                              ])
                              .set(delegatedPatchHeaders())
                        : await send(request, { ...resource, status: undefined });

                expect(writeOutcome(operation, resp)).toEqual({
                    status: 403,
                    text: CONSENT_FORBIDDEN_TEXT
                });
            }
        );

        test.each(Object.keys(COMPOSITION_WRITES))(
            'Composition %s is refused even with u for Composition in the Consent',
            async (operation) => {
                const stored = composition();
                await seedAsync(request, { resources: [stored] });

                const resp = await COMPOSITION_WRITES[operation](request, stored);

                expect(writeOutcome(operation.split(' ')[0], resp)).toEqual({
                    status: 403,
                    text: CONSENT_FORBIDDEN_TEXT
                });
                expect((await readStoredAsync('Composition', stored.id)).status).toBe('final');
            }
        );

        test.each(Object.keys(COMPOSITION_WRITES))(
            'Composition %s is refused without u for Composition in the Consent',
            async (operation) => {
                const stored = composition();
                await seedAsync(request, {
                    consent: CONSENTS.compositionReadOnly,
                    resources: [stored]
                });

                const resp = await COMPOSITION_WRITES[operation](
                    request,
                    stored,
                    consentHeaders(CONSENTS.compositionReadOnly, operation.split(' ')[0])
                );

                expect(writeOutcome(operation.split(' ')[0], resp)).toEqual({
                    status: 403,
                    text: CONSENT_FORBIDDEN_TEXT
                });
                expect((await readStoredAsync('Composition', stored.id)).status).toBe('final');
            }
        );

        test('a Composition is still read by the delegate', async () => {
            const stored = composition();
            await seedAsync(request, { resources: [stored] });

            const resp = await request
                .get(`/4_0_0/Composition/${stored.id}`)
                .set(delegatedHeaders());

            expect(resp.status).toBe(200);
            expect(resp.body.id).toBe(stored.id);
        });
    });

    describe('Consent state', () => {
        const states = [
            ['no Consent', null],
            ['an inactive Consent', CONSENTS.inactive],
            ['an expired Consent', CONSENTS.expired],
            ['a Consent for another patient', CONSENTS.wrongPatient],
            ['a Consent for another actor', CONSENTS.wrongActor]
        ];
        const cases = states.flatMap(([name, consent]) =>
            Object.keys(ALL_WRITES).map((operation) => [operation, name, consent])
        );

        test.each(cases)('%s with %s returns 403', async (operation, _name, consent) => {
            const stored = questionnaireResponse();
            await seedAsync(request, {
                consent,
                resources: operation === 'create' ? [] : [stored]
            });

            // With no Consent stored, the token names one that is not found, so login refuses the
            // whole request, $merge included, before the operation runs.
            const resp = await ALL_WRITES[operation](
                request,
                stored,
                consent ? consentHeaders(consent, operation) : undefined
            );
            const outcome = consent
                ? writeOutcome(operation, resp)
                : { status: resp.status, text: resp.body?.issue?.[0]?.details?.text };

            expect(outcome).toEqual({
                status: 403,
                text: CONSENT_FORBIDDEN_TEXT
            });
            if (operation === 'create') {
                expect(await countStoredAsync('QuestionnaireResponse')).toBe(0);
            } else {
                expect((await readStoredAsync('QuestionnaireResponse', stored.id)).status).toBe('completed');
            }
        });

        describe('recorded reason', () => {
            let addSpy;

            beforeEach(() => {
                addSpy = jest.spyOn(metrics.delegatedAccessDecisionCounter, 'add');
            });

            afterEach(() => {
                addSpy.mockRestore();
            });

            const refuseCalls = () =>
                addSpy.mock.calls.filter(([, labels]) => labels.decision === 'refuse');

            test.each(states.filter(([, consent]) => consent))(
                'a create with %s is counted once as no_consent',
                async (_name, consent) => {
                    await seedAsync(request, { consent });
                    addSpy.mockClear();

                    const resp = await ALL_WRITES.create(
                        request,
                        questionnaireResponse(),
                        consentHeaders(consent, 'create')
                    );

                    expectForbidden(resp, CONSENT_FORBIDDEN_TEXT);
                    expect(refuseCalls()).toEqual([
                        [
                            1,
                            {
                                decision: 'refuse',
                                reason: 'no_consent',
                                resource_type: 'QuestionnaireResponse',
                                operation: 'write'
                            }
                        ]
                    ]);
                }
            );

            test('a create refused at login because its Consent is not found is not counted', async () => {
                await seedAsync(request, { consent: null });
                addSpy.mockClear();

                const resp = await ALL_WRITES.create(request, questionnaireResponse());

                expectForbidden(resp, CONSENT_FORBIDDEN_TEXT);
                expect(refuseCalls()).toEqual([]);
            });
        });

        test.todo('a token whose entitlements name a deleted Consent id is refused with 403');

        test.todo(
            'a token whose entitlements carry only a purpose code and no Consent id is refused with 403'
        );
    });

    describe('Tenancy', () => {
        test.each([
            ['create', 403, 'refused by the patient scope', 'forbidden'],
            ['update', 403, 'refused by the patient scope', 'forbidden'],
            ['patch', 404, 'not found under the caller patient scope, like a patient token', 'not-found'],
            ['merge', 403, 'refused by the patient scope', 'forbidden']
        ])(
            '%s of a resource of another grantor returns %s (%s) and leaves it unchanged',
            async (operation, expectedStatus, _reason, expectedCode) => {
                const stored = grantorBQuestionnaireResponse();
                await seedAsync(request, { resources: [stored] });
                const before = await readStoredAsync('QuestionnaireResponse', stored.id);

                const resp = await ALL_WRITES[operation](request, stored);

                const outcome = writeOutcome(operation, resp);
                expect(outcome.status).toBe(expectedStatus);
                if (operation !== 'merge') {
                    expect(resp.body.resourceType).toBe('OperationOutcome');
                    expect(resp.body.issue[0].code).toBe(expectedCode);
                }
                if (operation === 'patch') {
                    expect(outcome.text).not.toBe(CONSENT_FORBIDDEN_TEXT);
                } else {
                    expect(outcome.text).toBe(PATIENT_SCOPE_WRITE_TEXT);
                }
                expect(await countStoredAsync('QuestionnaireResponse')).toBe(1);
                const saved = await readStoredAsync('QuestionnaireResponse', stored.id);
                expect(saved.meta.versionId).toBe(before.meta.versionId);
                expect(saved).toEqual(before);
            }
        );

        test.each([
            ['update', 'a denied label', [LABEL.HIVST]],
            ['update', 'the unclassified label', [UNCLASSIFIED]],
            ['merge', 'a denied label', [LABEL.HIVST]],
            ['merge', 'the unclassified label', [UNCLASSIFIED]]
        ])(
            '%s of a resource of another grantor carrying %s returns the access refusal, not the delegated Consent refusal',
            async (operation, _name, labels) => {
                const stored = grantorBQuestionnaireResponse(labels);
                await seedAsync(request, { resources: [stored] });
                const before = await readStoredAsync('QuestionnaireResponse', stored.id);

                const resp = await UPDATE_WRITES[operation](request, stored);

                expect(writeOutcome(operation, resp)).toEqual({
                    status: 403,
                    text: PATIENT_SCOPE_WRITE_TEXT
                });
                expect(await readStoredAsync('QuestionnaireResponse', stored.id)).toEqual(before);
            }
        );

        test.each(['update', 'merge'])(
            '%s of a resource of another grantor re-pointed at grantor A returns 403 and leaves it unchanged',
            async (operation) => {
                const stored = grantorBQuestionnaireResponse();
                await seedAsync(request, { resources: [stored] });
                const before = await readStoredAsync('QuestionnaireResponse', stored.id);
                const repointed = { ...stored, subject: { reference: `Patient/${PATIENT_A_ID}` } };

                const resp = await UPDATE_WRITES[operation](request, repointed);

                expect(writeOutcome(operation, resp)).toEqual({
                    status: 403,
                    text: PATIENT_SCOPE_WRITE_TEXT
                });
                const saved = await readStoredAsync('QuestionnaireResponse', stored.id);
                expect(saved.meta.versionId).toBe(before.meta.versionId);
                expect(saved).toEqual(before);
            }
        );
    });

    describe('A stored resource that names no patient', () => {
        test.each([
            ['update', 403, 'forbidden'],
            ['patch', 404, 'not-found'],
            ['merge', 403, 'forbidden']
        ])(
            '%s that adds a patient to it returns %s and leaves it unchanged',
            async (operation, expectedStatus, expectedCode) => {
                const stored = subjectlessQuestionnaireResponse();
                await seedAsync(request, { resources: [stored] });
                const before = await readStoredAsync('QuestionnaireResponse', stored.id);

                const resp = await ADD_SUBJECT_WRITES[operation](
                    request,
                    stored,
                    `Patient/${PATIENT_A_ID}`
                );

                const outcome = writeOutcome(operation, resp);
                expect(outcome.status).toBe(expectedStatus);
                if (operation !== 'merge') {
                    expect(resp.body.issue[0].code).toBe(expectedCode);
                }
                if (operation !== 'patch') {
                    expect(outcome.text).toBe(PATIENT_SCOPE_WRITE_TEXT);
                }
                const saved = await readStoredAsync('QuestionnaireResponse', stored.id);
                expect(saved.subject).toBeUndefined();
                expect(saved.meta.versionId).toBe(before.meta.versionId);
                expect(saved).toEqual(before);
            }
        );
    });

    describe('Batch', () => {
        test('a $merge with one refused and one allowed entry returns 200 with a per-entry outcome', async () => {
            const refused = questionnaireResponse({
                id: 'd1000000-0000-4000-8000-0000000000a1',
                labels: [LABEL.HIVST]
            });
            const allowed = questionnaireResponse({ id: 'd1000000-0000-4000-8000-0000000000a2' });
            await seedAsync(request, { resources: [refused] });

            const resp = await request
                .post('/4_0_0/QuestionnaireResponse/$merge')
                .send([{ ...refused, status: 'amended' }, allowed])
                .set(delegatedHeaders());

            expect(resp.status).toBe(200);
            const byId = Object.fromEntries(resp.body.map((entry) => [entry.id, entry]));
            expect(byId[refused.id].operationOutcome.issue[0].code).toBe('forbidden');
            expect(byId[refused.id].operationOutcome.issue[0].details.text).toBe(
                CONSENT_FORBIDDEN_TEXT
            );
            expect(byId[allowed.id].created).toBe(true);
            expect(byId[allowed.id].operationOutcome).toBeUndefined();
            expect((await readStoredAsync('QuestionnaireResponse', refused.id)).status).toBe('completed');
            expect(await readStoredAsync('QuestionnaireResponse', allowed.id)).not.toBeNull();
        });
    });

    describe('Decision metric', () => {
        let addSpy;

        beforeEach(() => {
            addSpy = jest.spyOn(metrics.delegatedAccessDecisionCounter, 'add');
        });

        afterEach(() => {
            addSpy.mockRestore();
        });

        const refusals = () =>
            addSpy.mock.calls.filter(([, labels]) => labels.decision === 'refuse');

        test.each([
            [
                'a create the Consent does not grant',
                CONSENTS.questionnaireResponseNoCreate,
                () =>
                    ALL_WRITES.create(
                        request,
                        questionnaireResponse(),
                        consentHeaders(CONSENTS.questionnaireResponseNoCreate, 'create')
                    ),
                'resource_type_not_permitted'
            ],
            [
                'an update onto a denied stored label',
                CONSENTS.write,
                (stored) => UPDATE_WRITES.update(request, stored),
                'sensitive_label_denied'
            ],
            [
                'a DELETE',
                CONSENTS.write,
                (stored) =>
                    request.delete(`/4_0_0/QuestionnaireResponse/${stored.id}`).set(delegatedHeaders()),
                'operation_not_allowed'
            ],
            [
                'an Organization actor create',
                CONSENTS.write,
                () => ALL_WRITES.create(request, questionnaireResponse(), organizationActorHeaders()),
                'organization_actor_write'
            ]
        ])(
            '%s is counted once as a refusal with its reason',
            async (_name, consent, send, reason) => {
                const stored = questionnaireResponse({
                    id: 'd1000000-0000-4000-8000-0000000000c1',
                    labels: [LABEL.HIVST]
                });
                await seedAsync(request, { consent, resources: [stored] });
                addSpy.mockClear();

                const resp = await send(stored);

                expect(resp.status).toBe(403);
                expect(refusals()).toEqual([
                    [
                        1,
                        {
                            decision: 'refuse',
                            reason,
                            resource_type: 'QuestionnaireResponse',
                            operation: 'write'
                        }
                    ]
                ]);
            }
        );

        test('a delegated read is counted as an allowed read', async () => {
            const stored = questionnaireResponse();
            await seedAsync(request, { resources: [stored] });
            addSpy.mockClear();

            const resp = await request
                .get(`/4_0_0/QuestionnaireResponse/${stored.id}`)
                .set(delegatedHeaders());

            expect(resp.status).toBe(200);
            expect(addSpy).toHaveBeenCalledWith(1, {
                decision: 'allow',
                reason: 'none',
                resource_type: 'QuestionnaireResponse',
                operation: 'read'
            });
            expect(refusals()).toEqual([]);
        });
    });
});
