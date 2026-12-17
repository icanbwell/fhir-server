const deepcopy = require('deepcopy');

const personA = require('./fixtures/personA.json');
const personA2 = require('./fixtures/personA2.json');
const personB = require('./fixtures/personB.json');
const personB2 = require('./fixtures/personB2.json');
const patientA = require('./fixtures/patientA.json');
const patientA2 = require('./fixtures/patientA2.json');
const patientB = require('./fixtures/patientB.json');
const encounterA = require('./fixtures/encounterA.json');
const encounterB = require('./fixtures/encounterB.json');
const organizationA = require('./fixtures/organizationA.json');

const {
    getHeaders,
    getHeadersWithScopeAndGroups,
    createTestRequest,
    getTestContainer
} = require('../../../../common');
const { AuditLogger } = require('../../../../../../utils/auditLogger');
const { generateUUIDv5 } = require('../../../../../../utils/uid.util');
const { test, expect, jest } = require('@jest/globals');

/**
 * The resource types the cases store and change; the "nothing written" check reads all of them.
 */
const RESOURCE_TYPES = ['Person', 'Patient', 'Encounter', 'Organization'];

/**
 * The system of the owner security tag, whose code is the resource's source assigning authority.
 */
const OWNER_SYSTEM = 'https://www.icanbwell.com/owner';

/**
 * Returns the `_uuid` the server gives the fixture: its `id` and its owner tag's code.
 */
const uuidOf = (resource) =>
    generateUUIDv5(
        `${resource.id}|${resource.meta.security.find((tag) => tag.system === OWNER_SYSTEM).code}`
    );

const PERSON_A = uuidOf(personA);
const PERSON_A2 = uuidOf(personA2);
const PERSON_B = uuidOf(personB);
const PERSON_B2 = uuidOf(personB2);
const PATIENT_A = uuidOf(patientA);
const PATIENT_A2 = uuidOf(patientA2);
const PATIENT_B = uuidOf(patientB);
const ENCOUNTER_A = uuidOf(encounterA);
const ENCOUNTER_B = uuidOf(encounterB);
const ORGANIZATION_A = uuidOf(organizationA);

/**
 * A `_uuid` that no stored resource has.
 */
const MISSING_UUID = generateUUIDv5('admin-missing-resource|tenant-a');

/**
 * Returns admin request headers for a token with exactly the given scopes.
 */
const adminHeaders = (scope) => getHeadersWithScopeAndGroups({ scope });

/**
 * A caller with write access to `tenant-a` only.
 */
const TENANT_A_SCOPE = 'user/*.* access/tenant-a.* admin/*.*';

/**
 * A caller with write access to every tenant.
 */
const ALL_TENANTS_SCOPE = 'user/*.* access/*.* admin/*.*';

/**
 * A caller with write access to `tenant-a` and read access to `tenant-b`.
 */
const TENANT_A_WRITE_TENANT_B_READ_SCOPE =
    'user/*.* access/tenant-a.* access/tenant-b.read admin/*.*';

/**
 * A caller with write access to `tenant-a` and `tenant-b`.
 */
const TENANT_A_AND_B_WRITE_SCOPE = 'user/*.* access/tenant-a.* access/tenant-b.* admin/*.*';

/**
 * A caller that may read, update and search `tenant-a` but not create in it (SMART v2 letters).
 */
const TENANT_A_WITHOUT_CREATE_SCOPE = 'user/*.* access/tenant-a.rus admin/*.*';

/**
 * A caller with read access to `tenant-a` and write access to `tenant-b`.
 */
const TENANT_A_READ_TENANT_B_WRITE_SCOPE =
    'user/*.* access/tenant-a.read access/tenant-b.* admin/*.*';

/**
 * A caller with an admin scope that does not allow admin writes.
 */
const ADMIN_READ_ONLY_SCOPE = 'user/*.* access/*.* admin/*.read';

/**
 * A caller with no admin scope at all.
 */
const NO_ADMIN_SCOPE = 'user/*.* access/*.*';

/**
 * Returns a copy of the Person with one link per reference.
 */
