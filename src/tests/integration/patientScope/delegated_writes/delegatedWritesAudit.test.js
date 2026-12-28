const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');

const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getTestContainer,
    parseNdjsonResponse
} = require('../../common');
const deepcopy = require('deepcopy');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const { AuditLogger } = require('../../../../utils/auditLogger');
const {
    CONSENTS,
    PERSON_A_ID,
    ACTOR_REFERENCE,
    ORGANIZATION_ACTOR_REFERENCE,
    CONSENT_FORBIDDEN_TEXT,
    LABEL,
    UNCLASSIFIED,
    DelegatedWritesConfigManager,
    delegatedHeaders,
    delegatedPatchHeaders,
    organizationActorHeaders,
    questionnaireResponse,
    seedAsync,
    readStoredAsync,
    sensitivityCodes,
    waitForRequestAsync,
    ALL_WRITES
} = require('./delegatedWritesCommon');

/**
 * The suite config with delegated writes and access AuditEvents on.
 */
class MockConfigManager extends DelegatedWritesConfigManager {
    get enableDelegatedAccessWrites() {
        return true;
    }

    get enableAccessAuditEvent() {
        return true;
    }
}

const SECURITY_ALERT_CODE = '110113';
const POLL_ATTEMPTS = 20;
const POLL_INTERVAL_MS = 250;

/**
 * Returns the headers of a delegated token whose entitlements name the given Consent.
 * @param {Object} consent
 * @param {boolean} [patch] JSON Patch content type
 * @returns {Object<string, string>}
 */
function headersWithEntitlement(consent, patch = false) {
    const overrides = { entitlements: [`Consent/${consent.id}`] };
    return patch ? delegatedPatchHeaders(overrides) : delegatedHeaders(overrides);
}

/**
 * Returns the AuditEvents whose agents include the delegated actor, polling until at least
 * `minimum` exist (the route's error audit is queued without being awaited).
 * @param {number} minimum
 * @param {string} [actorReference]
 * @returns {Promise<Object[]>}
 */
