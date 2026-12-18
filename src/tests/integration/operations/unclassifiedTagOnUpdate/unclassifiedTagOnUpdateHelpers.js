const { expect } = require('@jest/globals');
const deepcopy = require('deepcopy');

const { getHeaders, getTestContainer, getRequestId } = require('../../common');
const { ConfigManager } = require('../../../../utils/configManager');
const { SENSITIVE_CATEGORY } = require('../../../../constants');

const observationFixture = require('./fixtures/observation.json');
const diagnosticReportFixture = require('./fixtures/diagnosticReport.json');

const SENSITIVITY_SYSTEM = SENSITIVE_CATEGORY.SYSTEM;
const UNCLASSIFIED = SENSITIVE_CATEGORY.UNCLASSIFIED_CODE;
const MAMMO = 'BWELL-SENS-MAMMO';
const HIVST = 'HL-SENS-HIVST';
const LIMITED_SCOPE = 'user/*.read user/*.write access/client.*';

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
 * into one case per operation.
 * @param {Array} table
 * @returns {Array}
 */
function casesOf(table) {
    return table.flatMap(([name, resourceType, seedLabels, bodyLabels, header, operations, expected]) =>
        operations.map((operation) => [
            operation,
            name,
            { resourceType, seedLabels, bodyLabels, header, expected }
        ])
    );
}

const ALL = ['update', 'patch', 'merge'];
const NOT_MERGE = ['update', 'patch'];
const DR = 'DiagnosticReport';
const OBS = 'Observation';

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

module.exports = {
    MockConfigManager,
    SENSITIVITY_SYSTEM,
    UNCLASSIFIED,
    MAMMO,
    HIVST,
    HEADER,
    ALL,
    NOT_MERGE,
    DR,
    OBS,
    label,
    resourceWithLabels,
    headersOf,
    readStoredAsync,
    sensitivityCodes,
    waitForRequestAsync,
    seedAsync,
    WRITES,
    expectWritten,
    casesOf,
    readDeletedHistoryAsync
};