const withLinks = (person, references) => ({
    ...deepcopy(person),
    link: references.map((reference) => ({ target: { reference } }))
});

/**
 * Returns a copy of the Encounter with the given subject, or without one when it is undefined.
 */
const withSubject = (encounter, subject) => {
    const copy = deepcopy(encounter);
    delete copy.subject;
    return subject ? { ...copy, subject } : copy;
};

/**
 * Returns the `_uuid` of every link target of a stored Person, in link order.
 */
const linkUuids = (person) => (person.link || []).map((link) => link.target._uuid);

/**
 * Returns the `reference`, `_uuid` and `_sourceId` of every link target of a stored Person, in
 * link order.
 */
const linkFields = (person) =>
    (person.link || []).map(({ target }) => [target.reference, target._uuid, target._sourceId]);

/**
 * Returns the reference and the global id fields of a stored Encounter's subject.
 */
const subjectFields = (encounter) => ({
    reference: encounter.subject.reference,
    _uuid: encounter.subject._uuid,
    _sourceId: encounter.subject._sourceId,
    _sourceAssigningAuthority: encounter.subject._sourceAssigningAuthority
});

/**
 * Replaces the test container's mock audit logger with the real `AuditLogger`, so AuditEvents are
 * written to the audit database.
 */
const registerRealAuditLogger = (container) => {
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
};

/**
 * Returns the collection of the resource type in the database the server writes it to.
 */
const collectionOf = async (resourceType) => {
    const db = await getTestContainer().mongoDatabaseManager.getDatabaseForResourceAsync({
        resourceType
    });
    return db.collection(`${resourceType}_4_0_0`);
};

/**
 * Returns the history collection of the resource type.
 */
const historyCollectionOf = async (resourceType) => {
    const db = await getTestContainer().mongoDatabaseManager.getResourceHistoryDbAsync();
    return db.collection(`${resourceType}_4_0_0_History`);
};

/**
 * Searches Encounters by `subject` with full access and returns the ids found.
 */
const searchEncounterIdsAsync = async (request, subject) => {
    const response = await request
        .get(`/4_0_0/Encounter?subject=${encodeURIComponent(subject)}&_bundle=1`)
        .set(getHeaders());
    expect(response.status).toBe(200);
    return (response.body.entry || []).map((entry) => entry.resource.id);
};

/**
 * Reads the stored document of the resource with the `_uuid`, or null.
 */
const readStoredAsync = async (resourceType, uuid) =>
    (await collectionOf(resourceType)).findOne({ _uuid: uuid }, { projection: { _id: 0 } });

/**
 * Reads every history row of the resource with the `_uuid`, oldest version first.
 */
const readHistoryAsync = async (resourceType, uuid) =>
    (await historyCollectionOf(resourceType))
        .find({ 'resource._uuid': uuid })
        .sort({ 'resource.meta.versionId': 1 })
        .toArray();

/**
 * Reads every stored document and the number of history rows of each resource type the cases
 * use, so a case can check that nothing was written.
 */
const snapshotAsync = async () => {
    const snapshot = {};
    for (const resourceType of RESOURCE_TYPES) {
        snapshot[`${resourceType}`] = {
            documents: await (
                await collectionOf(resourceType)
            )
                .find({}, { projection: { _id: 0 } })
                .sort({ _uuid: 1 })
                .toArray(),
            historyRows: await (await historyCollectionOf(resourceType)).countDocuments({})
        };
    }
    return snapshot;
};

/**
 * Writes the queued AuditEvents and returns every AuditEvent in the audit database.
 */
const readAuditEventsAsync = async () => {
    const { auditLogger, mongoDatabaseManager } = getTestContainer();
    await auditLogger.flushAsync();
    const db = await mongoDatabaseManager.getAuditDbAsync();
    return db.collection('AuditEvent_4_0_0').find({}).toArray();
};

/**
 * Reads the error AuditEvents (action `E`) until there is at least one, or the attempts run out,
 * because the route queues an error audit event without waiting for it.
 */
