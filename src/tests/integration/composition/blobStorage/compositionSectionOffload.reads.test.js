const { afterAll, afterEach, beforeAll, beforeEach, describe, expect, jest, test } = require('@jest/globals');

const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeaders,
    getHeadersWithScopeAndGroups,
    getTestContainer,
    mockHttpContext
} = require('../../common');
const {
    applyBlobStorageEnv,
    restoreBlobStorageEnv,
    registerMockClients,
    resetMockBuckets,
    drainPostRequestAsync
} = require('../../binary/blobStorage/blobStorageTestSetup');
const metrics = require('../../../../utils/metrics');

const THRESHOLD_BYTES = 4000;

const section = (key, size) => ({
    title: `Section ${key}`,
    code: { coding: [{ system: 'http://loinc.org', code: '10160-0' }] },
    text: { status: 'generated', div: `<div>${key.repeat(size)}</div>` }
});

const composition = (id, sections) => ({
    resourceType: 'Composition',
    id,
    meta: {
        source: 'https://test.example.com/source',
        security: [
            { system: 'https://www.icanbwell.com/owner', code: 'test' },
            { system: 'https://www.icanbwell.com/access', code: 'test' },
            { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'test' }
        ]
    },
    status: 'final',
    type: { text: 'Summary' },
    date: '2024-01-01T00:00:00.000Z',
    author: [{ reference: 'Practitioner/synthetic-author' }],
    title: `Composition ${id}`,
    section: sections
});

