const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const deepcopy = require('deepcopy');

const { commonBeforeEach, commonAfterEach, createTestRequest, getHeaders, getGraphQLHeaders } = require('../../common');
const { DatabaseCursor } = require('../../../../dataLayer/databaseCursor');
const {
    MockConfigManager,
    SENSITIVITY_SYSTEM,
    UNCLASSIFIED,
    MAMMO,
    HIVST,
    HEADER,
    label,
    resourceWithLabels,
    headersOf,
    readStoredAsync,
    sensitivityCodes,
    waitForRequestAsync,
    seedAsync
} = require('./unclassifiedTagOnUpdateHelpers');

const OBS = 'Observation';
const CARE_TEAM = 'CareTeam';
const CARE_TEAM_ID = 'e2000000-0000-4000-8000-000000000002';
const CLASSIFIER_LABEL_ID = '6f1b3c2e-6a59-5d1e-9a4c-2f7d8e0b1a35';
const GRAPHQL_SCOPE = 'user/Patient.read user/Patient.write user/CareTeam.write user/Practitioner.read access/client.*';

/**
 * Tags Observation and CareTeam `unclassified` on write.
 */
class TaggedConfigManager extends MockConfigManager {
    get resourceTypesForUnclassifiedTagging() {
        return new Set([OBS, CARE_TEAM]);
    }
}

/**
 * Returns the document as stored, with its sensitivity label replaced in place by `MAMMO` sent
 * without an id, as a client that read the document and changed only its label sends it.
 * @param {Object} stored
 * @returns {Object}
 */
function withLabelSwapped(stored) {
    const body = deepcopy(stored);
    delete body._id;
    body.meta.security = body.meta.security.map((s) => (s.system === SENSITIVITY_SYSTEM ? label(MAMMO) : s));
    return body;
}

/**
 * Returns the `updatePreferredProviders` mutation for the synthetic care team with the given
 * sensitivity labels and name. The participant has an id and no nested array, so a resend matches
 * the stored entry.
 * @param {string[]} labels
 * @param {string} name
 * @returns {string}
 */
function careTeamMutation(labels, name) {
    const labelEntries = labels.map((code) => `{ system: "${SENSITIVITY_SYSTEM}", code: "${code}" }`).join('\n');
    return `mutation {
        updatePreferredProviders(
            patientId: "ct-patient-1"
            team: {
                resourceType: CareTeam
                id: "${CARE_TEAM_ID}"
                meta: {
                    source: "client"
                    security: [
                        { system: "https://www.icanbwell.com/access", code: "client" }
                        { system: "https://www.icanbwell.com/owner", code: "client" }
                        ${labelEntries}
                    ]
                }
                status: active
                name: "${name}"
                subject: "Patient/ct-patient-1"
                participant: [
                    { id: "synthetic-participant-1", member: "Practitioner/ct-pract-1" }
                ]
            }
        ) {
            id
        }
    }`;
}

/**
 * Sends the care team mutation and asserts it succeeded.
 * @param {import('supertest').SuperTest<import('supertest').Test>} request
 * @param {string[]} labels
 * @param {string} name
 * @returns {Promise<import('supertest').Response>}
 */
async function sendCareTeamAsync(request, labels, name) {
    const resp = await request
        .post('/$graphql')
        .send({ operationName: null, variables: {}, query: careTeamMutation(labels, name) })
        .set(getGraphQLHeaders(GRAPHQL_SCOPE));
    expect(resp.status).toBe(200);
    expect(resp.body.errors).toBeUndefined();
    return resp;
}

/**
 * Seeds the Patient and Practitioner the care team mutation needs.
 * @param {import('supertest').SuperTest<import('supertest').Test>} request
 * @returns {Promise<void>}
 */
async function seedCareTeamTargetsAsync(request) {
    const security = [
        { system: 'https://www.icanbwell.com/access', code: 'client' },
        { system: 'https://www.icanbwell.com/owner', code: 'client' }
    ];
    const resources = [
        {
            resourceType: 'Patient',
            id: 'ct-patient-1',
            meta: { source: 'http://clienthealth.org/provider', security },
            birthDate: '2000-01-01',
            gender: 'male',
            name: [{ use: 'usual', family: 'SYNTHETIC', given: ['CARETEAM'] }]
        },
        {
            resourceType: 'Practitioner',
            id: 'ct-pract-1',
            meta: { source: 'http://clienthealth.org/provider', security },
            name: [{ family: 'SYNTHETIC', given: ['PRACTITIONER'] }]
        }
    ];
    for (const resource of resources) {
        const resp = await request
            .post(`/4_0_0/${resource.resourceType}/1/$merge`)
            .send(resource)
            .set(getHeaders());
        expect(resp.status).toBe(200);
        await waitForRequestAsync(resp);
    }
}

