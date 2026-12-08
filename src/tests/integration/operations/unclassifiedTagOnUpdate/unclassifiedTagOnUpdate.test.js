const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const deepcopy = require('deepcopy');

const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeaders,
    getTestContainer,
    getRequestId
} = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const { ConfigManager } = require('../../../../utils/configManager');
const { SENSITIVE_CATEGORY } = require('../../../../constants');

const observationFixture = require('./fixtures/observation.json');
const diagnosticReportFixture = require('./fixtures/diagnosticReport.json');
const patientFixture = require('./fixtures/patient.json');
const graphPatientToObservation = require('./fixtures/graphPatientToObservation.json');

const SENSITIVITY_SYSTEM = SENSITIVE_CATEGORY.SYSTEM;
const UNCLASSIFIED = SENSITIVE_CATEGORY.UNCLASSIFIED_CODE;
const MAMMO = 'BWELL-SENS-MAMMO';
const HIVST = 'HL-SENS-HIVST';
const PIPELINE_OPERATIONS = 'create,update,patch,merge';
const LIMITED_SCOPE = 'user/*.read user/*.write access/client.*';
const PIPELINE_MODES = ['', PIPELINE_OPERATIONS];

/**
 * Tags Observation `unclassified` on write; DiagnosticReport is not tagged.
 */
class MockConfigManager extends ConfigManager {
    get enableReturnBundle() {
        return true;
    }

    get resourceTypesForUnclassifiedTagging() {
        return new Set(['Observation']);
    }
}

const FIXTURES = Object.freeze({
    Observation: observationFixture,
    DiagnosticReport: diagnosticReportFixture
});

/**
 * The headers a row sends: none, the suppress header on a token that may use it (`honoured`), or
 * the suppress header on a token without `access/*.*` (`notHonoured`).
 */
const HEADER = Object.freeze({
    none: { suppress: false },
    honoured: { suppress: true },
    notHonoured: { suppress: true, scope: LIMITED_SCOPE }
});

/**
 * Returns a sensitivity-category entry with the given code.
 * @param {string} code
 * @returns {{system: string, code: string}}
 */
function label(code) {
    return { system: SENSITIVITY_SYSTEM, code };
}

/**
 * Returns a copy of the fixture of the type with the given sensitivity labels put right after its
 * first security entry, so the labels are not the last entries.
 * @param {string} resourceType
 * @param {string[]} labels
 * @returns {Object}
 */
function resourceWithLabels(resourceType, labels) {
    const resource = deepcopy(FIXTURES[resourceType]);
    resource.meta.security.splice(1, 0, ...labels.map(label));
    return resource;
}

/**
 * Returns the headers of a service token, with the suppress header when asked.
 * @param {Object} params
 * @param {boolean} params.suppress
 * @param {string} [params.scope]
 * @param {string} [params.contentType]
 * @returns {Object<string, string>}
 */
function headersOf({ suppress, scope, contentType }) {
    const headers = getHeaders(scope);
    if (contentType) {
        headers['Content-Type'] = contentType;
    }
    return suppress ? { ...headers, [SENSITIVE_CATEGORY.SUPPRESS_HEADER]: 'true' } : headers;
}

/**
 * Reads a resource straight from the database.
 * @param {string} resourceType
 * @param {string} id
 * @returns {Promise<Object|null>}
 */
async function readStoredAsync(resourceType, id) {
    const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
    return await db
        .collection(`${resourceType}_4_0_0`)
        .findOne({ _uuid: id }, { projection: { _id: 0 } });
}

/**
 * Returns the sorted sensitivity label codes of a resource.
 * @param {Object|null} resource
 * @returns {string[]}
 */
function sensitivityCodes(resource) {
    return (resource?.meta?.security ?? [])
        .filter((entry) => entry.system === SENSITIVITY_SYSTEM)
        .map((entry) => entry.code)
        .sort();
}

/**
 * Waits until the post-request tasks of the request that produced the response are done.
 * @param {import('supertest').Response} resp
 * @returns {Promise<void>}
 */
async function waitForRequestAsync(resp) {
    await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId: getRequestId(resp) });
}

/**
 * Saves the resource with the honoured suppress header, so it is stored with the labels it
 * carries, and returns it as stored.
 * @param {import('supertest').SuperTest<import('supertest').Test>} request
 * @param {string} resourceType
 * @param {string[]} labels
 * @returns {Promise<Object>}
 */
async function seedAsync(request, resourceType, labels) {
    const resp = await request
        .post(`/4_0_0/${resourceType}/1/$merge`)
        .send(resourceWithLabels(resourceType, labels))
        .set(headersOf(HEADER.honoured));
    expect(resp.status).toBe(200);
    await waitForRequestAsync(resp);
    const stored = await readStoredAsync(resourceType, FIXTURES[resourceType].id);
    expect(sensitivityCodes(stored)).toEqual([...labels].sort());
    return stored;
}