describe('Composition section offload: reads, search and tenant isolation', () => {
    let savedEnv;
    let savedComposition;
    let requestId;

    beforeAll(() => {
        savedEnv = applyBlobStorageEnv();
        savedComposition = {
            COMPOSITION_SECTION_OFFLOAD_ENABLED: process.env.COMPOSITION_SECTION_OFFLOAD_ENABLED,
            COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES: process.env.COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES
        };
        process.env.COMPOSITION_SECTION_OFFLOAD_ENABLED = '1';
        process.env.COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES = String(THRESHOLD_BYTES);
    });

    afterAll(() => {
        restoreBlobStorageEnv(savedEnv);
        restoreBlobStorageEnv(savedComposition);
    });

    beforeEach(async () => {
        await commonBeforeEach();
        requestId = mockHttpContext();
        resetMockBuckets(getTestContainer());
    });

    afterEach(async () => {
        await commonAfterEach();
        jest.restoreAllMocks();
    });

    const seed = async (request) => {
        for (const [id, sections] of [
            ['comp-offloaded', [section('a', 6000), section('b', 6000)]],
            ['comp-inline', [section('c', 10)]]
        ]) {
            await request.put(`/4_0_0/Composition/${id}`).send(composition(id, sections)).set(getHeaders()).expect(201);
            await drainPostRequestAsync(getTestContainer(), requestId);
        }
    };

    const search = async (request, query) =>
        (await request.get(`/4_0_0/Composition?_bundle=1&${query}`).set(getHeaders()).expect(200)).body;

    const hasBlobMeta = (body) => JSON.stringify(body).includes('_blobMeta');

    test('a search on section returns the warning entry (search.mode = outcome) and counts it', async () => {
        const request = await createTestRequest(registerMockClients);
        await seed(request);
        const counter = jest.spyOn(metrics.compositionSectionSearchWarningCounter, 'add');

        const bundle = await search(request, 'section=http://loinc.org|10160-0');

        const outcomes = bundle.entry.filter((e) => e.search && e.search.mode === 'outcome');
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0].resource.resourceType).toBe('OperationOutcome');
        expect(outcomes[0].resource.issue[0].severity).toBe('warning');
        expect(counter).toHaveBeenCalledTimes(1);
        // the inline Composition matches; the offloaded one cannot
        const matched = bundle.entry.filter((e) => e.resource.resourceType === 'Composition' && !e.search);
        expect(matched.map((e) => e.resource.id)).toStrictEqual(['comp-inline']);
    });

    test.each([
        ['a search on entry', 'entry=Condition/1'],
        ['a search on section as well as other parameters', 'status=final&section=http://loinc.org|10160-0']
    ])('%s also returns the warning', async (_name, query) => {
        const request = await createTestRequest(registerMockClients);
        await seed(request);

        const bundle = await search(request, query);

        expect(bundle.entry.filter((e) => e.search && e.search.mode === 'outcome')).toHaveLength(1);
    });

    test('a search that does not use section or entry has no warning and does not count', async () => {
        const request = await createTestRequest(registerMockClients);
        await seed(request);
        const counter = jest.spyOn(metrics.compositionSectionSearchWarningCounter, 'add');

        const bundle = await search(request, 'status=final');

        expect(bundle.entry.some((e) => e.search && e.search.mode === 'outcome')).toBe(false);
        expect(bundle.entry.filter((e) => e.resource.resourceType === 'Composition')).toHaveLength(2);
        expect(counter).not.toHaveBeenCalled();
    });

    test('search returns the full section of an offloaded Composition and never _blobMeta', async () => {
        const request = await createTestRequest(registerMockClients);
        await seed(request);

        const bundle = await search(request, 'status=final');

        const offloaded = bundle.entry.find((e) => e.resource.id === 'comp-offloaded').resource;
        expect(offloaded.section).toHaveLength(2);
        expect(offloaded.section[1].text.div.length).toBeGreaterThan(6000);
        expect(hasBlobMeta(bundle)).toBe(false);
    });

    test.each([
        ['_elements=section projects the sidecar, so the section is returned', '_elements=id,section', true],
        ['_elements=title does not return a section', '_elements=id,title', false]
    ])('%s', async (_name, query, hasSection) => {
        const request = await createTestRequest(registerMockClients);
        await seed(request);
        const downloads = jest.spyOn(getTestContainer().base64FieldCloudStorageClient, 'downloadAsync');

        const bundle = await search(request, `status=final&${query}`);

        const offloaded = bundle.entry.find((e) => e.resource.id === 'comp-offloaded').resource;
        expect(Boolean(offloaded.section)).toBe(hasSection);
        expect(downloads).toHaveBeenCalledTimes(hasSection ? 1 : 0);
        expect(hasBlobMeta(bundle)).toBe(false);
    });

    test('read, vread and history never return _blobMeta', async () => {
        const request = await createTestRequest(registerMockClients);
        await seed(request);
        const id = 'comp-offloaded';

        const read = (await request.get(`/4_0_0/Composition/${id}`).set(getHeaders()).expect(200)).body;
        const vread = (await request.get(`/4_0_0/Composition/${id}/_history/1`).set(getHeaders()).expect(200)).body;
        const history = (await request.get(`/4_0_0/Composition/${id}/_history`).set(getHeaders()).expect(200)).body;

        for (const body of [read, vread, history]) {
            expect(hasBlobMeta(body)).toBe(false);
        }
        expect(read.section).toHaveLength(2);
        expect(vread.section).toHaveLength(2);
    });

    test('another tenant cannot read an offloaded Composition, and nothing is downloaded for it', async () => {
        const request = await createTestRequest(registerMockClients);
        await seed(request);
        const downloads = jest.spyOn(getTestContainer().base64FieldCloudStorageClient, 'downloadAsync');
        const otherTenant = getHeadersWithScopeAndGroups({ scope: 'user/*.read access/othertenant.*' });

        const read = await request.get('/4_0_0/Composition/comp-offloaded').set(otherTenant);
        const found = (await request.get('/4_0_0/Composition?_bundle=1&status=final').set(otherTenant).expect(200)).body;
        const history = await request.get('/4_0_0/Composition/comp-offloaded/_history').set(otherTenant);

        expect(read.status).toBe(404);
        expect((found.entry || []).filter((e) => e.resource.resourceType === 'Composition')).toHaveLength(0);
        expect([403, 404]).toContain(history.status);
        expect(downloads).not.toHaveBeenCalled();
    });
});
