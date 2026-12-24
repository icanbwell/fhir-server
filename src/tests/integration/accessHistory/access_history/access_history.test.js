// test file
const person1Resource = require('./fixtures/Person/person1.json');
const patient1Resource = require('./fixtures/Patient/patient1.json');
const observation1Resource = require('./fixtures/Observation/observation1.json');
const activeConsentResource = require('./fixtures/Consent/activeConsent.json');
const org1Resource = require('./fixtures/Organization/org1.json');
const accessorPersonWithOrgResource = require('./fixtures/Person/accessorPersonWithOrg.json');
const practitioner1Resource = require('./fixtures/Practitioner/practitioner1.json');

const expectedEmptyParameters = require('./fixtures/expected/expected_empty_parameters.json');
const expectedSingleAccessor = require('./fixtures/expected/expected_single_accessor.json');
const expectedResourceTypeBreakdown = require('./fixtures/expected/expected_resource_type_breakdown.json');
const expectedMultipleAccessors = require('./fixtures/expected/expected_multiple_accessors.json');
const expectedAggregatedCounts = require('./fixtures/expected/expected_aggregated_counts.json');
const expectedPurposeOfEvent = require('./fixtures/expected/expected_purpose_of_event.json');
const expectedE2ePatientRead = require('./fixtures/expected/expected_e2e_patient_read.json');
const expectedDelegatedUserAccess = require('./fixtures/expected/expected_delegated_user_access.json');
const expectedClickhouseNotEnabled = require('./fixtures/expected/expected_clickhouse_not_enabled.json');

const {
    commonBeforeEach,
    commonAfterEach,
    createCallerPersonsAsync,
    getHeaders,
    createTestRequest,
    getHeadersWithCustomPayload,
    getTestContainer
} = require('../../common');
const { describe, beforeAll, beforeEach, afterAll, afterEach, test, expect, jest } = require('@jest/globals');
const deepcopy = require('deepcopy');
const {
    setupAccessHistoryTests,
    teardownAccessHistoryTests,
    cleanupBetweenTests,
    insertAuditEvents,
    getClickHouseManager
} = require('../../clickhouseOnly/accessHistory/accessHistoryTestSetup');
const { AccessHistoryClickHouseRepository } = require('../../../../dataLayer/repositories/accessHistoryClickHouseRepository');
const { ConfigManager } = require('../../../../utils/configManager');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const { DelegatedAccessRulesManager } = require('../../../../utils/delegatedAccessRulesManager');

class TestAccessHistoryConfigManager extends ConfigManager {
    get enableAccessAuditEvent() {
        return true;
    }

    get enableClickHouse() {
        return true;
    }

    get clickHouseOnlyResources() {
        return ['AuditEvent'];
    }

    get enableDelegatedAccessDetection() {
        return true;
    }
}

function toClickHouseDateTime(date) {
    return date.toISOString().replace('T', ' ').replace('Z', '');
}

function daysAgo(days) {
    const d = new Date();
    d.setDate(d.getDate() - days);
    return toClickHouseDateTime(d);
}

/**
 * Returns only the `accessor` parameters, skipping the top-level `summary` block.
 */
function getAccessors(body) {
    return body.parameter.filter((p) => p.name === 'accessor');
}

/**
 * Copies the dynamic `generatedAt` timestamp from the actual response into the
 * expected fixture so the summary block can be asserted with an exact match.
 */
function summarizeAccessors(body) {
    return getAccessors(body).map((accessor) => ({
        reference: accessor.part.find((p) => p.name === 'reference').valueReference.reference,
        display: accessor.part.find((p) => p.name === 'reference').valueReference.display,
        totalCount: accessor.part.find((p) => p.name === 'totalCount').valueInteger,
        resourceTypes: Object.fromEntries(
            accessor.part
                .filter((p) => p.name === 'resourceType')
                .map((p) => [
                    p.part.find((q) => q.name === 'type').valueCode,
                    p.part.find((q) => q.name === 'count').valueInteger
                ])
        )
    }));
}

function syncGeneratedAt(expected, respBody) {
    const expectedSummary = expected.parameter.find((p) => p.name === 'summary');
    const respSummary = respBody.parameter.find((p) => p.name === 'summary');
    if (expectedSummary && respSummary) {
        expectedSummary.part.find((p) => p.name === 'generatedAt').valueDateTime =
            respSummary.part.find((p) => p.name === 'generatedAt').valueDateTime;
    }
}