/**
 * The update requests by operation. Each sends the given sensitivity labels together with a
 * status change: PUT and `$merge` in the body, PATCH by replacing `meta.security` with the
 * stored entries of other systems and the labels.
 */
const WRITES = Object.freeze({
    update: ({ request, resourceType, labels, header }) => {
        const body = resourceWithLabels(resourceType, labels);
        return request
            .put(`/4_0_0/${resourceType}/${body.id}`)
            .send({ ...body, status: 'amended' })
            .set(headersOf(header));
    },
    patch: ({ request, resourceType, labels, header, stored }) =>
        request
            .patch(`/4_0_0/${resourceType}/${stored.id}`)
            .send([
                {
                    op: 'replace',
                    path: '/meta/security',
                    value: [
                        ...stored.meta.security.filter((s) => s.system !== SENSITIVITY_SYSTEM),
                        ...labels.map(label)
                    ]
                },
                { op: 'replace', path: '/status', value: 'amended' }
            ])
            .set(headersOf({ ...header, contentType: 'application/json-patch+json' })),
    merge: ({ request, resourceType, labels, header }) => {
        const body = resourceWithLabels(resourceType, labels);
        return request
            .post(`/4_0_0/${resourceType}/$merge`)
            .send({ ...body, status: 'amended' })
            .set(headersOf(header));
    }
});

/**
 * Asserts the write succeeded, whatever its operation.
 * @param {string} operation
 * @param {import('supertest').Response} resp
 */
function expectWritten(operation, resp) {
    expect([200, 201]).toContain(resp.status);
    if (operation === 'merge') {
        const entry = Array.isArray(resp.body) ? resp.body[0] : resp.body;
        expect(entry.operationOutcome).toBeUndefined();
    }
}

/**
 * Expands rows of `[name, resourceType, seedLabels, bodyLabels, header, operations, expected]`
 * into one case per operation and pipeline mode.
 * @param {Array} table
 * @returns {Array}
 */
function casesOf(table) {
    return PIPELINE_MODES.flatMap((pipelineOperations) =>
        table.flatMap(([name, resourceType, seedLabels, bodyLabels, header, operations, expected]) =>
            operations.map((operation) => [
                operation,
                name,
                pipelineOperations || 'none',
                { resourceType, seedLabels, bodyLabels, header, expected, pipelineOperations }
            ])
        )
    );
}