async function actorAuditEventsAsync(minimum, actorReference = ACTOR_REFERENCE) {
    const container = getTestContainer();
    const collection = (await container.mongoDatabaseManager.getAuditDbAsync()).collection(
        'AuditEvent_4_0_0'
    );
    let events = [];
    for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
        await container.auditLogger.flushAsync();
        events = await collection.find({ 'agent.who.reference': actorReference }).toArray();
        if (events.length >= minimum) {
            return events;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
    return events;
}

/**
 * Asserts the AuditEvent carries the two delegated agents: the grantor patient, not the requestor,
 * and the actor, the requestor, with the given policy.
 * @param {Object} auditEvent
 * @param {string|undefined} policy
 * @param {string} [actorReference]
 */
function expectDelegatedAgents(auditEvent, policy, actorReference = ACTOR_REFERENCE) {
    expect(auditEvent.agent).toHaveLength(2);
    expect(auditEvent.agent[0].who.reference).toBe(`Patient/person.${PERSON_A_ID}`);
    expect(auditEvent.agent[0].requestor).toBe(false);
    expect(auditEvent.agent[1].who.reference).toBe(actorReference);
    expect(auditEvent.agent[1].requestor).toBe(true);
    expect(auditEvent.agent[1].policy).toEqual(policy ? [policy] : undefined);
}

describe('Delegated write AuditEvents, writes flag on', () => {
    let request;
    let hintSpy;

    beforeEach(async () => {
        hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
        await commonBeforeEach();
        request = await createTestRequest((container) => {
            container.register('configManager', () => new MockConfigManager());
            container.register(
                'auditLogger',
                (c) =>
                    new AuditLogger({
                        postRequestProcessor: c.postRequestProcessor,
                        databaseBulkInserter: c.fastDatabaseBulkInserter,
                        preSaveManager: c.preSaveManager,
                        configManager: c.configManager
                    })
            );
            return container;
        });
    });

    afterEach(async () => {
        await commonAfterEach();
        hintSpy.mockRestore();
    });

    test.each([
        ['create', 'C'],
        ['update', 'U'],
        ['patch', 'U'],
        ['merge', 'U']
    ])(
        'an allowed %s writes one AuditEvent with the two delegated agents',
        async (operation, action) => {
            const stored = questionnaireResponse();
            await seedAsync(request, { resources: operation === 'create' ? [] : [stored] });

            const resp = await ALL_WRITES[operation](
                request,
                stored,
                headersWithEntitlement(CONSENTS.write, operation === 'patch')
            );
            await waitForRequestAsync(resp);

            expect(resp.status).toBe(operation === 'create' ? 201 : 200);
            const events = await actorAuditEventsAsync(1);
            expect(events).toHaveLength(1);
            expect(events[0].action).toBe(action);
            expect(events[0].entity.map((entity) => entity.what.reference)).toEqual([
                `QuestionnaireResponse/${operation === 'create' ? resp.body.id : stored.id}`
            ]);
            expectDelegatedAgents(events[0], `Consent/${CONSENTS.write.id}?version=1`);
        }
    );

    test.each([
        [
            'a create the Consent does not grant',
            CONSENTS.questionnaireResponseNoCreate,
            (headers) => ALL_WRITES.create(request, questionnaireResponse(), headers),
            `Consent/${CONSENTS.questionnaireResponseNoCreate.id}?version=1`
        ],
        [
            'a DELETE refused at the gate',
            CONSENTS.write,
            (headers) => request.delete(`/4_0_0/QuestionnaireResponse/${questionnaireResponse().id}`).set(headers),
            `Consent/${CONSENTS.write.id}`
        ]
    ])(
        '%s writes a Security Alert AuditEvent with the two delegated agents',
        async (_name, consent, send, policy) => {
            await seedAsync(request, { consent, resources: [questionnaireResponse()] });

            const resp = await send(headersWithEntitlement(consent));
            await waitForRequestAsync(resp);

            expect(resp.status).toBe(403);
            const events = await actorAuditEventsAsync(1);
            expect(events).toHaveLength(1);
            expect(events[0].type.code).toBe(SECURITY_ALERT_CODE);
            expect(events[0].outcome).toBe('4');
            expectDelegatedAgents(events[0], policy);
        }
    );

    test.each([
        [
            'with a Consent id in its token',
            () => ({ entitlements: [`Consent/${CONSENTS.write.id}`] }),
            () => `Consent/${CONSENTS.write.id}`
        ],
        ['without a Consent id in its token', () => ({}), () => undefined]
    ])(
        'an Organization actor write refused at the gate %s writes a Security Alert AuditEvent with the two delegated agents',
        async (_name, overrides, policy) => {
            // The Consent must name the Organization, or authentication refuses the token first.
            const consent = deepcopy(CONSENTS.write);
            consent.provision.actor.push({
                ...consent.provision.actor[0],
                reference: { reference: ORGANIZATION_ACTOR_REFERENCE }
            });
            await seedAsync(request, { consent, resources: [] });

            const resp = await ALL_WRITES.create(
                request,
                questionnaireResponse(),
                organizationActorHeaders(overrides())
            );
            await waitForRequestAsync(resp);

            expect(resp.status).toBe(403);
            const events = await actorAuditEventsAsync(1, ORGANIZATION_ACTOR_REFERENCE);
            expect(events).toHaveLength(1);
            expect(events[0].type.code).toBe(SECURITY_ALERT_CODE);
            expect(events[0].outcome).toBe('4');
            expectDelegatedAgents(events[0], policy(), ORGANIZATION_ACTOR_REFERENCE);
        }
    );

    test('a $merge writes one error AuditEvent per refused entry', async () => {
        const refusedIds = [
            'd1000000-0000-4000-8000-0000000000a1',
            'd1000000-0000-4000-8000-0000000000a3'
        ];
        const refused = refusedIds.map((id) => questionnaireResponse({ id, labels: [LABEL.HIVST] }));
        const allowed = questionnaireResponse({ id: 'd1000000-0000-4000-8000-0000000000a2' });
        await seedAsync(request, { resources: refused });

        const resp = await request
            .post('/4_0_0/QuestionnaireResponse/$merge')
            .send([...refused.map((r) => ({ ...r, status: 'amended' })), allowed])
            .set(headersWithEntitlement(CONSENTS.write));
        await waitForRequestAsync(resp);

        expect(resp.status).toBe(200);
        const events = await actorAuditEventsAsync(3);
        const errors = events.filter((e) => e.type.code === SECURITY_ALERT_CODE);
        expect(errors.map((e) => e.outcomeDesc).sort()).toEqual(
            refusedIds.map((id) => `QuestionnaireResponse/${id}: Forbidden`).sort()
        );
        errors.forEach((e) => expectDelegatedAgents(e, `Consent/${CONSENTS.write.id}?version=1`));
        const created = events.filter((e) => e.action === 'C');
        expect(created).toHaveLength(1);
        expect(created[0].entity.map((entity) => entity.what.reference)).toEqual([
            `QuestionnaireResponse/${allowed.id}`
        ]);
        expect(events).toHaveLength(3);
    });

    test('a streaming NDJSON $merge saves the allowed line with unclassified and reports the refused line with an error AuditEvent', async () => {
        const refused = questionnaireResponse({
            id: 'd1000000-0000-4000-8000-0000000000a1',
            labels: [LABEL.HIVST]
        });
        const allowed = questionnaireResponse({
            id: 'd1000000-0000-4000-8000-0000000000a2',
            labels: [LABEL.MAMMO]
        });
        await seedAsync(request, { resources: [refused] });
        const refusedBefore = await readStoredAsync('QuestionnaireResponse', refused.id);
        const ndjson = [{ ...refused, status: 'amended' }, allowed]
            .map((resource) => JSON.stringify(resource))
            .join('\n');

        const resp = await request
            .post('/4_0_0/QuestionnaireResponse/$merge')
            .send(ndjson)
            .set({
                ...headersWithEntitlement(CONSENTS.write),
                'Content-Type': 'application/fhir+ndjson',
                Accept: 'application/fhir+ndjson'
            });
        await waitForRequestAsync(resp);

        expect(resp.status).toBe(200);
        const lines = parseNdjsonResponse(resp);
        expect(lines).toHaveLength(2);
        const byId = Object.fromEntries(lines.map((line) => [line.id, line]));
        expect(byId[refused.id].created).toBe(false);
        expect(byId[refused.id].updated).toBe(false);
        expect(byId[refused.id].operationOutcome.issue[0].code).toBe('forbidden');
        expect(byId[refused.id].operationOutcome.issue[0].details.text).toBe(
            CONSENT_FORBIDDEN_TEXT
        );
        expect(byId[allowed.id].created).toBe(true);
        expect(byId[allowed.id].operationOutcome).toBeUndefined();
        expect(await readStoredAsync('QuestionnaireResponse', refused.id)).toEqual(refusedBefore);
        expect(sensitivityCodes(await readStoredAsync('QuestionnaireResponse', allowed.id))).toEqual([
            UNCLASSIFIED
        ]);
        const events = await actorAuditEventsAsync(2);
        const errors = events.filter((e) => e.type.code === SECURITY_ALERT_CODE);
        expect(errors.map((e) => e.outcomeDesc)).toEqual([`QuestionnaireResponse/${refused.id}: Forbidden`]);
        expectDelegatedAgents(errors[0], `Consent/${CONSENTS.write.id}?version=1`);
        const created = events.filter((e) => e.action === 'C');
        expect(created.map((e) => e.entity.map((entity) => entity.what.reference))).toEqual([
            [`QuestionnaireResponse/${allowed.id}`]
        ]);
        expect(events).toHaveLength(2);
    });
});
