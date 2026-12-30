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
const ISSUED_AS_SENT = '2020-01-01T00:00:00Z';
const ISSUED_CANONICAL = '2020-01-01T00:00:00.000Z';
const ISSUED_WITH_OFFSET = '2020-01-01T05:30:00+05:30';
const ISSUED_CHANGED = '2021-03-03T10:00:00Z';
const EFFECTIVE_INSTANT = '2020-02-02T00:00:00Z';
const CLIENT_LAST_UPDATED = '1999-01-01T00:00:00.000Z';
const NOTE = [{ text: 'synthetic note' }];
const MAX_POLLS = 20;
const POLL_INTERVAL_MS = 250;

/**
 * Returns a synthetic Observation with the given id and changes.
 * @param {string} id
 * @param {{issued?: string, lastUpdated?: string, note?: Object[]}} changes
 * @returns {Object}
 */
const buildObservation = (id, { issued = ISSUED_AS_SENT, lastUpdated, note } = {}) => ({
    resourceType: 'Observation',
    id,
    meta: {
        source: 'http://example.com/source',
        ...(lastUpdated && { lastUpdated }),
        security: [
            { system: 'https://www.icanbwell.com/access', code: OWNER },
            { system: 'https://www.icanbwell.com/owner', code: OWNER }
        ]
    },
    status: 'final',
    code: { text: 'synthetic code' },
    issued,
    effectiveInstant: EFFECTIVE_INSTANT,
    ...(note && { note })
});

/**
 * Returns the JSON Patch operations that make the given changes.
 * @param {{issued?: string, lastUpdated?: string, note?: Object[]}} changes
 * @returns {Object[]}
 */
const buildPatch = ({ issued, lastUpdated, note }) => [
    ...(issued ? [{ op: 'replace', path: '/issued', value: issued }] : []),
    ...(lastUpdated ? [{ op: 'replace', path: '/meta/lastUpdated', value: lastUpdated }] : []),
    ...(note ? [{ op: 'add', path: '/note', value: note }] : [])
];

const OPERATIONS = [
    {
        name: 'PUT',
        sendAsync: (request, id, changes) =>
            request
                .put(`/4_0_0/Observation/${id}`)
                .send(buildObservation(id, changes))
                .set(getHeaders())
                .expect(200)
    },
    {
        name: '$merge',
        sendAsync: (request, id, changes) =>
            request
                .post('/4_0_0/Observation/$merge')
                .send(buildObservation(id, changes))
                .set(getHeaders())
                .expect(200)
    },
    {
        name: '$merge with smartMerge=false',
        sendAsync: (request, id, changes) =>
            request
                .post('/4_0_0/Observation/$merge?smartMerge=false')
                .send(buildObservation(id, changes))
                .set(getHeaders())
                .expect(200)
    },
    {
        name: 'PATCH',
        sendAsync: (request, id, changes) =>
            request
                .patch(`/4_0_0/Observation/${id}`)
                .send(buildPatch(changes))
                .set(getHeadersJsonPatch())
                .expect(200)
    }
];

/**
 * POSTs the Observation and returns the id the server gave it.
 * @param {import('supertest').SuperTest} request
 * @returns {Promise<string>}
 */
const postObservationAsync = async (request) => {
    const resp = await request
        .post('/4_0_0/Observation/')
        .send(buildObservation('dates-resend-1'))
        .set(getHeaders())
        .expect(201);
    return resp.body.id;
};

/**
 * Reads the stored Observation with the id straight from MongoDB.
 * @param {string} id
 * @returns {Promise<Object>}
 */
const readStoredObservationAsync = async (id) => {
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    return db.collection('Observation_4_0_0').findOne({ id });
};

/**
 * Waits for every post-request task, then reads the history versions of the Observation, polling
 * until there are at least the expected number of them.
 * @param {string} id
 * @param {number} expectedCount
 * @returns {Promise<string[]>}
 */
const readHistoryVersionIdsAsync = async (id, expectedCount) => {
    await getTestContainer().postRequestProcessor.waitTillAllRequestsDoneAsync({
        timeoutInSeconds: 20
    });
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    const read = async () =>
        (
            await db
                .collection('Observation_4_0_0_History')
                .find({ 'resource.id': id })
                .sort({ 'resource.meta.versionId': 1 })
                .toArray()
        ).map((history) => history.resource.meta.versionId);
    let versionIds = await read();
    for (let poll = 0; poll < MAX_POLLS && versionIds.length < expectedCount; poll++) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        versionIds = await read();
    }
    return versionIds;
};

describe('Resending an Observation whose dates are sent in another form', () => {
    beforeEach(async () => {
        await commonBeforeEach();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    test.each(OPERATIONS)(
        '$name with the same instant at another offset writes no new version',
        async ({ sendAsync }) => {
            const request = await createTestRequest();
            const id = await postObservationAsync(request);

            await sendAsync(request, id, { issued: ISSUED_WITH_OFFSET });

            const stored = await readStoredObservationAsync(id);
            expect(stored.meta.versionId).toBe('1');
            expect(stored.issued).toBeInstanceOf(Date);
            expect(stored.issued.toISOString()).toBe(ISSUED_CANONICAL);
            expect(await readHistoryVersionIdsAsync(id, 1)).toEqual(['1']);
        }
    );

    test.each(OPERATIONS)(
        '$name with a client meta.lastUpdated and a real change stores the server time as a Date',
        async ({ sendAsync }) => {
            const request = await createTestRequest();
            const id = await postObservationAsync(request);
            const beforeResend = Date.now();

            await sendAsync(request, id, { lastUpdated: CLIENT_LAST_UPDATED, note: NOTE });

            const stored = await readStoredObservationAsync(id);
            expect(stored.meta.versionId).toBe('2');
            expect(stored.note).toEqual(NOTE);
            expect(stored.meta.lastUpdated).toBeInstanceOf(Date);
            expect(stored.meta.lastUpdated.getTime()).toBeGreaterThanOrEqual(beforeResend);
        }
    );

    test.each(OPERATIONS)(
        '$name with a real change to issued writes version 2 with the new Date',
        async ({ sendAsync }) => {
            const request = await createTestRequest();
            const id = await postObservationAsync(request);

            await sendAsync(request, id, { issued: ISSUED_CHANGED });

            const stored = await readStoredObservationAsync(id);
            expect(stored.meta.versionId).toBe('2');
            expect(stored.issued).toBeInstanceOf(Date);
            expect(stored.issued.toISOString()).toBe(new Date(ISSUED_CHANGED).toISOString());
            expect(stored.effectiveInstant).toBeInstanceOf(Date);
            expect(await readHistoryVersionIdsAsync(id, 2)).toEqual(['1', '2']);
        }
    );
});