/**
 * The write paths. Each creates its document with no label (so it is saved with only
 * `unclassified`) and sends a variant of it: `unchanged` (the client's own copy), `labelsOnly`
 * (the document as read with its label swapped) or `changed` (a field changed).
 */
const PATHS = Object.freeze({
    put: {
        resourceType: OBS,
        createAsync: (request) => request.post(`/4_0_0/${OBS}/$merge`).send(resourceWithLabels(OBS, [])).set(headersOf(HEADER.none)),
        sendAsync: ({ request, variant, stored, header }) => {
            const body = {
                unchanged: () => resourceWithLabels(OBS, []),
                labelsOnly: () => withLabelSwapped(stored),
                changed: () => ({ ...resourceWithLabels(OBS, []), status: 'amended' })
            }[variant]();
            return request.put(`/4_0_0/${OBS}/${stored.id}`).send(body).set(headersOf(header));
        }
    },
    patch: {
        resourceType: OBS,
        createAsync: (request) => request.post(`/4_0_0/${OBS}/$merge`).send(resourceWithLabels(OBS, [])).set(headersOf(HEADER.none)),
        sendAsync: ({ request, variant, stored, header }) => {
            const operations = {
                unchanged: () => [{ op: 'replace', path: '/status', value: stored.status }],
                labelsOnly: () => [{
                    op: 'replace',
                    path: '/meta/security',
                    value: [...stored.meta.security.filter((s) => s.system !== SENSITIVITY_SYSTEM), label(MAMMO)]
                }],
                changed: () => [{ op: 'replace', path: '/status', value: 'amended' }]
            }[variant]();
            return request
                .patch(`/4_0_0/${OBS}/${stored.id}`)
                .send(operations)
                .set(headersOf({ ...header, contentType: 'application/json-patch+json' }));
        }
    },
    merge: {
        resourceType: OBS,
        createAsync: (request) => request.post(`/4_0_0/${OBS}/$merge`).send(resourceWithLabels(OBS, [])).set(headersOf(HEADER.none)),
        sendAsync: ({ request, variant, stored, header }) => {
            const body = {
                unchanged: () => resourceWithLabels(OBS, []),
                labelsOnly: () => withLabelSwapped(stored),
                changed: () => ({ ...resourceWithLabels(OBS, []), status: 'amended' })
            }[variant]();
            return request.post(`/4_0_0/${OBS}/$merge`).send(body).set(headersOf(header));
        }
    },
    mergeNotSmart: {
        resourceType: OBS,
        createAsync: (request) => request.post(`/4_0_0/${OBS}/$merge`).send(resourceWithLabels(OBS, [])).set(headersOf(HEADER.none)),
        sendAsync: ({ request, variant, stored, header }) => {
            const body = {
                unchanged: () => resourceWithLabels(OBS, []),
                labelsOnly: () => withLabelSwapped(stored),
                changed: () => ({ ...resourceWithLabels(OBS, []), status: 'amended' })
            }[variant]();
            return request.post(`/4_0_0/${OBS}/$merge?smartMerge=false`).send(body).set(headersOf(header));
        }
    },
    graphql: {
        resourceType: CARE_TEAM,
        createAsync: async (request) => {
            await seedCareTeamTargetsAsync(request);
            return await sendCareTeamAsync(request, [], 'Synthetic Care Team');
        },
        sendAsync: ({ request, variant }) => ({
            unchanged: () => sendCareTeamAsync(request, [], 'Synthetic Care Team'),
            labelsOnly: () => sendCareTeamAsync(request, [MAMMO], 'Synthetic Care Team'),
            changed: () => sendCareTeamAsync(request, [], 'Other Synthetic Care Team')
        }[variant]())
    }
});

/**
 * Returns the id of the document the path writes.
 * @param {string} resourceType
 * @returns {string}
 */
const idOf = (resourceType) => (resourceType === CARE_TEAM ? CARE_TEAM_ID : resourceWithLabels(OBS, []).id);

