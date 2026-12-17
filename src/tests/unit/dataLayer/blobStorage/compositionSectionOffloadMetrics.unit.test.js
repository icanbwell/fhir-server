const { describe, test, expect, beforeEach, afterEach, jest } = require('@jest/globals');
// One distinct instrument per name: with no meter provider every instrument is the same shared no-op.
jest.mock('@opentelemetry/api', () => {
    const actual = jest.requireActual('@opentelemetry/api');
    const meter = {
        createCounter: jest.fn(() => ({ add: jest.fn() })),
        createUpDownCounter: jest.fn(() => ({ add: jest.fn() })),
        createHistogram: jest.fn(() => ({ record: jest.fn() })),
        createObservableGauge: jest.fn(() => ({})),
        addBatchObservableCallback: jest.fn()
    };
    return { ...actual, metrics: { ...actual.metrics, getMeter: jest.fn(() => meter) } };
});

const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { HydrateBudget } = require('../../../../dataLayer/hydrateBudget');
const { BLOB_OP } = require('../../../../constants');
const { MockS3Client } = require('../../../integration/export/mocks/s3Client');
const { ConfigManager } = require('../../../../utils/configManager');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');
const metrics = require('../../../../utils/metrics');

const THRESHOLD_BYTES = 2000;
const ENV_KEYS = [
    'BASE64_FIELD_CLOUD_STORAGE_ENABLED', 'COMPOSITION_SECTION_OFFLOAD_ENABLED',
    'COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES'
];

function makeManager () {
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.COMPOSITION_SECTION_OFFLOAD_ENABLED = 'true';
    process.env.COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES = String(THRESHOLD_BYTES);
    const client = new MockS3Client({ bucketName: 'b', region: 'us-east-1' });
    const mgr = new Base64DataManager({
        base64FieldCloudStorageClient: client,
        historyResourceCloudStorageClient: client,
        configManager: new ConfigManager(),
        requestSpecificCache: new RequestSpecificCache(),
        preSaveManager: new PreSaveManager({ preSaveHandlers: [] })
    });
    mgr.resourcePaths = { ...mgr.resourcePaths, Composition: [{ dataPath: '/section', blobMetaPath: '/_blobMeta' }] };
    return { mgr, client };
}

const bigSection = () => Array.from({ length: 60 }, (_, i) => ({
    title: `section ${i}`,
    entry: [{ reference: `Condition/00000000-0000-0000-0000-${String(i).padStart(12, '0')}` }]
}));
const make = (section, extra = {}) => ({
    resourceType: 'Composition', id: 'c1', _uuid: 'uuid-c1', meta: {}, status: 'final', section, ...extra
});
const stored = (blobMeta) => {
    const r = make(undefined, { _blobMeta: blobMeta });
    delete r.section;
    return r;
};