describe('Person $access-history Tests', () => {
    let clickHouseRepository;
    let clickHouseManager;
    let sharedRequest;
    const cursorHintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();

    beforeAll(async () => {
        await setupAccessHistoryTests();
        clickHouseManager = getClickHouseManager();
        clickHouseRepository = new AccessHistoryClickHouseRepository({
            clickHouseClientManager: clickHouseManager
        });

        const { AuditLogger } = require('../../../../utils/auditLogger');
        sharedRequest = await createTestRequest((c) => {
            c.register('configManager', () => new TestAccessHistoryConfigManager());
            c.register('accessHistoryClickHouseRepository', () => clickHouseRepository);
            c.register('auditLogger', (cont) => new AuditLogger({
                postRequestProcessor: cont.postRequestProcessor,
                databaseBulkInserter: cont.fastDatabaseBulkInserter,
                preSaveManager: cont.preSaveManager,
                configManager: cont.configManager
            }));
            return c;
        });
    }, 90000);

    beforeEach(async () => {
        await commonBeforeEach();
        await cleanupBetweenTests();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    afterAll(async () => {
        cursorHintSpy.mockRestore();
        await teardownAccessHistoryTests();
    }, 30000);

    test('$access-history returns empty parameters when person has no linked patients', async () => {
        const request = sharedRequest;

        const personNoLinks = {
            ...person1Resource,
            id: 'personNoLinks',
            link: []
        };

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(personNoLinks)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const expected = deepcopy(expectedEmptyParameters);
        syncGeneratedAt(expected, resp.body);
        expect(resp).toHaveResponse(expected);
    });

    test('$access-history includes a summary block with generatedAt and windowDays', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const summary = resp.body.parameter.find((p) => p.name === 'summary');
        expect(summary).toBeDefined();

        const generatedAt = summary.part.find((p) => p.name === 'generatedAt').valueDateTime;
        const windowDays = summary.part.find((p) => p.name === 'windowDays').valueInteger;

        expect(windowDays).toBe(90);
        // generatedAt must be a valid ISO-8601 timestamp
        expect(Number.isNaN(Date.parse(generatedAt))).toBe(false);
    });

    test('$access-history returns empty parameters when no access records exist', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const expected = deepcopy(expectedEmptyParameters);
        syncGeneratedAt(expected, resp.body);
        expect(resp).toHaveResponse(expected);
    });

    test('$access-history return 404 response for Person not accessible via given scope', async () => {
        const request = sharedRequest;

        // create person with access tag healthsystem1
        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const patientUuid = resp.body.uuid;

        const accessorRef = 'Practitioner/dr-reader-uuid';
        const entityRef = `Patient/${patientUuid}`;
        await insertAuditEvents([{
            id: 'ae-1',
            _uuid: 'ae-uuid-1',
            recorded: daysAgo(0),
            action: 'R',
            agent_who: [accessorRef],
            agent_altid: [],
            entity_what: [entityRef],
            agent_requestor_who: accessorRef
        }]);

        // request with access tag healthsystem2
        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders("user/*.* access/healthsystem2.*"));

        expect(resp.status).toBe(404);
        expect(resp).toHaveResponse({
            issue: [
                {
                    code: 'not-found',
                    details: {
                        text: 'Person with id 5f3ca115-8630-5e55-a97d-4d6ee26c0adc not found'
                    },
                    severity: 'error'
                }
            ],
            resourceType: 'OperationOutcome'
        });
    });

    test('$access-history returns accessor details after a resource is read', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const patientUuid = resp.body.uuid;

        const accessorRef = 'Practitioner/dr-reader-uuid';
        const entityRef = `Patient/${patientUuid}`;
        await insertAuditEvents([{
            id: 'ae-1',
            _uuid: 'ae-uuid-1',
            recorded: daysAgo(0),
            action: 'R',
            agent_who: [accessorRef],
            agent_altid: [],
            entity_what: [entityRef],
            agent_requestor_who: accessorRef
        }]);

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const expected = deepcopy(expectedSingleAccessor);
        getAccessors(expected)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime =
            getAccessors(resp.body)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime;
        syncGeneratedAt(expected, resp.body);
        expect(resp).toHaveResponse(expected);
    });

    test('$access-history end-to-end: patient-scoped read populates access history via MV', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const patientUuid = resp.body.uuid;

        // Read with a patient-scoped token — this sets isUser=true, populating agent_requestor_who.
        resp = await request
            .get(`/4_0_0/Patient/${patientUuid}`)
            .set(
                getHeadersWithCustomPayload({
                    scope: 'patient/*.read user/*.read access/*.*',
                    username: 'e2e-user',
                    client_id: 'client',
                    clientFhirPersonId: personUuid,
                    clientFhirPatientId: patientUuid,
                    bwellFhirPersonId: personUuid,
                    bwellFhirPatientId: patientUuid,
                    token_use: 'access'
                })
            );
        expect(resp.status).toBe(200);

        // Flush audit events through the pipeline into ClickHouse
        const container = getTestContainer();
        const postRequestProcessor = container.postRequestProcessor;
        await postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 10 });
        const auditLogger = container.auditLogger;
        await auditLogger.flushAsync();

        // Query access history
        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const expected = deepcopy(expectedE2ePatientRead);
        const accessorRefValue = `Patient/person.${personUuid}`;
        const respRefPart = getAccessors(resp.body)[0].part.find((p) => p.name === 'reference');
        getAccessors(expected)[0].part.find((p) => p.name === 'reference').valueReference.reference = accessorRefValue;
        getAccessors(expected)[0].part.find((p) => p.name === 'reference').valueReference.display = respRefPart.valueReference.display;
        getAccessors(expected)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime =
            getAccessors(resp.body)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime;
        syncGeneratedAt(expected, resp.body);
        expect(resp).toHaveResponse(expected);
    });

    test('$access-history end-to-end: delegated user read appears in access history', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const patientUuid = resp.body.uuid;

        // Create a Consent resource linking the delegated actor to this person's patient
        const delegatedActorRef = 'RelatedPerson/delegated-actor-e2e';
        const consent = deepcopy(activeConsentResource);
        consent.patient.reference = `Patient/person.${personUuid}`;
        consent.provision.actor[0].reference.reference = delegatedActorRef;

        resp = await request
            .post('/4_0_0/Consent/1/$merge?validate=true')
            .send(consent)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const consentUuid = resp.body.uuid;

        // Delegated user reads the Patient resource
        resp = await request
            .get(`/4_0_0/Patient/${patientUuid}`)
            .set(
                getHeadersWithCustomPayload({
                    scope: 'patient/*.read user/*.read access/*.*',
                    username: 'delegated-user',
                    client_id: 'client',
                    clientFhirPersonId: personUuid,
                    clientFhirPatientId: patientUuid,
                    bwellFhirPersonId: personUuid,
                    bwellFhirPatientId: patientUuid,
                    token_use: 'access',
                    act: {
                        reference: delegatedActorRef,
                        sub: 'delegated-sub-e2e'
                    },
                    entitlements: [`Consent/${consentUuid}`]
                })
            );
        expect(resp.status).toBe(200);

        // Flush audit events through the pipeline into ClickHouse
        const container = getTestContainer();
        const postRequestProcessor = container.postRequestProcessor;
        await postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 10 });
        const auditLogger = container.auditLogger;
        await auditLogger.flushAsync();

        // Query access history — the delegated actor should appear as the accessor
        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const expected = deepcopy(expectedDelegatedUserAccess);
        const respRefPart = getAccessors(resp.body)[0].part.find((p) => p.name === 'reference');
        getAccessors(expected)[0].part.find((p) => p.name === 'reference').valueReference.reference = respRefPart.valueReference.reference;
        getAccessors(expected)[0].part.find((p) => p.name === 'reference').valueReference.display = respRefPart.valueReference.display;
        getAccessors(expected)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime =
            getAccessors(resp.body)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime;
        syncGeneratedAt(expected, resp.body);
        expect(resp).toHaveResponse(expected);
    });

    test('$access-history rejects a delegated user before the per-request consent check', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const patientUuid = resp.body.uuid;

        const delegatedActorRef = 'RelatedPerson/delegated-actor-consent-once';
        const consent = deepcopy(activeConsentResource);
        consent.patient.reference = `Patient/person.${personUuid}`;
        consent.provision.actor[0].reference.reference = delegatedActorRef;
        resp = await request
            .post('/4_0_0/Consent/1/$merge?validate=true')
            .send(consent)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const consentUuid = resp.body.uuid;

        const fetchConsentSpy = jest.spyOn(DelegatedAccessRulesManager.prototype, 'findConsentByReferenceAsync');
        try {
            resp = await request
                .get(`/4_0_0/Person/${personUuid}/$access-history`)
                .set(
                    getHeadersWithCustomPayload({
                        scope: 'patient/*.read user/*.read access/*.*',
                        username: 'delegated-user',
                        client_id: 'client',
                        clientFhirPersonId: personUuid,
                        clientFhirPatientId: patientUuid,
                        bwellFhirPersonId: personUuid,
                        bwellFhirPatientId: patientUuid,
                        token_use: 'access',
                        act: {
                            reference: delegatedActorRef,
                            sub: 'delegated-sub-consent-once'
                        },
                        entitlements: [`Consent/${consentUuid}`]
                    })
                );

            expect(resp.status).toBe(403);
            expect(resp.body.issue[0].details.text).toBe('User does not have access to ACCESSHISTORY method');
            // Only login reads the Consent, for purposeOfEvent and the AuditEvent policy; the
            // method gate refuses before the per-request Consent check.
            expect(fetchConsentSpy).toHaveBeenCalledTimes(1);
            expect(fetchConsentSpy).toHaveBeenCalledWith(expect.objectContaining({
                consentReference: `Consent/${consentUuid}`
            }));
        } finally {
            fetchConsentSpy.mockRestore();
        }
    });

    test('$access-history returns resource type breakdown for multiple entity types', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const patientUuid = resp.body.uuid;

        const obs = deepcopy(observation1Resource);
        obs.subject.reference = `Patient/${patientUuid}`;
        resp = await request
            .post('/4_0_0/Observation/1/$merge?validate=true')
            .send(obs)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const observationUuid = resp.body.uuid;

        const accessorRef = 'Practitioner/dr-reader-uuid';
        await insertAuditEvents([
            {
                id: 'ae-patient-read',
                _uuid: 'ae-uuid-patient-read',
                recorded: daysAgo(1),
                action: 'R',
                agent_who: [accessorRef],
                agent_altid: [],
                entity_what: [`Patient/${patientUuid}`],
                agent_requestor_who: accessorRef
            },
            {
                id: 'ae-obs-read',
                _uuid: 'ae-uuid-obs-read',
                recorded: daysAgo(1),
                action: 'R',
                agent_who: [accessorRef],
                agent_altid: [],
                entity_what: [`Observation/${observationUuid}`],
                agent_requestor_who: accessorRef
            }
        ]);

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const expected = deepcopy(expectedResourceTypeBreakdown);
        getAccessors(expected)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime =
            getAccessors(resp.body)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime;
        const respRtParts = getAccessors(resp.body)[0].part.filter((p) => p.name === 'resourceType');
        const expectedRtParts = getAccessors(expected)[0].part.filter((p) => p.name === 'resourceType');
        expectedRtParts[0].part.find((p) => p.name === 'type').valueCode =
            respRtParts[0].part.find((p) => p.name === 'type').valueCode;
        expectedRtParts[1].part.find((p) => p.name === 'type').valueCode =
            respRtParts[1].part.find((p) => p.name === 'type').valueCode;
        syncGeneratedAt(expected, resp.body);
        expect(resp).toHaveResponse(expected);
    });

    test('$access-history returns 404 when Person does not exist', async () => {
        const request = sharedRequest;

        const resp = await request
            .get('/4_0_0/Person/non-existent-person/$access-history')
            .set(getHeaders());

        expect(resp.status).toBe(404);
    });

    test('$access-history returns 400 when multiple ids are passed', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .get(`/4_0_0/Person/${personUuid},another-person-id/$access-history`)
            .set(getHeaders());

        expect(resp.status).toBe(400);
        expect(resp.body.issue[0].details.text).toBe('Multiple IDs are not allowed for $access-history');
    });

    test('$access-history returns 400 when id contains proxy patient prefix', async () => {
        const request = sharedRequest;

        const resp = await request
            .get('/4_0_0/Person/person.some-person-id/$access-history')
            .set(getHeaders());

        expect(resp.status).toBe(400);
        expect(resp.body.issue[0].details.text).toBe('Proxy patient id is not allowed for $access-history');
    });

    test('$access-history returns the proxy patient 400 for a proxy id of a Person with linked patients', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });

        resp = await request
            .get(`/4_0_0/Person/person.${personUuid}/$access-history`)
            .set(getHeaders());

        expect(resp.status).toBe(400);
        expect(resp.body.issue[0].details.text).toBe('Proxy patient id is not allowed for $access-history');
    });

    test('$access-history excludes accesses older than windowDays even when their month overlaps the window', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const entityRef = `Patient/${resp.body.uuid}`;

        await insertAuditEvents([
            { recorded: daysAgo(80), entity_what: [entityRef], agent_requestor_who: 'Practitioner/in-window' },
            { recorded: daysAgo(100), entity_what: [entityRef], agent_requestor_who: 'Practitioner/100-days-ago' },
            { recorded: daysAgo(200), entity_what: [entityRef], agent_requestor_who: 'Practitioner/200-days-ago' }
        ]);

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        expect(resp.status).toBe(200);
        expect(summarizeAccessors(resp.body).map((a) => a.reference)).toEqual(['Practitioner/in-window']);
    });

    test('$access-history returns 403 when Person read scope is missing', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders('user/AuditEvent.read access/*.*'));

        expect(resp.status).toBe(403);
    });

    test('$access-history returns 403 when AuditEvent read scope is missing', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders('user/Person.read access/*.*'));

        expect(resp.status).toBe(403);
    });

    test('$access-history returns 403 for delegated user without valid consent', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(
                getHeadersWithCustomPayload({
                    scope: 'patient/*.read user/*.read access/*.*',
                    username: 'delegated-user',
                    client_id: 'client',
                    clientFhirPersonId: personUuid,
                    clientFhirPatientId: 'some-patient-id',
                    bwellFhirPersonId: personUuid,
                    bwellFhirPatientId: 'some-patient-id',
                    token_use: 'access',
                    act: {
                        reference: 'RelatedPerson/delegated-actor-uuid',
                        sub: 'delegated-sub'
                    }
                })
            );

        expect(resp.status).toBe(403);
    });

    test('$access-history returns 404 for patient scope accessing another person', async () => {
        await createCallerPersonsAsync('different-person-id');
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(
                getHeadersWithCustomPayload({
                    scope: 'patient/*.read user/*.read access/*.*',
                    username: 'test-user',
                    client_id: 'client',
                    clientFhirPersonId: 'different-person-id',
                    clientFhirPatientId: 'different-patient-id',
                    bwellFhirPersonId: 'different-person-id',
                    bwellFhirPatientId: 'different-patient-id',
                    token_use: 'access'
                })
            );

        // 404, not 403: since IDG-5 a patient-scoped caller's Person lookup resolves only their
        // own Person (by _uuid), so another user's Person never resolves here at all and the
        // operation reports not-found before reaching accessHistory.js's own "your own Person
        // resource" ForbiddenError. This matches the 404 that the sibling "Person not accessible
        // via given scope" test above already asserts for a service account with a non-matching
        // access tag, and is the non-leaking answer -- a 403 would confirm the Person exists.
        expect(resp.status).toBe(404);
    });

    test('$access-history groups multiple accessors correctly', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const patientUuid = resp.body.uuid;

        const accessor1 = 'Practitioner/dr-one-uuid';
        const accessor2 = 'Patient/person.accessor-person-1';
        const entityRef = `Patient/${patientUuid}`;

        await insertAuditEvents([
            {
                id: 'ae-accessor1',
                _uuid: 'ae-uuid-accessor1',
                recorded: daysAgo(2),
                action: 'R',
                agent_who: [accessor1],
                agent_altid: [],
                entity_what: [entityRef],
                agent_requestor_who: accessor1
            },
            {
                id: 'ae-accessor2',
                _uuid: 'ae-uuid-accessor2',
                recorded: daysAgo(1),
                action: 'R',
                agent_who: [accessor2],
                agent_altid: [],
                entity_what: [entityRef],
                agent_requestor_who: accessor2
            }
        ]);

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const expected = deepcopy(expectedMultipleAccessors);
        const respAccessors = getAccessors(resp.body);
        const expectedAccessors = getAccessors(expected);
        // Match expected parameter order to actual response order
        const respParam0Ref = respAccessors[0].part.find((p) => p.name === 'reference').valueReference.reference;
        const respParam1Ref = respAccessors[1].part.find((p) => p.name === 'reference').valueReference.reference;
        expectedAccessors[0].part.find((p) => p.name === 'reference').valueReference.reference = respParam0Ref;
        expectedAccessors[0].part.find((p) => p.name === 'reference').valueReference.display = respParam0Ref;
        expectedAccessors[0].part.find((p) => p.name === 'lastAccessed').valueDateTime =
            respAccessors[0].part.find((p) => p.name === 'lastAccessed').valueDateTime;
        expectedAccessors[1].part.find((p) => p.name === 'reference').valueReference.reference = respParam1Ref;
        expectedAccessors[1].part.find((p) => p.name === 'reference').valueReference.display = respParam1Ref;
        expectedAccessors[1].part.find((p) => p.name === 'lastAccessed').valueDateTime =
            respAccessors[1].part.find((p) => p.name === 'lastAccessed').valueDateTime;
        syncGeneratedAt(expected, resp.body);
        expect(resp).toHaveResponse(expected);
    });

    test('$access-history aggregates access counts across different recorded months', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const patientUuid = resp.body.uuid;

        const accessorRef = 'Practitioner/dr-reader-uuid';
        const entityRef = `Patient/${patientUuid}`;

        const recentDate = daysAgo(1);
        const oneMonthAgo = daysAgo(35);
        const twoMonthsAgo = daysAgo(65);

        await insertAuditEvents([
            {
                id: 'ae-oldest',
                _uuid: 'ae-uuid-oldest',
                recorded: twoMonthsAgo,
                action: 'R',
                agent_who: [accessorRef],
                agent_altid: [],
                entity_what: [entityRef],
                agent_requestor_who: accessorRef
            },
            {
                id: 'ae-middle',
                _uuid: 'ae-uuid-middle',
                recorded: oneMonthAgo,
                action: 'R',
                agent_who: [accessorRef],
                agent_altid: [],
                entity_what: [entityRef],
                agent_requestor_who: accessorRef
            },
            {
                id: 'ae-recent',
                _uuid: 'ae-uuid-recent',
                recorded: recentDate,
                action: 'R',
                agent_who: [accessorRef],
                agent_altid: [],
                entity_what: [entityRef],
                agent_requestor_who: accessorRef
            }
        ]);

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const expected = deepcopy(expectedAggregatedCounts);
        getAccessors(expected)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime =
            getAccessors(resp.body)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime;
        syncGeneratedAt(expected, resp.body);
        expect(resp).toHaveResponse(expected);
    });

    test('$access-history returns purposeOfEvent codes', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const patientUuid = resp.body.uuid;

        const accessorRef = 'Patient/person.purpose-test-person';
        const entityRef = `Patient/${patientUuid}`;

        await insertAuditEvents([{
            id: 'ae-purpose',
            _uuid: 'ae-uuid-purpose',
            recorded: daysAgo(1),
            action: 'R',
            agent_who: [accessorRef],
            agent_altid: [],
            entity_what: [entityRef],
            agent_requestor_who: accessorRef,
            purpose_of_event: [
                { system: 'http://terminology.hl7.org/CodeSystem/v3-ActReason', code: 'HPAYMT' }
            ]
        }]);

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const expected = deepcopy(expectedPurposeOfEvent);
        getAccessors(expected)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime =
            getAccessors(resp.body)[0].part.find((p) => p.name === 'lastAccessed').valueDateTime;
        syncGeneratedAt(expected, resp.body);
        expect(resp).toHaveResponse(expected);
    });

    test('$access-history returns organization block per FDR for a proxy patient accessor', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Patient/1/$merge?validate=true')
            .send(patient1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const patientUuid = resp.body.uuid;

        resp = await request
            .post('/4_0_0/Organization/1/$merge?validate=true')
            .send(org1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const orgUuid = resp.body.uuid;

        // The accessor is a proxy patient whose Person has a managingOrganization,
        // which is the only path that surfaces an `organization` block.
        resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(accessorPersonWithOrgResource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const accessorPersonUuid = resp.body.uuid;

        const accessorRef = `Patient/person.${accessorPersonUuid}`;
        await insertAuditEvents([{
            id: 'ae-org',
            _uuid: 'ae-uuid-org',
            recorded: daysAgo(1),
            action: 'R',
            agent_who: [accessorRef],
            agent_altid: [],
            entity_what: [`Patient/${patientUuid}`],
            agent_requestor_who: accessorRef
        }]);

        resp = await request
            .get(`/4_0_0/Person/${personUuid}/$access-history`)
            .set(getHeaders());

        const accessor = getAccessors(resp.body)
            .find((a) => a.part.find((p) => p.name === 'reference').valueReference.reference === accessorRef);
        expect(accessor).toBeDefined();

        const orgPart = accessor.part.find((p) => p.name === 'organization');
        expect(orgPart).toBeDefined();
        // Per FDR the organization is a `part` container, not a flat valueReference.
        expect(orgPart.valueReference).toBeUndefined();
        expect(Array.isArray(orgPart.part)).toBe(true);

        const orgReference = orgPart.part.find((p) => p.name === 'reference').valueReference;
        const orgName = orgPart.part.find((p) => p.name === 'name').valueString;
        const orgSourceId = orgPart.part.find((p) => p.name === 'sourceId').valueString;

        expect(orgReference.reference).toBe(`Organization/${orgUuid}`);
        expect(orgReference.display).toBe('HealthSystem One');
        expect(orgName).toBe('HealthSystem One');
        // Per FDR, sourceId is the bwell Organization id — same value as in the reference.
        expect(orgSourceId).toBe(orgUuid);
    });

    test('$access-history returns 404 when ClickHouse is not enabled', async () => {
        const request = sharedRequest;

        let resp = await request
            .post('/4_0_0/Person/1/$merge?validate=true')
            .send(person1Resource)
            .set(getHeaders());
        expect(resp).toHaveMergeResponse({ created: true });
        const personUuid = resp.body.uuid;

        const container = getTestContainer();
        container.accessHistoryOperation.accessHistoryClickHouseRepository = null;

        const url = `/4_0_0/Person/${personUuid}/$access-history`;
        resp = await request
            .get(url)
            .set(getHeaders());

        const expected = deepcopy(expectedClickhouseNotEnabled);
        expected.issue[0].details.text = `Invalid url: ${url}`;
        expect(resp).toHaveResponse(expected);

        container.accessHistoryOperation.accessHistoryClickHouseRepository = clickHouseRepository;
    });

    describe('per-resource-type scope checks', () => {
        const arrangePractitionerReadOfPatientAndObservationAsync = async (request) => {
            let resp = await request
                .post('/4_0_0/Person/1/$merge?validate=true')
                .send(person1Resource)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const personUuid = resp.body.uuid;

            resp = await request
                .post('/4_0_0/Patient/1/$merge?validate=true')
                .send(patient1Resource)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const patientUuid = resp.body.uuid;

            const obs = deepcopy(observation1Resource);
            obs.subject.reference = `Patient/${patientUuid}`;
            resp = await request
                .post('/4_0_0/Observation/1/$merge?validate=true')
                .send(obs)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const observationUuid = resp.body.uuid;

            resp = await request
                .post('/4_0_0/Practitioner/1/$merge?validate=true')
                .send(practitioner1Resource)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const accessorRef = `Practitioner/${resp.body.uuid}`;

            await insertAuditEvents([
                {
                    id: 'ae-scope-patient',
                    _uuid: 'ae-uuid-scope-patient',
                    recorded: daysAgo(1),
                    action: 'R',
                    agent_who: [accessorRef],
                    agent_altid: [],
                    entity_what: [`Patient/${patientUuid}`],
                    agent_requestor_who: accessorRef
                },
                {
                    id: 'ae-scope-obs',
                    _uuid: 'ae-uuid-scope-obs',
                    recorded: daysAgo(1),
                    action: 'R',
                    agent_who: [accessorRef],
                    agent_altid: [],
                    entity_what: [`Observation/${observationUuid}`],
                    agent_requestor_who: accessorRef
                }
            ]);

            return { personUuid, accessorRef };
        };

        test('full read scopes resolve the accessor and count every linked resource type', async () => {
            const request = sharedRequest;
            const { personUuid, accessorRef } = await arrangePractitionerReadOfPatientAndObservationAsync(request);

            const resp = await request
                .get(`/4_0_0/Person/${personUuid}/$access-history`)
                .set(getHeaders('user/*.read access/*.*'));

            expect(resp.status).toBe(200);
            expect(summarizeAccessors(resp.body)).toEqual([{
                reference: accessorRef,
                display: 'Dr Dr Sarah Jones',
                totalCount: 2,
                resourceTypes: { Patient: 1, Observation: 1 }
            }]);
        });

        test('v1 scopes missing a patient-linked resource type return 403 instead of partial data', async () => {
            const request = sharedRequest;
            const { personUuid } = await arrangePractitionerReadOfPatientAndObservationAsync(request);

            const resp = await request
                .get(`/4_0_0/Person/${personUuid}/$access-history`)
                .set(getHeaders('user/Person.read user/AuditEvent.read user/Patient.read user/Observation.read access/*.*'));

            expect(resp.status).toBe(403);
        });

        describe('with SMART v2 CRUDS scopes enabled', () => {
            let originalFlag;

            beforeAll(() => {
                originalFlag = process.env.ENABLE_SMART_V2_CRUDS_SCOPES;
                process.env.ENABLE_SMART_V2_CRUDS_SCOPES = '1';
            });

            afterAll(() => {
                if (originalFlag === undefined) {
                    delete process.env.ENABLE_SMART_V2_CRUDS_SCOPES;
                } else {
                    process.env.ENABLE_SMART_V2_CRUDS_SCOPES = originalFlag;
                }
            });

            const minimalScope = 'user/*.s user/Person.r user/Patient.r user/Practitioner.r access/*.rs';

            test('s on every type plus r on Person, Patient and the accessor type return everything', async () => {
                const request = sharedRequest;
                const { personUuid, accessorRef } = await arrangePractitionerReadOfPatientAndObservationAsync(request);

                const resp = await request
                    .get(`/4_0_0/Person/${personUuid}/$access-history`)
                    .set(getHeaders(minimalScope));

                expect(resp.status).toBe(200);
                expect(summarizeAccessors(resp.body)).toEqual([{
                    reference: accessorRef,
                    display: 'Dr Dr Sarah Jones',
                    totalCount: 2,
                    resourceTypes: { Patient: 1, Observation: 1 }
                }]);
            });

            test('r without s on the patient-linked types returns 403', async () => {
                const request = sharedRequest;
                const { personUuid } = await arrangePractitionerReadOfPatientAndObservationAsync(request);

                const resp = await request
                    .get(`/4_0_0/Person/${personUuid}/$access-history`)
                    .set(getHeaders('user/*.r user/AuditEvent.s access/*.rs'));

                expect(resp.status).toBe(403);
            });

            test('s without r on Patient returns 403', async () => {
                const request = sharedRequest;
                const { personUuid } = await arrangePractitionerReadOfPatientAndObservationAsync(request);

                const resp = await request
                    .get(`/4_0_0/Person/${personUuid}/$access-history`)
                    .set(getHeaders('user/*.s user/Person.r user/Practitioner.r access/*.rs'));

                expect(resp.status).toBe(403);
                expect(resp.body.issue[0].details.text).toContain('[Patient]');
            });

            test('s without r on the accessor type returns 403 once that accessor appears in the history', async () => {
                const request = sharedRequest;
                const { personUuid } = await arrangePractitionerReadOfPatientAndObservationAsync(request);

                const resp = await request
                    .get(`/4_0_0/Person/${personUuid}/$access-history`)
                    .set(getHeaders('user/*.s user/Person.r user/Patient.r access/*.rs'));

                expect(resp.status).toBe(403);
                expect(resp.body.issue[0].details.text).toContain('[Practitioner]');
            });

            test.each([
                ['s instead of r on Person', 'user/Person.s user/AuditEvent.s access/*.rs'],
                ['r instead of s on AuditEvent', 'user/Person.r user/AuditEvent.r access/*.rs'],
                ['an access scope without s', 'user/Person.r user/AuditEvent.s access/*.r'],
                ['an access scope without r', 'user/Person.r user/AuditEvent.s access/*.s']
            ])('returns 403 with %s', async (_label, scope) => {
                const request = sharedRequest;
                const { personUuid } = await arrangePractitionerReadOfPatientAndObservationAsync(request);

                const resp = await request
                    .get(`/4_0_0/Person/${personUuid}/$access-history`)
                    .set(getHeaders(scope));

                expect(resp.status).toBe(403);
            });
        });
    });

    describe('access-tag filter on patient-linked clinical resources', () => {
        const arrangeObservationsInTwoTenantsAsync = async (request) => {
            let resp = await request
                .post('/4_0_0/Person/1/$merge?validate=true')
                .send(person1Resource)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const personUuid = resp.body.uuid;

            resp = await request
                .post('/4_0_0/Patient/1/$merge?validate=true')
                .send(patient1Resource)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const patientUuid = resp.body.uuid;

            const sameTenantObservation = deepcopy(observation1Resource);
            sameTenantObservation.subject.reference = `Patient/${patientUuid}`;
            resp = await request
                .post('/4_0_0/Observation/1/$merge?validate=true')
                .send(sameTenantObservation)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const sameTenantObservationUuid = resp.body.uuid;

            const otherTenantObservation = deepcopy(observation1Resource);
            otherTenantObservation.id = 'obs-other-tenant';
            otherTenantObservation.subject.reference = `Patient/${patientUuid}`;
            otherTenantObservation.meta.security = [
                { system: 'https://www.icanbwell.com/access', code: 'healthsystem2' },
                { system: 'https://www.icanbwell.com/owner', code: 'healthsystem2' }
            ];
            resp = await request
                .post('/4_0_0/Observation/1/$merge?validate=true')
                .send(otherTenantObservation)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const otherTenantObservationUuid = resp.body.uuid;

            resp = await request
                .post('/4_0_0/Practitioner/1/$merge?validate=true')
                .send(practitioner1Resource)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const accessorRef = `Practitioner/${resp.body.uuid}`;

            await insertAuditEvents([
                ['ae-tenant-patient', `Patient/${patientUuid}`],
                ['ae-tenant-obs-same', `Observation/${sameTenantObservationUuid}`],
                ['ae-tenant-obs-other', `Observation/${otherTenantObservationUuid}`]
            ].map(([id, entityRef]) => ({
                id,
                _uuid: `${id}-uuid`,
                recorded: daysAgo(1),
                action: 'R',
                agent_who: [accessorRef],
                agent_altid: [],
                entity_what: [entityRef],
                agent_requestor_who: accessorRef
            })));

            return { personUuid, patientUuid, accessorRef };
        };

        test('a tenant-scoped caller only counts clinical resources tagged for its tenant', async () => {
            const request = sharedRequest;
            const { personUuid, accessorRef } = await arrangeObservationsInTwoTenantsAsync(request);

            const resp = await request
                .get(`/4_0_0/Person/${personUuid}/$access-history`)
                .set(getHeaders('user/*.read access/healthsystem1.read'));

            expect(resp.status).toBe(200);
            expect(summarizeAccessors(resp.body)).toEqual([{
                reference: accessorRef,
                display: 'Dr Dr Sarah Jones',
                totalCount: 2,
                resourceTypes: { Patient: 1, Observation: 1 }
            }]);
        });

        test('a caller holding both tenant codes counts clinical resources from both tenants', async () => {
            const request = sharedRequest;
            const { personUuid, accessorRef } = await arrangeObservationsInTwoTenantsAsync(request);

            const resp = await request
                .get(`/4_0_0/Person/${personUuid}/$access-history`)
                .set(getHeaders('user/*.read access/healthsystem1.read access/healthsystem2.read'));

            expect(resp.status).toBe(200);
            expect(summarizeAccessors(resp.body)).toEqual([{
                reference: accessorRef,
                display: 'Dr Dr Sarah Jones',
                totalCount: 3,
                resourceTypes: { Patient: 1, Observation: 2 }
            }]);
        });

        test('a wildcard access code is not filtered by tenant', async () => {
            const request = sharedRequest;
            const { personUuid, accessorRef } = await arrangeObservationsInTwoTenantsAsync(request);

            const resp = await request
                .get(`/4_0_0/Person/${personUuid}/$access-history`)
                .set(getHeaders('user/*.read access/*.read'));

            expect(resp.status).toBe(200);
            expect(summarizeAccessors(resp.body)).toEqual([{
                reference: accessorRef,
                display: 'Dr Dr Sarah Jones',
                totalCount: 3,
                resourceTypes: { Patient: 1, Observation: 2 }
            }]);
        });

        test('a patient-scoped caller is limited to its own patients, not by access tag', async () => {
            const request = sharedRequest;
            const { personUuid, patientUuid, accessorRef } = await arrangeObservationsInTwoTenantsAsync(request);

            const resp = await request
                .get(`/4_0_0/Person/${personUuid}/$access-history`)
                .set(getHeadersWithCustomPayload({
                    scope: 'patient/*.read user/*.read access/healthsystem1.read',
                    username: 'patient-user',
                    client_id: 'client',
                    clientFhirPersonId: personUuid,
                    clientFhirPatientId: patientUuid,
                    bwellFhirPersonId: personUuid,
                    bwellFhirPatientId: patientUuid,
                    token_use: 'access'
                }));

            expect(resp.status).toBe(200);
            expect(summarizeAccessors(resp.body)).toEqual([{
                reference: accessorRef,
                display: 'Dr Dr Sarah Jones',
                totalCount: 3,
                resourceTypes: { Patient: 1, Observation: 2 }
            }]);
        });
    });

    describe('access-tag filter on accessor lookups', () => {
        const otherTenantSecurity = [
            { system: 'https://www.icanbwell.com/access', code: 'healthsystem2' },
            { system: 'https://www.icanbwell.com/owner', code: 'healthsystem2' }
        ];

        const arrangeAccessorsInOtherTenantAsync = async (request) => {
            let resp = await request
                .post('/4_0_0/Person/1/$merge?validate=true')
                .send(person1Resource)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const personUuid = resp.body.uuid;

            resp = await request
                .post('/4_0_0/Patient/1/$merge?validate=true')
                .send(patient1Resource)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const patientUuid = resp.body.uuid;

            const otherTenantPractitioner = deepcopy(practitioner1Resource);
            otherTenantPractitioner.meta.security = otherTenantSecurity;
            resp = await request
                .post('/4_0_0/Practitioner/1/$merge?validate=true')
                .send(otherTenantPractitioner)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const practitionerRef = `Practitioner/${resp.body.uuid}`;

            const otherTenantOrganization = deepcopy(org1Resource);
            otherTenantOrganization.meta.security = otherTenantSecurity;
            resp = await request
                .post('/4_0_0/Organization/1/$merge?validate=true')
                .send(otherTenantOrganization)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const orgUuid = resp.body.uuid;

            const accessorPerson = deepcopy(accessorPersonWithOrgResource);
            accessorPerson.managingOrganization = { reference: `Organization/${orgUuid}` };
            resp = await request
                .post('/4_0_0/Person/1/$merge?validate=true')
                .send(accessorPerson)
                .set(getHeaders());
            expect(resp).toHaveMergeResponse({ created: true });
            const proxyAccessorRef = `Patient/person.${resp.body.uuid}`;

            await insertAuditEvents([
                ['ae-accessor-practitioner', practitionerRef],
                ['ae-accessor-proxy', proxyAccessorRef]
            ].map(([id, accessorRef]) => ({
                id,
                _uuid: `${id}-uuid`,
                recorded: daysAgo(1),
                action: 'R',
                agent_who: [accessorRef],
                agent_altid: [],
                entity_what: [`Patient/${patientUuid}`],
                agent_requestor_who: accessorRef
            })));

            return { personUuid, practitionerRef, proxyAccessorRef };
        };

        const accessorDetails = (body) => Object.fromEntries(getAccessors(body).map((accessor) => {
            const reference = accessor.part.find((p) => p.name === 'reference').valueReference;
            const organizations = accessor.part
                .filter((p) => p.name === 'organization')
                .map((p) => p.part.find((q) => q.name === 'name').valueString);
            return [reference.reference, { display: reference.display, organizations }];
        }));

        test('a tenant-scoped caller does not resolve accessor names or organizations from another tenant', async () => {
            const request = sharedRequest;
            const { personUuid, practitionerRef, proxyAccessorRef } = await arrangeAccessorsInOtherTenantAsync(request);

            const resp = await request
                .get(`/4_0_0/Person/${personUuid}/$access-history`)
                .set(getHeaders('user/*.read access/healthsystem1.read'));

            expect(resp.status).toBe(200);
            expect(accessorDetails(resp.body)).toEqual({
                [practitionerRef]: { display: practitionerRef, organizations: [] },
                [proxyAccessorRef]: { display: 'Maria Alvarez', organizations: [] }
            });
        });

        test('a caller holding the other tenant code resolves those accessor names and organizations', async () => {
            const request = sharedRequest;
            const { personUuid, practitionerRef, proxyAccessorRef } = await arrangeAccessorsInOtherTenantAsync(request);

            const resp = await request
                .get(`/4_0_0/Person/${personUuid}/$access-history`)
                .set(getHeaders('user/*.read access/healthsystem1.read access/healthsystem2.read'));

            expect(resp.status).toBe(200);
            expect(accessorDetails(resp.body)).toEqual({
                [practitionerRef]: { display: 'Dr Dr Sarah Jones', organizations: [] },
                [proxyAccessorRef]: { display: 'Maria Alvarez', organizations: ['HealthSystem One'] }
            });
        });

        test('a wildcard access code resolves accessors from every tenant', async () => {
            const request = sharedRequest;
            const { personUuid, practitionerRef, proxyAccessorRef } = await arrangeAccessorsInOtherTenantAsync(request);

            const resp = await request
                .get(`/4_0_0/Person/${personUuid}/$access-history`)
                .set(getHeaders('user/*.read access/*.read'));

            expect(resp.status).toBe(200);
            expect(accessorDetails(resp.body)).toEqual({
                [practitionerRef]: { display: 'Dr Dr Sarah Jones', organizations: [] },
                [proxyAccessorRef]: { display: 'Maria Alvarez', organizations: ['HealthSystem One'] }
            });
        });
    });
});