describe('An unchanged or labels-only write onto a document the classifier labelled, for a caller that is not delegated', () => {
    let request;
    let hintSpy;

    beforeEach(async () => {
        hintSpy = jest.spyOn(DatabaseCursor.prototype, 'hint').mockReturnThis();
        await commonBeforeEach();
        request = await createTestRequest((c) => {
            c.register('configManager', () => new TaggedConfigManager());
            return c;
        });
    });

    afterEach(async () => {
        await commonAfterEach();
        hintSpy.mockRestore();
    });

    /**
     * Creates the path's document, then writes back what the classifier writes: an honoured
     * `$merge` that removes `unclassified` by its id and adds `HIVST` with an id of its own.
     * Returns the document as stored after the classifier, version 2.
     * @param {Object} path
     * @returns {Promise<Object>}
     */
    async function createAndClassifyAsync(path) {
        const created = await path.createAsync(request);
        await waitForRequestAsync(created);
        const id = idOf(path.resourceType);
        const version1 = await readStoredAsync(path.resourceType, id);
        expect(sensitivityCodes(version1)).toEqual([UNCLASSIFIED]);
        const unclassified = version1.meta.security.find(
            (s) => s.system === SENSITIVITY_SYSTEM && s.code === UNCLASSIFIED
        );
        const writeBack = await request
            .post(`/4_0_0/${path.resourceType}/$merge`)
            .send({
                resourceType: path.resourceType,
                id,
                meta: { security: [{ id: CLASSIFIER_LABEL_ID, ...label(HIVST) }, { id: `${unclassified.id}-delete` }] }
            })
            .set(headersOf(HEADER.honoured));
        await waitForRequestAsync(writeBack);
        const version2 = await readStoredAsync(path.resourceType, id);
        expect(version2.meta.versionId).toBe('2');
        expect(sensitivityCodes(version2)).toEqual([HIVST]);
        return version2;
    }

    const rows = [
        ['unchanged', '2', [HIVST]],
        ['labelsOnly', '2', [HIVST]],
        ['changed', '3', [UNCLASSIFIED]]
    ];
    const cases = Object.keys(PATHS).flatMap((pathName) => rows.map((row) => [pathName, ...row]));

    test.each(cases)(
        'a %s write that is %s, with no header, saves version %s with labels %j',
        async (pathName, variant, versionId, codes) => {
            const path = PATHS[pathName];
            const stored = await createAndClassifyAsync(path);

            const resp = await path.sendAsync({ request, variant, stored, header: HEADER.none });

            expect([200, 201]).toContain(resp.status);
            await waitForRequestAsync(resp);
            const saved = await readStoredAsync(path.resourceType, stored.id);
            expect(saved.meta.versionId).toBe(versionId);
            expect(sensitivityCodes(saved)).toEqual(codes);
        }
    );

    test.each([
        ['put', (body) => request.put(`/4_0_0/${OBS}/${body.id}`)],
        ['mergeNotSmart', () => request.post(`/4_0_0/${OBS}/$merge?smartMerge=false`)]
    ])(
        'a %s of the document as read, whose label is not its last entry, keeps the version and the label',
        async (_pathName, requestFor) => {
            const stored = await seedAsync(request, OBS, [HIVST]);
            const labelIndex = stored.meta.security.findIndex((s) => s.system === SENSITIVITY_SYSTEM);
            expect(labelIndex).toBeLessThan(stored.meta.security.length - 1);
            const body = deepcopy(stored);

            const resp = await requestFor(body).send(body).set(headersOf(HEADER.none));

            expect([200, 201]).toContain(resp.status);
            await waitForRequestAsync(resp);
            const saved = await readStoredAsync(OBS, stored.id);
            expect(saved.meta.versionId).toBe('1');
            expect(sensitivityCodes(saved)).toEqual([HIVST]);
        }
    );

    test.each([
        ['put', [MAMMO]],
        ['patch', [MAMMO]],
        ['merge', [MAMMO, HIVST].sort()]
    ])('a labels-only %s with the header honoured writes a version with the sent labels', async (pathName, codes) => {
        const path = PATHS[pathName];
        const stored = await createAndClassifyAsync(path);

        const resp = await path.sendAsync({ request, variant: 'labelsOnly', stored, header: HEADER.honoured });

        expect([200, 201]).toContain(resp.status);
        await waitForRequestAsync(resp);
        const saved = await readStoredAsync(path.resourceType, stored.id);
        expect(saved.meta.versionId).toBe('3');
        expect(sensitivityCodes(saved)).toEqual(codes);
    });
});