describe('Composition section offload metrics', () => {
    const original = {};
    let spies;
    beforeEach(() => {
        ENV_KEYS.forEach((k) => { original[k] = process.env[k]; });
        spies = {
            offload: metrics.resourceOffloadCounter.add,
            bytes: metrics.resourceOffloadBytesHistogram.record,
            bson: metrics.resourceOffloadBsonBytesHistogram.record,
            duration: metrics.resourceHydrateDurationHistogram.record,
            missing: metrics.resourceHydrateMissingCounter.add,
            failed: metrics.resourceHydrateFailedCounter.add,
            budget: metrics.resourceHydrateBudgetExceededCounter.add,
            shadow: metrics.resourceOffloadInlineShadowCounter.add
        };
        Object.values(spies).forEach((spy) => spy.mockClear());
    });
    afterEach(() => {
        ENV_KEYS.forEach((k) => {
            if (original[k] === undefined) delete process.env[k]; else process.env[k] = original[k];
        });
    });

    test('an offload counts the outcome and records the sizes with resource_type and outcome labels only', async () => {
        const { mgr } = makeManager();

        await mgr.transformAsync(make(bigSection()), BLOB_OP.INSERT, { requestId: 'r1' });

        expect(spies.offload).toHaveBeenCalledWith(1, { resource_type: 'Composition', outcome: 'offloaded' });
        expect(spies.bytes).toHaveBeenCalledWith(expect.any(Number), { resource_type: 'Composition' });
        expect(spies.bson).toHaveBeenCalledWith(
            expect.any(Number), { resource_type: 'Composition', outcome: 'offloaded' }
        );
    });

    test('a small section counts as inline and uploads nothing', async () => {
        const { mgr } = makeManager();

        await mgr.transformAsync(make([{ title: 'small' }]), BLOB_OP.INSERT, { requestId: 'r1' });

        expect(spies.offload).toHaveBeenCalledWith(1, { resource_type: 'Composition', outcome: 'inline' });
        expect(spies.bytes).not.toHaveBeenCalled();
    });

    test('identical content on $merge counts as unchanged', async () => {
        const { mgr } = makeManager();
        const first = make(bigSection());
        await mgr.transformAsync(first, BLOB_OP.INSERT, { requestId: 'r1' });
        spies.offload.mockClear();

        await mgr.transformAsync(make(bigSection(), { _blobMeta: first._blobMeta }), BLOB_OP.INSERT, { requestId: 'r2' });

        expect(spies.offload).toHaveBeenCalledWith(1, { resource_type: 'Composition', outcome: 'unchanged' });
    });

    test('a hydrate records the s3_fetch and parse stages', async () => {
        const { mgr } = makeManager();
        const written = make(bigSection());
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });

        await mgr.transformAsync(stored(written._blobMeta), BLOB_OP.RETRIEVE, { requestId: 'r2' });

        const stages = spies.duration.mock.calls.map((c) => c[1].stage);
        expect(stages).toEqual(expect.arrayContaining(['s3_fetch', 'parse']));
        spies.duration.mock.calls.forEach((c) => expect(Object.keys(c[1]).sort()).toEqual(['resource_type', 'stage']));
    });

    test('a missing object counts as missing', async () => {
        const { mgr, client } = makeManager();
        const written = make(bigSection());
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        Object.keys(client.uploadedData).forEach((k) => delete client.uploadedData[k]);

        await expect(mgr.transformAsync(stored(written._blobMeta), BLOB_OP.RETRIEVE, { requestId: 'r2' }))
            .rejects.toMatchObject({ statusCode: 500 });

        expect(spies.missing).toHaveBeenCalledWith(1, { resource_type: 'Composition' });
        expect(spies.failed).not.toHaveBeenCalled();
    });

    test('a download error counts as failed', async () => {
        const { mgr, client } = makeManager();
        const written = make(bigSection());
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        client.downloadAsync = () => { throw new Error('socket hang up'); };

        await expect(mgr.transformAsync(stored(written._blobMeta), BLOB_OP.RETRIEVE, { requestId: 'r2' }))
            .rejects.toMatchObject({ statusCode: 503 });

        expect(spies.failed).toHaveBeenCalledWith(1, { resource_type: 'Composition' });
        expect(spies.missing).not.toHaveBeenCalled();
    });

    test('a read over the hydrate budget counts as budget exceeded', async () => {
        const { mgr } = makeManager();
        const written = make(bigSection());
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        const hydrateBudget = new HydrateBudget({ limitBytes: 1024, heapFactor: 4 });

        await expect(mgr.transformAsync(
            stored(written._blobMeta), BLOB_OP.RETRIEVE, { requestId: 'r2' }, { hydrateBudget }
        )).rejects.toMatchObject({ statusCode: 413 });

        expect(spies.budget).toHaveBeenCalledWith(1, { resource_type: 'Composition' });
    });

    test('an inline value beside the sidecar counts as an inline shadow', async () => {
        const { mgr } = makeManager();
        const written = make(bigSection());
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });

        await mgr.transformAsync(
            make([{ title: 'stale' }], { _blobMeta: written._blobMeta }), BLOB_OP.RETRIEVE, { requestId: 'r2' }
        );

        expect(spies.shadow).toHaveBeenCalledWith(1, { resource_type: 'Composition' });
    });
});