const readErrorAuditEventsAsync = async () => {
    let errorAuditEvents = [];
    for (let attempt = 0; attempt < 20 && errorAuditEvents.length === 0; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        errorAuditEvents = (await readAuditEventsAsync()).filter(
            (auditEvent) => auditEvent.action === 'E'
        );
    }
    return errorAuditEvents;
};

/**
 * Returns the action and the entity references of each AuditEvent.
 */
const summarizeAuditEvents = (auditEvents) =>
    auditEvents.map((auditEvent) => ({
        action: auditEvent.action,
        references: auditEvent.entity.map((entity) => entity.what.reference)
    }));

/**
 * Stores the resources through `$merge` with full access, waits for the post-request tasks and
 * removes the AuditEvents the setup wrote, so a case sees only its own.
 */
const storeAsync = async (request, resources) => {
    for (const resource of resources) {
        const response = await request
            .post(`/4_0_0/${resource.resourceType}/$merge`)
            .send(resource)
            .set(getHeaders());
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ created: true });
    }
    const { postRequestProcessor, mongoDatabaseManager } = getTestContainer();
    await postRequestProcessor.waitTillAllRequestsDoneAsync({ timeoutInSeconds: 20 });
    await readAuditEventsAsync();
    const db = await mongoDatabaseManager.getAuditDbAsync();
    await db.collection('AuditEvent_4_0_0').deleteMany({});
};

/**
 * Sends the admin write operation with the body and the token scope.
 */
const adminPost = (request, operation, body, scope = TENANT_A_SCOPE) =>
    request.post(`/admin/${operation}`).send(body).set(adminHeaders(scope));

/**
 * Builds the test request and returns it with a spy on the manual-link Kafka event producer of
 * the test container, which is built once per file.
 */
const createRequestWithEventSpyAsync = async () => {
    const request = await createTestRequest(registerRealAuditLogger);
    const produceEventAsync = jest.spyOn(
        getTestContainer().compositionGenerationEventProducer,
        'produceEventAsync'
    );
    return { request, produceEventAsync };
};

/**
 * Checks that the response is an OperationOutcome with the status and the issue code.
 */
const expectOperationOutcome = (response, status, code) => {
    expect(response.status).toBe(status);
    expect(response.body.resourceType).toBe('OperationOutcome');
    expect(response.body.issue).toHaveLength(1);
    expect(response.body.issue[0]).toMatchObject({ severity: 'error', code });
};

/**
 * Checks that the stored documents and the history rows are as in the snapshot, that no AuditEvent
 * records a create or an update, and that no manual-link event was sent.
 */
const expectNothingWrittenAsync = async ({ before, produceEventAsync }) => {
    expect(await snapshotAsync()).toEqual(before);
    const writeAudits = (await readAuditEventsAsync()).filter((auditEvent) =>
        ['C', 'U'].includes(auditEvent.action)
    );
    expect(writeAudits).toEqual([]);
    expect(produceEventAsync).not.toHaveBeenCalled();
};

/**
 * One successful write per operation: what is stored first, the request body, today's success
 * body, the changed resource, how its state is read and what it must be after the write, and the
 * manual-link event the write sends.
 */
