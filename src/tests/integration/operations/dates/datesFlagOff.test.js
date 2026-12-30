const {
    commonBeforeEach,
    commonAfterEach,
    getHeaders,
    createTestRequest,
    getTestContainer
} = require('../../common');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const { AccessLogger } = require('../../../../utils/accessLogger');
const { AuditLogger } = require('../../../../utils/auditLogger');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { ACCESS_LOGS_COLLECTION_NAME } = require('../../../../constants');

const OWNER = 'client';
const ISSUED_AS_SENT = '2020-01-01T00:00:00Z';
const ISSUED_CANONICAL = '2020-01-01T00:00:00.000Z';
const ISSUED_WITH_OFFSET = '2020-01-01T05:30:00+05:30';
const MAX_POLLS = 50;
const POLL_INTERVAL_MS = 100;

/**
 * Returns a synthetic Observation with the given id and `issued`.
 * @param {string} id
 * @param {string} issued
 * @returns {Object}
 */
const buildObservation = (id, issued = ISSUED_AS_SENT) => ({
    resourceType: 'Observation',
    id,
    meta: {
        source: 'http://example.com/source',
        security: [
            { system: 'https://www.icanbwell.com/access', code: OWNER },
            { system: 'https://www.icanbwell.com/owner', code: OWNER }
        ]
    },
    status: 'final',
    code: { text: 'synthetic code' },
    issued
});

/**
 * Replaces the mock access and audit loggers with the real ones, so their writes reach MongoDB.
 * @param {import('../../../../utils/simpleContainer').SimpleContainer} container
 * @returns {import('../../../../utils/simpleContainer').SimpleContainer}
 */
const registerRealLoggers = (container) => {
    container.register(
        'accessLogger',
        (c) =>
            new AccessLogger({
                scopesManager: c.scopesManager,
                fhirOperationsManager: c.fhirOperationsManager,
                configManager: c.configManager,
                databaseBulkInserter: c.fastDatabaseBulkInserter
            })
    );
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
 * POSTs the Observation and returns the id the server gave it.
 * @param {import('supertest').SuperTest} request
 * @param {Object} observation
 * @param {Object} [headers]
 * @returns {Promise<string>}
 */
const postObservationAsync = async (request, observation, headers = getHeaders()) => {
    const resp = await request
        .post('/4_0_0/Observation/')
        .send(observation)
        .set(headers)
        .expect(201);
    return resp.body.id;
};

/**
 * Reads every stored Observation with the id straight from MongoDB.
 * @param {string} id
 * @returns {Promise<Object[]>}
 */
const readStoredObservationsAsync = async (id) => {
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    return db.collection('Observation_4_0_0').find({ id }).toArray();
};

/**
 * Returns the structure of a value: the type of every leaf, `Date` for a Date, and the same for
 * every key of an object and every item of an array.
 * @param {*} value
 * @returns {*}
 */
const shapeOf = (value) => {
    if (value instanceof Date) {
        return 'Date';
    }
    if (Array.isArray(value)) {
        return value.map(shapeOf);
    }
    if (value !== null && typeof value === 'object') {
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .map((key) => [key, shapeOf(value[key])])
        );
    }
    return typeof value;
};

/**
 * Waits until the condition holds, checking it a bounded number of times.
 * @param {function(): boolean} condition
 * @returns {Promise<void>}
 */
const waitUntilAsync = async (condition) => {
    for (let poll = 0; poll < MAX_POLLS && !condition(); poll++) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
};

/**
 * Waits for every post-request task, then reads the history documents of the Observation, oldest
 * version first, polling until there are at least the expected number of them.
 * @param {string} id
 * @param {number} expectedCount
 * @returns {Promise<Object[]>}
 */