describe('The sensitivity labels an update or create saves, for a caller that is not delegated', () => {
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
        process.env.WRITE_PIPELINE_OPERATIONS = '';
        hintSpy.mockRestore();
    });

    const ALL = ['update', 'patch', 'merge'];
    const NOT_MERGE = ['update', 'patch'];
    const DR = 'DiagnosticReport';
    const OBS = 'Observation';

    const untaggedTable = [
        ['drops the stored unclassified', DR, [MAMMO, UNCLASSIFIED], [MAMMO], HEADER.none, ALL, [MAMMO, UNCLASSIFIED]],
        ['adds unclassified', DR, [MAMMO], [MAMMO, UNCLASSIFIED], HEADER.none, ALL, [MAMMO]],
        [
            'drops the stored unclassified with the header not honoured',
            DR, [MAMMO, UNCLASSIFIED], [MAMMO], HEADER.notHonoured, ALL, [MAMMO, UNCLASSIFIED]
        ],
        ['adds unclassified with the header not honoured', DR, [MAMMO], [MAMMO, UNCLASSIFIED], HEADER.notHonoured, ALL, [MAMMO]],
        ['adds unclassified with the header honoured', DR, [MAMMO], [MAMMO, UNCLASSIFIED], HEADER.honoured, ALL, [MAMMO, UNCLASSIFIED]],
        ['drops the stored unclassified with the header honoured', DR, [MAMMO, UNCLASSIFIED], [MAMMO], HEADER.honoured, NOT_MERGE, [MAMMO]]
    ];

    test.each(casesOf(untaggedTable))(
        '%s of a type not tagged unclassified that %s (pipeline operations: %s)',
        async (operation, _name, _pipelineLabel, { resourceType, seedLabels, bodyLabels, header, expected, pipelineOperations }) => {
            const stored = await seedAsync(request, resourceType, seedLabels);
            process.env.WRITE_PIPELINE_OPERATIONS = pipelineOperations;

            const resp = await WRITES[operation]({ request, resourceType, labels: bodyLabels, header, stored });

            expectWritten(operation, resp);
            const saved = await readStoredAsync(resourceType, stored.id);
            expect(saved.status).toBe('amended');
            expect(sensitivityCodes(saved)).toEqual([...expected].sort());
        }
    );

    const taggedTable = [
        ['sends other labels onto a stored label', OBS, [MAMMO], [MAMMO, HIVST], HEADER.none, ALL, [UNCLASSIFIED]],
        ['sends no label onto a stored label', OBS, [MAMMO], [], HEADER.none, ALL, [UNCLASSIFIED]],
        ['sends a label and unclassified', OBS, [UNCLASSIFIED], [HIVST, UNCLASSIFIED], HEADER.none, ALL, [UNCLASSIFIED]],
        ['sends the stored label with the header not honoured', OBS, [MAMMO], [MAMMO], HEADER.notHonoured, ALL, [UNCLASSIFIED]],
        ['replaces the stored label with the header honoured', OBS, [MAMMO], [HIVST], HEADER.honoured, NOT_MERGE, [HIVST]],
        ['adds a label next to the stored one with the header honoured', OBS, [MAMMO], [HIVST], HEADER.honoured, ['merge'], [HIVST, MAMMO]],
        ['sends a label and unclassified with the header honoured', OBS, [MAMMO], [MAMMO, UNCLASSIFIED], HEADER.honoured, ALL, [MAMMO]],
        ['sends a label onto a stored unclassified with the header honoured', OBS, [UNCLASSIFIED], [HIVST], HEADER.honoured, ALL, [HIVST]],
        ['removes every label with the header honoured', OBS, [MAMMO], [], HEADER.honoured, NOT_MERGE, []]
    ];

    test.each(casesOf(taggedTable))(
        '%s of a type tagged unclassified that %s (pipeline operations: %s)',
        async (operation, _name, _pipelineLabel, { resourceType, seedLabels, bodyLabels, header, expected, pipelineOperations }) => {
            const stored = await seedAsync(request, resourceType, seedLabels);
            process.env.WRITE_PIPELINE_OPERATIONS = pipelineOperations;

            const resp = await WRITES[operation]({ request, resourceType, labels: bodyLabels, header, stored });

            expectWritten(operation, resp);
            const saved = await readStoredAsync(resourceType, stored.id);
            expect(saved.status).toBe('amended');
            expect(sensitivityCodes(saved)).toEqual([...expected].sort());
        }
    );

    const createCases = PIPELINE_MODES.flatMap((pipelineOperations) =>
        ['create', 'update', 'merge'].flatMap((operation) =>
            [
                ['no header', HEADER.none, [UNCLASSIFIED]],
                ['the header not honoured', HEADER.notHonoured, [UNCLASSIFIED]],
                ['the header honoured', HEADER.honoured, [MAMMO]]
            ].map(([name, header, expected]) => [
                operation, name, pipelineOperations || 'none', header, expected, pipelineOperations
            ])
        )
    );

    test.each(createCases)(
        '%s creating a type tagged unclassified with labels and unclassified in the body and %s (pipeline operations: %s)',
        async (operation, _name, _pipelineLabel, header, expected, pipelineOperations) => {
            process.env.WRITE_PIPELINE_OPERATIONS = pipelineOperations;
            const body = resourceWithLabels(OBS, [MAMMO, UNCLASSIFIED]);

            const sendByOperation = {
                create: () => request.post(`/4_0_0/${OBS}`).send(body).set(headersOf(header)),
                update: () => request.put(`/4_0_0/${OBS}/${body.id}`).send(body).set(headersOf(header)),
                merge: () => request.post(`/4_0_0/${OBS}/1/$merge`).send(body).set(headersOf(header))
            };

            const resp = await sendByOperation[operation]();

            expectWritten(operation, resp);
            await waitForRequestAsync(resp);
            const id = operation === 'create' ? resp.body.id : body.id;
            const saved = await readStoredAsync(OBS, id);
            expect(saved).not.toBeNull();
            expect(sensitivityCodes(saved)).toEqual(expected);
        }
    );

    const unchangedCases = PIPELINE_MODES.flatMap((pipelineOperations) =>
        [
            [OBS, [UNCLASSIFIED]],
            [DR, [UNCLASSIFIED, MAMMO]]
        ].flatMap(([resourceType, labels]) =>
            NOT_MERGE.map((operation) => [
                operation, resourceType, pipelineOperations || 'none', labels, pipelineOperations
            ])
        )
    );

    test.each(unchangedCases)(
        'an identical %s of a %s whose unclassified tag is not the last tag keeps the version (pipeline operations: %s)',
        async (operation, resourceType, _pipelineLabel, labels, pipelineOperations) => {
            const stored = await seedAsync(request, resourceType, labels);
            const unclassifiedIndex = stored.meta.security.findIndex(
                (s) => s.system === SENSITIVITY_SYSTEM && s.code === UNCLASSIFIED
            );
            expect(unclassifiedIndex).toBeGreaterThanOrEqual(0);
            expect(unclassifiedIndex).toBeLessThan(stored.meta.security.length - 1);
            const read = await request.get(`/4_0_0/${resourceType}/${stored.id}`).set(headersOf(HEADER.none));
            expect(read.status).toBe(200);
            process.env.WRITE_PIPELINE_OPERATIONS = pipelineOperations;

            const resp = operation === 'update'
                ? await request
                    .put(`/4_0_0/${resourceType}/${stored.id}`)
                    .send(read.body)
                    .set(headersOf(HEADER.none))
                : await request
                    .patch(`/4_0_0/${resourceType}/${stored.id}`)
                    .send([{ op: 'replace', path: '/status', value: stored.status }])
                    .set(headersOf({ ...HEADER.none, contentType: 'application/json-patch+json' }));

            expect(resp.status).toBe(200);
            await waitForRequestAsync(resp);
            const saved = await readStoredAsync(resourceType, stored.id);
            expect(saved.meta.versionId).toBe('1');
            expect(saved.meta.security).toEqual(stored.meta.security);
        }
    );
    const labelOnlyCases = PIPELINE_MODES.flatMap((pipelineOperations) =>
        [
            ['the stored labels', [MAMMO]],
            ['another label', [HIVST]]
        ].flatMap(([name, labels]) =>
            ALL.map((operation) => [operation, name, pipelineOperations || 'none', labels, pipelineOperations])
        )
    );

    test.each(labelOnlyCases)(
        'a %s of a tagged type stored with a label that sends only %s writes a new version with only unclassified (pipeline operations: %s)',
        async (operation, _name, _pipelineLabel, labels, pipelineOperations) => {
            const stored = await seedAsync(request, OBS, [MAMMO]);
            process.env.WRITE_PIPELINE_OPERATIONS = pipelineOperations;
            const sendByOperation = {
                update: () => request
                    .put(`/4_0_0/${OBS}/${stored.id}`)
                    .send(resourceWithLabels(OBS, labels))
                    .set(headersOf(HEADER.none)),
                patch: () => request
                    .patch(`/4_0_0/${OBS}/${stored.id}`)
                    .send([{ op: 'replace', path: '/status', value: stored.status }])
                    .set(headersOf({ ...HEADER.none, contentType: 'application/json-patch+json' })),
                merge: () => request
                    .post(`/4_0_0/${OBS}/$merge`)
                    .send(resourceWithLabels(OBS, labels))
                    .set(headersOf(HEADER.none))
            };

            const resp = await sendByOperation[operation]();

            expectWritten(operation, resp);
            await waitForRequestAsync(resp);
            const saved = await readStoredAsync(OBS, stored.id);
            expect(saved.meta.versionId).toBe('2');
            expect(sensitivityCodes(saved)).toEqual([UNCLASSIFIED]);
        }
    );

    /**
     * Returns the history copy of the deleted version of a resource.
     * @param {string} resourceType
     * @param {string} id
     * @returns {Promise<Object|null>}
     */
    async function readDeletedHistoryAsync(resourceType, id) {
        const db = await getTestContainer().mongoDatabaseManager.getResourceHistoryDbAsync();
        return await db
            .collection(`${resourceType}_4_0_0_History`)
            .findOne({ 'resource._uuid': id, 'request.method': 'DELETE' });
    }

    test('a DELETE of a tagged type keeps the labels of the deleted version in its history copy', async () => {
        const stored = await seedAsync(request, OBS, [MAMMO]);

        const resp = await request.delete(`/4_0_0/${OBS}/${stored.id}`).set(headersOf(HEADER.none));

        expect(resp.status).toBe(204);
        await waitForRequestAsync(resp);
        expect(await readStoredAsync(OBS, stored.id)).toBeNull();
        const history = await readDeletedHistoryAsync(OBS, stored.id);
        expect(history).not.toBeNull();
        expect(sensitivityCodes(history.resource)).toEqual([MAMMO]);
    });

    test('a $graph DELETE of a tagged type keeps the labels of the deleted version in its history copy', async () => {
        const patientResp = await request
            .post('/4_0_0/Patient/1/$merge')
            .send(deepcopy(patientFixture))
            .set(headersOf(HEADER.none));
        expect(patientResp.status).toBe(200);
        const stored = await seedAsync(request, OBS, [MAMMO]);

        const resp = await request
            .delete(`/4_0_0/Patient/${patientFixture.id}/$graph`)
            .set(headersOf(HEADER.none))
            .send(graphPatientToObservation);

        expect(resp.status).toBe(200);
        await waitForRequestAsync(resp);
        expect(await readStoredAsync(OBS, stored.id)).toBeNull();
        const history = await readDeletedHistoryAsync(OBS, stored.id);
        expect(history).not.toBeNull();
        expect(sensitivityCodes(history.resource)).toEqual([MAMMO]);
    });
});