const successCases = [
    {
        operation: 'createPersonToPersonLink',
        stored: [personA, personA2],
        body: { bwellPersonId: PERSON_A, externalPersonId: PERSON_A2 },
        response: {
            message: `Added link from Person/${PERSON_A} to Person/${PERSON_A2}`,
            bwellPersonId: PERSON_A,
            externalPersonId: PERSON_A2
        },
        target: { resourceType: 'Person', uuid: PERSON_A },
        stateOf: linkUuids,
        expectedState: [`Person/${PERSON_A2}`],
        linkEvent: null
    },
    {
        operation: 'removePersonToPersonLink',
        stored: [withLinks(personA, [`Person/${PERSON_A2}`]), personA2],
        body: { bwellPersonId: PERSON_A, externalPersonId: PERSON_A2 },
        response: {
            message: `Removed link from Person/${PERSON_A} to Person/${PERSON_A2}`,
            bwellPersonId: PERSON_A,
            externalPersonId: PERSON_A2
        },
        target: { resourceType: 'Person', uuid: PERSON_A },
        stateOf: linkUuids,
        expectedState: [],
        linkEvent: null
    },
    {
        operation: 'createPersonToPatientLink',
        stored: [personA, patientA],
        body: { externalPersonId: PERSON_A, patientId: PATIENT_A },
        response: {
            message: `Added link from Person/${PERSON_A} to Patient/${PATIENT_A}`,
            patientId: PATIENT_A,
            externalPersonId: PERSON_A
        },
        target: { resourceType: 'Person', uuid: PERSON_A },
        stateOf: linkUuids,
        expectedState: [`Patient/${PATIENT_A}`],
        linkEvent: { personId: PERSON_A, patientId: PATIENT_A, isLinking: true }
    },
    {
        operation: 'removePersonToPatientLink',
        stored: [withLinks(personA, [`Patient/${PATIENT_A}`]), patientA],
        body: { personId: PERSON_A, patientId: PATIENT_A },
        response: {
            message: `Removed link from Person/${PERSON_A} to Patient/${PATIENT_A}`,
            personId: PERSON_A,
            patientId: PATIENT_A
        },
        target: { resourceType: 'Person', uuid: PERSON_A },
        stateOf: linkUuids,
        expectedState: [],
        linkEvent: { personId: PERSON_A, patientId: PATIENT_A, isLinking: false }
    },
    {
        operation: 'updatePatientReference',
        stored: [encounterA, patientA2],
        body: { resourceType: 'Encounter', resourceId: ENCOUNTER_A, patientId: PATIENT_A2 },
        response: {
            message: `Patient reference updated for Encounter with id ${ENCOUNTER_A}`,
            patientId: PATIENT_A2
        },
        target: { resourceType: 'Encounter', uuid: ENCOUNTER_A },
        stateOf: (encounter) => encounter.subject._uuid,
        expectedState: `Patient/${PATIENT_A2}`,
        linkEvent: null
    }
];

/**
 * The success case of each operation, by operation name.
 */
const successCaseOf = Object.fromEntries(
    successCases.map((successCase) => [successCase.operation, successCase])
);

/**
 * Returns a copy of the resource with the meta of the other fixture, so the same `id` is stored in
 * the other fixture's tenant, with its own `_uuid`.
 */
const inTenantOf = (resource, tenantFixture) => ({
    ...deepcopy(resource),
    meta: deepcopy(tenantFixture.meta)
});

/**
 * The `_uuid` the server gives a copy of the fixture stored in `tenant-b`.
 */
const tenantBUuidOf = (resource) => generateUUIDv5(`${resource.id}|tenant-b`);

module.exports = {
    OWNER_SYSTEM,
    PERSON_A,
    PERSON_A2,
    PERSON_B,
    PERSON_B2,
    PATIENT_A,
    PATIENT_A2,
    PATIENT_B,
    ENCOUNTER_A,
    ENCOUNTER_B,
    ORGANIZATION_A,
    MISSING_UUID,
    TENANT_A_SCOPE,
    ALL_TENANTS_SCOPE,
    TENANT_A_WRITE_TENANT_B_READ_SCOPE,
    TENANT_A_AND_B_WRITE_SCOPE,
    TENANT_A_WITHOUT_CREATE_SCOPE,
    TENANT_A_READ_TENANT_B_WRITE_SCOPE,
    ADMIN_READ_ONLY_SCOPE,
    NO_ADMIN_SCOPE,
    withLinks,
    withSubject,
    linkUuids,
    linkFields,
    subjectFields,
    collectionOf,
    searchEncounterIdsAsync,
    readStoredAsync,
    readHistoryAsync,
    snapshotAsync,
    readAuditEventsAsync,
    readErrorAuditEventsAsync,
    summarizeAuditEvents,
    storeAsync,
    adminPost,
    createRequestWithEventSpyAsync,
    expectOperationOutcome,
    expectNothingWrittenAsync,
    successCases,
    successCaseOf,
    inTenantOf,
    tenantBUuidOf,
    personA,
    personA2,
    personB,
    personB2,
    patientA,
    patientA2,
    patientB,
    encounterA,
    encounterB,
    organizationA
};