const readObservationHistoryAsync = async (id, expectedCount) => {
    await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({
        timeoutInSeconds: 20
    });
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    const read = () =>
        db
            .collection('Observation_4_0_0_History')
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

describe('Dates with the field-type date rule off', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await commonAfterEach();
    });

    test('a POSTed instant is stored as a Date and read back as the canonical string', async () => {
        const request = await createTestRequest(registerRealLoggers);

        const id = await postObservationAsync(request, buildObservation('dates-post-1'));

        const [stored] = await readStoredObservationsAsync(id);
        expect(stored.issued).toBeInstanceOf(Date);
        expect(stored.issued.toISOString()).toBe(ISSUED_CANONICAL);
        expect(stored.meta.lastUpdated).toBeInstanceOf(Date);

        const resp = await request.get(`/4_0_0/Observation/${id}`).set(getHeaders()).expect(200);
        expect(resp.body.issued).toBe(ISSUED_CANONICAL);
    });

    test('the history documents of a POST and a DELETE keep the dates of the stored document', async () => {
        const request = await createTestRequest(registerRealLoggers);
        const id = await postObservationAsync(request, buildObservation('dates-history-1'));
        const [{ _id, ...stored }] = await readStoredObservationsAsync(id);

        await request.delete(`/4_0_0/Observation/${id}`).set(getHeaders()).expect(204);

        const history = await readObservationHistoryAsync(id, 2);
        expect(history).toHaveLength(2);
        expect(shapeOf(history[0].resource)).toEqual(shapeOf(stored));
        for (const { resource } of history) {
            expect(resource.issued).toBeInstanceOf(Date);
            expect(resource.issued.toISOString()).toBe(ISSUED_CANONICAL);
            expect(resource.meta.lastUpdated).toBeInstanceOf(Date);
        }
    });

    test.each([
        { secondEntryId: 'the same id', idOf: (id) => id },
        {
            secondEntryId: 'the uuid of the first entry',
            idOf: (id) => generateUUIDv5(`${id}|${OWNER}`)
        }
    ])(
        'two entries for one Observation in one $merge body ($secondEntryId) store one document with a Date',
        async ({ idOf }) => {
            const request = await createTestRequest(registerRealLoggers);
            const id = 'dates-merge-twice-1';
            const first = buildObservation(id);
            const second = { ...buildObservation(idOf(id)), note: [{ text: 'synthetic note' }] };

            await request
                .post('/4_0_0/Observation/$merge')
                .send([first, second])
                .set(getHeaders())
                .expect(200);

            const storedDocuments = await readStoredObservationsAsync(id);
            expect(storedDocuments).toHaveLength(1);
            const [stored] = storedDocuments;
            expect(stored.issued).toBeInstanceOf(Date);
            expect(stored.issued.toISOString()).toBe(ISSUED_CANONICAL);
            expect(stored.note).toEqual([{ text: 'synthetic note' }]);
        }
    );

    test('the access log document is stored as handed over and the AuditEvent recorded is a Date', async () => {
        const request = await createTestRequest(registerRealLoggers);
        const container = getTestContainer();
        const { accessLogger, auditLogger } = container;
        const requestId = 'dates-access-log-request';

        await accessLogger.flushAsync();
        await auditLogger.flushAsync();
        const auditDb = await container.mongoDatabaseManager.getAuditDbAsync();
        await auditDb.collection('AuditEvent_4_0_0').deleteMany({});

        const accessLogShapes = [];
        const bulkInserter = accessLogger.databaseBulkInserter;
        const getOperation = bulkInserter.getOperationForResourceAsync.bind(bulkInserter);
        jest.spyOn(bulkInserter, 'getOperationForResourceAsync').mockImplementation((args) => {
            if (args.isAccessLogOperation && args.doc.request.id === requestId) {
                accessLogShapes.push(shapeOf(args.doc));
            }
            return getOperation(args);
        });
        const logAccessLogAsync = jest.spyOn(accessLogger, 'logAccessLogAsync');

        await postObservationAsync(request, buildObservation('dates-access-log-1'), {
            ...getHeaders(),
            'x-request-id': requestId
        });

        await waitUntilAsync(() => logAccessLogAsync.mock.calls.length > 0);
        await waitUntilAsync(() => auditLogger.queue.length > 0);
        await accessLogger.flushAsync();
        await auditLogger.flushAsync();

        const accessLogsDb = await container.mongoDatabaseManager.getAccessLogsDbAsync();
        const storedAccessLog = await accessLogsDb
            .collection(ACCESS_LOGS_COLLECTION_NAME)
            .findOne({ 'request.id': requestId });
        expect(accessLogShapes).toHaveLength(1);
        const { _id, ...storedAccessLogWithoutId } = storedAccessLog;
        expect(shapeOf(storedAccessLogWithoutId)).toEqual(accessLogShapes[0]);

        const auditEvents = await auditDb.collection('AuditEvent_4_0_0').find({}).toArray();
        expect(auditEvents.length).toBeGreaterThan(0);
        auditEvents.forEach((auditEvent) => {
            expect(auditEvent.recorded).toBeInstanceOf(Date);
        });
    });

    test('an unchanged $merge resend with the same instant in another form writes nothing', async () => {
        const request = await createTestRequest(registerRealLoggers);

        const id = await postObservationAsync(request, buildObservation('dates-resend-1'));

        const resp = await request
            .post('/4_0_0/Observation/$merge')
            .send(buildObservation(id, ISSUED_WITH_OFFSET))
            .set(getHeaders())
            .expect(200);

        const [result] = [].concat(resp.body);
        expect(result.updated).toBe(false);
        const [stored] = await readStoredObservationsAsync(id);
        expect(stored.meta.versionId).toBe('1');
    });
});
