const { describe, test, expect, beforeEach, afterEach } = require('@jest/globals');
const { BSON } = require('mongodb');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { HydrateBudget } = require('../../../../dataLayer/hydrateBudget');
const { canonicalStringify } = require('../../../../dataLayer/leafCodec');
const { BLOB_OP } = require('../../../../constants');
const { MockS3Client } = require('../../../integration/export/mocks/s3Client');
const { ConfigManager } = require('../../../../utils/configManager');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');
const { HistoryKafkaProducer } = require('../../../../dataLayer/historyKafkaProducer');

const COMPOSITION_CONFIG = [{ dataPath: '/section', blobMetaPath: '/_blobMeta' }];
const THRESHOLD_BYTES = 2000;
const ENV_KEYS = [
    'BASE64_FIELD_CLOUD_STORAGE_ENABLED', 'COMPOSITION_SECTION_OFFLOAD_ENABLED',
    'COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', 'COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES',
    'BASE64_FIELD_DATA_THRESHOLD_KB', 'COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR'
];

function makeManager ({ offloadEnabled = true, thresholdBytes = THRESHOLD_BYTES } = {}) {
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.COMPOSITION_SECTION_OFFLOAD_ENABLED = offloadEnabled ? 'true' : 'false';
    process.env.COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES = String(thresholdBytes);
    const client = new MockS3Client({ bucketName: 'b', region: 'us-east-1' });
    const mgr = new Base64DataManager({
        base64FieldCloudStorageClient: client,
        historyResourceCloudStorageClient: client,
        configManager: new ConfigManager(),
        requestSpecificCache: new RequestSpecificCache(),
        preSaveManager: new PreSaveManager({ preSaveHandlers: [] })
    });
    mgr.resourcePaths = { ...mgr.resourcePaths, Composition: COMPOSITION_CONFIG };
    return { mgr, client };
}

const bigSection = (n = 60) => Array.from({ length: n }, (_, i) => ({
    title: `section ${i}`,
    entry: [{ reference: `Condition/00000000-0000-0000-0000-${String(i).padStart(12, '0')}` }]
}));
const smallSection = () => [{ title: 'small', entry: [{ reference: 'Condition/1' }] }];
const makeComposition = (section, extra = {}) => ({
    resourceType: 'Composition', id: 'c1', _uuid: 'uuid-c1', meta: {}, status: 'final', section, ...extra
});

describe('Base64DataManager: Composition section offload', () => {
    const original = {};
    beforeEach(() => ENV_KEYS.forEach((k) => { original[k] = process.env[k]; }));
    afterEach(() => ENV_KEYS.forEach((k) => {
        if (original[k] === undefined) delete process.env[k]; else process.env[k] = original[k];
    }));

    test('a section over the BSON threshold is stored as canonical JSON with a sidecar and no inline section', async () => {
        const { mgr, client } = makeManager();
        const section = bigSection();
        const resource = makeComposition(section);

        await mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r1' });

        expect(resource.section).toBeUndefined();
        expect(resource._blobMeta.hash).toBeTruthy();
        const key = `Composition_4_0_0/uuid-c1/${resource._blobMeta.lastUpdated.getTime()}`;
        expect(client.uploadedData[key]).toBe(canonicalStringify(section));
        expect(resource._blobMeta.rawSize).toBe(Math.ceil(Buffer.byteLength(canonicalStringify(section)) / 1024));
    });

    test('a section under the threshold stays inline with no S3 call', async () => {
        const { mgr, client } = makeManager();
        const resource = makeComposition(smallSection());

        await mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r1' });

        expect(resource.section).toStrictEqual(smallSection());
        expect(resource._blobMeta).toBeUndefined();
        expect(Object.keys(client.uploadedData)).toHaveLength(0);
    });

    test('a large field other than section with a small section does not trigger an offload', async () => {
        const { mgr, client } = makeManager();
        const resource = makeComposition(smallSection(), { title: 'x'.repeat(THRESHOLD_BYTES * 2) });

        await mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r1' });

        expect(resource._blobMeta).toBeUndefined();
        expect(Object.keys(client.uploadedData)).toHaveLength(0);
    });

    test('the gate counts BSON bytes: a section under the threshold as JSON but over it as BSON is offloaded', async () => {
        const { mgr } = makeManager();
        // many tiny elements: BSON pays a type byte and a key per array element
        const section = Array.from({ length: 200 }, () => ({ a: 1 }));
        expect(Buffer.byteLength(JSON.stringify(section))).toBeLessThan(THRESHOLD_BYTES);
        const resource = makeComposition(section);

        await mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r1' });

        expect(resource._blobMeta).toBeDefined();
    });

    test.each([
        ['at the threshold', 0, true],
        ['one byte under the threshold', 1, false]
    ])('the gate is inclusive: a section %s', async (_name, headroom, offloaded) => {
        const section = bigSection(5);
        const bsonBytes = BSON.calculateObjectSize({ section });
        const { mgr } = makeManager({ thresholdBytes: bsonBytes + headroom });
        const resource = makeComposition(section);

        await mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r1' });

        expect(resource._blobMeta !== undefined).toBe(offloaded);
        expect(resource.section === undefined).toBe(offloaded);
    });

    test('a section that could never be hydrated within the budget is refused on write with a 413', async () => {
        process.env.COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES = '1000';
        const { mgr, client } = makeManager();
        const resource = makeComposition(bigSection());

        await expect(mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r1' }))
            .rejects.toMatchObject({ statusCode: 413 });
        expect(Object.keys(client.uploadedData)).toHaveLength(0);
    });

    test.each([
        ['exactly at the budget', 0, true],
        ['one KiB over the budget', -1024, false]
    ])('the write ceiling is checked in the KiB the read charges: a section %s', async (_name, delta, accepted) => {
        const section = bigSection();
        const kib = Math.ceil(Buffer.byteLength(canonicalStringify(section)) / 1024);
        process.env.COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR = '4';
        process.env.COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES = String(kib * 1024 * 4 + delta);
        const { mgr, client } = makeManager();
        const write = mgr.transformAsync(makeComposition(section), BLOB_OP.INSERT, { requestId: 'r1' });

        if (accepted) {
            await write;
            expect(Object.keys(client.uploadedData)).toHaveLength(1);
        } else {
            await expect(write).rejects.toMatchObject({ statusCode: 413 });
        }
    });

    test('with the flag off a new large section is left inline', async () => {
        const { mgr, client } = makeManager({ offloadEnabled: false });
        const resource = makeComposition(bigSection());

        await mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r1' });

        expect(resource.section).toHaveLength(60);
        expect(resource._blobMeta).toBeUndefined();
        expect(Object.keys(client.uploadedData)).toHaveLength(0);
    });

    test.each([
        ['the flag on', true],
        ['the flag off', false]
    ])('sticky: an offloaded section stays in S3 after it shrinks (%s)', async (_name, offloadEnabled) => {
        const { mgr, client } = makeManager({ offloadEnabled });
        const first = makeComposition(bigSection());
        // first write needs the flag on
        const writer = offloadEnabled ? mgr : makeManager().mgr;
        writer.base64FieldCloudStorageClient = client;
        writer.historyResourceCloudStorageClient = client;
        await writer.transformAsync(first, BLOB_OP.INSERT, { requestId: 'r1' });
        const shrunk = makeComposition(smallSection(), { _blobMeta: first._blobMeta });

        await mgr.transformAsync(shrunk, BLOB_OP.INSERT, { requestId: 'r2', alwaysCreateNew: true }, { alwaysCreateNew: true });

        expect(shrunk.section).toBeUndefined();
        expect(shrunk._blobMeta).toBeDefined();
        const key = `Composition_4_0_0/uuid-c1/${shrunk._blobMeta.lastUpdated.getTime()}`;
        expect(client.uploadedData[key]).toBe(canonicalStringify(smallSection()));
    });

    test('explicit removal of an offloaded section clears the sidecar', async () => {
        const { mgr } = makeManager();
        const first = makeComposition(bigSection());
        await mgr.transformAsync(first, BLOB_OP.INSERT, { requestId: 'r1' });
        const removed = makeComposition(undefined, { _blobMeta: first._blobMeta });
        delete removed.section;

        await mgr.transformAsync(removed, BLOB_OP.INSERT, { requestId: 'r2' }, { alwaysCreateNew: true });

        expect(removed._blobMeta).toBeUndefined();
    });

    test('identical content on $merge is a hash-skip: no second upload', async () => {
        const { mgr, client } = makeManager();
        const first = makeComposition(bigSection());
        await mgr.transformAsync(first, BLOB_OP.INSERT, { requestId: 'r1' });
        const uploads = Object.keys(client.uploadedData).length;
        const again = makeComposition(bigSection(), { _blobMeta: first._blobMeta });

        await mgr.transformAsync(again, BLOB_OP.INSERT, { requestId: 'r2' });

        expect(Object.keys(client.uploadedData)).toHaveLength(uploads);
        expect(again.section).toBeUndefined();
    });

    test('RETRIEVE puts the stored section back, parsed', async () => {
        const { mgr } = makeManager();
        const section = bigSection();
        const written = makeComposition(section);
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        const stored = makeComposition(undefined, { _blobMeta: written._blobMeta });
        delete stored.section;

        await mgr.transformAsync(stored, BLOB_OP.RETRIEVE, { requestId: 'r2' });

        expect(stored.section).toStrictEqual(JSON.parse(canonicalStringify(section)));
    });

    test('a history read downloads the version object by its hash', async () => {
        const { mgr, client } = makeManager();
        const section = bigSection();
        const written = makeComposition(section);
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        const { hash } = written._blobMeta;
        client.uploadedData[`Composition_4_0_0_History/uuid-c1/${hash}`] = canonicalStringify(section);
        const version = makeComposition(undefined, { _blobMeta: written._blobMeta });
        delete version.section;

        await mgr.transformAsync(version, BLOB_OP.RETRIEVE, undefined, { historyRead: true });

        expect(version.section).toStrictEqual(JSON.parse(canonicalStringify(section)));
    });

    test('RETRIEVE ignores an inline value beside the sidecar: the S3 copy wins', async () => {
        const { mgr } = makeManager();
        const section = bigSection();
        const written = makeComposition(section);
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        const stored = makeComposition([{ title: 'stale inline copy' }], { _blobMeta: written._blobMeta });

        await mgr.transformAsync(stored, BLOB_OP.RETRIEVE, { requestId: 'r2' });

        expect(stored.section).toHaveLength(60);
    });

    test('a missing object fails the read with a 500 and never returns the Composition without section', async () => {
        const { mgr, client } = makeManager();
        const written = makeComposition(bigSection());
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        Object.keys(client.uploadedData).forEach((k) => delete client.uploadedData[k]);
        const stored = makeComposition(undefined, { _blobMeta: written._blobMeta });
        delete stored.section;

        await expect(mgr.transformAsync(stored, BLOB_OP.RETRIEVE, { requestId: 'r2' }))
            .rejects.toMatchObject({ statusCode: 500 });
    });

    test('a download failure is a retryable 503 with Retry-After seconds', async () => {
        const { mgr, client } = makeManager();
        const written = makeComposition(bigSection());
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        client.downloadAsync = () => { throw new Error('socket hang up'); };
        const stored = makeComposition(undefined, { _blobMeta: written._blobMeta });
        delete stored.section;

        await expect(mgr.transformAsync(stored, BLOB_OP.RETRIEVE, { requestId: 'r2' }))
            .rejects.toMatchObject({ statusCode: 503, retryAfterSeconds: expect.any(Number) });
    });

    test('stored content that is not valid JSON fails the read with a 500', async () => {
        const { mgr, client } = makeManager();
        const written = makeComposition(bigSection());
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        for (const key of Object.keys(client.uploadedData)) {
            client.uploadedData[key] = '{not json';
        }
        const stored = makeComposition(undefined, { _blobMeta: written._blobMeta });
        delete stored.section;

        await expect(mgr.transformAsync(stored, BLOB_OP.RETRIEVE, { requestId: 'r2' }))
            .rejects.toMatchObject({ statusCode: 500 });
        expect(stored.section).toBeUndefined();
    });

    test('the hydrate budget allows a charge of exactly its limit and rejects one byte more', () => {
        const budget = new HydrateBudget({ limitBytes: 400, heapFactor: 4 });
        expect(() => budget.charge(100)).not.toThrow();
        expect(() => budget.charge(1)).toThrow();
    });

    test('a document over the hydrate budget fails with 413 before anything is downloaded', async () => {
        const { mgr, client } = makeManager();
        const written = makeComposition(bigSection());
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        let downloads = 0;
        const realDownload = client.downloadAsync.bind(client);
        client.downloadAsync = (key) => { downloads++; return realDownload(key); };
        const stored = makeComposition(undefined, { _blobMeta: written._blobMeta });
        delete stored.section;
        // rawSize is in KiB: this budget is below one KiB times the heap factor
        const hydrateBudget = new HydrateBudget({ limitBytes: 1024, heapFactor: 4 });

        await expect(mgr.transformAsync(stored, BLOB_OP.RETRIEVE, { requestId: 'r2' }, { hydrateBudget }))
            .rejects.toMatchObject({ statusCode: 413 });
        expect(downloads).toBe(0);
    });

    test('the budget is shared by the documents of one request', async () => {
        const { mgr } = makeManager();
        const written = makeComposition(bigSection());
        await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: 'r1' });
        const stored = () => {
            const c = makeComposition(undefined, { _blobMeta: written._blobMeta });
            delete c.section;
            return c;
        };
        const stored1KiB = written._blobMeta.rawSize * 1024;
        const hydrateBudget = new HydrateBudget({ limitBytes: stored1KiB * 4 * 1.5, heapFactor: 4 });

        await mgr.transformAsync(stored(), BLOB_OP.RETRIEVE, undefined, { hydrateBudget });
        await expect(mgr.transformAsync(stored(), BLOB_OP.RETRIEVE, undefined, { hydrateBudget }))
            .rejects.toMatchObject({ statusCode: 413 });
    });

    test('without a budget passed in, the documents one request reads share the budget of that request', async () => {
        const { mgr } = makeManager();
        const writeDocument = async (uuid) => {
            const written = makeComposition(bigSection(), { _uuid: uuid });
            await mgr.transformAsync(written, BLOB_OP.INSERT, { requestId: `w-${uuid}` });
            return written;
        };
        const documents = [await writeDocument('uuid-1'), await writeDocument('uuid-2')];
        const stored = (written) => {
            const c = makeComposition(undefined, { _uuid: written._uuid, _blobMeta: written._blobMeta });
            delete c.section;
            return c;
        };
        const perDocument = documents[0]._blobMeta.rawSize * 1024 * mgr.compositionSectionHydrateHeapFactor;
        mgr.compositionSectionHydrateBudgetBytes = perDocument * 1.5;
        const requestInfo = { requestId: 'r-shared' };

        await mgr.transformAsync(stored(documents[0]), BLOB_OP.RETRIEVE, requestInfo);
        await expect(mgr.transformAsync(stored(documents[1]), BLOB_OP.RETRIEVE, requestInfo))
            .rejects.toMatchObject({ statusCode: 413 });
        // another request has its own budget
        await mgr.transformAsync(stored(documents[1]), BLOB_OP.RETRIEVE, { requestId: 'r-other' });
    });

    test('Binary is unchanged: a small payload stays inline and no codec is applied', async () => {
        const { mgr, client } = makeManager();
        process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '64';
        const binary = { resourceType: 'Binary', id: 'b1', _uuid: 'uuid-b1', data: 'QQ==', meta: {} };

        await mgr.transformAsync(binary, BLOB_OP.INSERT, { requestId: 'r1' });

        expect(binary.data).toBe('QQ==');
        expect(Object.keys(client.uploadedData)).toHaveLength(0);
    });
    describe('write paths', () => {
        const offloaded = async (mgr, section) => {
            const resource = makeComposition(section);
            await mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r0' });
            return resource;
        };

        test.each([
            ['identical content reports no change', (section) => section, 0],
            ['changed content reports one replace without the value', (section) => [...section, { title: 'extra' }], 1]
        ])('reconcile with a merged section: %s', async (_name, change, patchCount) => {
            const { mgr } = makeManager();
            const section = bigSection();
            const stored = await offloaded(mgr, section);
            const finalResource = { ...stored };
            const merged = { ...stored, section: change(section) };

            const patches = await mgr.reconcileLeavesAsync(finalResource, stored, merged, true, { requestId: 'r1' });

            expect(patches).toHaveLength(patchCount);
            expect(finalResource.section).toStrictEqual(merged.section);
            patches.forEach((patch) => expect(patch).toStrictEqual(
                { op: 'replace', path: '/section', value: '<data_value>' }
            ));
        });

        test('a PUT without a section removes the offloaded one', async () => {
            const { mgr } = makeManager();
            const stored = await offloaded(mgr, bigSection());
            const finalResource = { ...stored };

            const patches = await mgr.reconcileLeavesAsync(
                finalResource, stored, { ...stored, section: undefined }, false, { requestId: 'r1' }
            );

            expect(patches).toStrictEqual([{ op: 'remove', path: '/section' }]);
            expect(finalResource._blobMeta).toBeUndefined();
        });

        test('a partial merge hydrates the stored section only when the request brings one', async () => {
            const { mgr, client } = makeManager();
            const section = bigSection();
            const stored = await offloaded(mgr, section);
            const downloads = [];
            const download = client.downloadAsync.bind(client);
            client.downloadAsync = (key) => { downloads.push(key); return download(key); };

            const omitted = { ...stored };
            await mgr.hydrateStoredJsonLeavesAsync(omitted, { resourceType: 'Composition' }, { requestId: 'r1' });
            expect(downloads).toHaveLength(0);
            expect(omitted.section).toBeUndefined();

            const brought = { ...stored };
            await mgr.hydrateStoredJsonLeavesAsync(
                brought, { resourceType: 'Composition', section: smallSection() }, { requestId: 'r1' }
            );
            expect(downloads).toHaveLength(1);
            expect(brought.section).toStrictEqual(section);
        });

        test('the objects this request uploaded are deleted when the write fails', async () => {
            const { mgr, client } = makeManager();
            const requestInfo = { requestId: 'r-fail' };
            const resource = makeComposition(bigSection());
            await mgr.transformAsync(resource, BLOB_OP.INSERT, requestInfo);
            expect(Object.keys(client.uploadedData)).toHaveLength(1);

            await mgr.deleteOwnUploadedLiveObjectsAsync(resource, requestInfo, null);

            expect(Object.keys(client.uploadedData)).toHaveLength(0);
        });

        test('the history document keeps the sidecar and no section, in the ClickHouse payload too', async () => {
            const { mgr, client } = makeManager();
            const requestInfo = { requestId: 'r-hist' };
            const section = bigSection();
            const resource = makeComposition(section, { meta: { versionId: '1', security: [] } });
            await mgr.transformAsync(resource, BLOB_OP.INSERT, requestInfo);
            const historyDocument = { id: resource._uuid, resource: { ...resource }, _recorded: new Date() };

            await mgr.transformHistoryAsync(historyDocument, requestInfo);

            const historyKey = `Composition_4_0_0_History/uuid-c1/${resource._blobMeta.hash}`;
            expect(client.uploadedData[historyKey]).toBe(canonicalStringify(section));
            const message = HistoryKafkaProducer.prototype._toMessage.call({}, {
                resourceType: 'Composition', uuid: resource._uuid,
                operation: { insertOne: { document: historyDocument } }
            });
            const row = JSON.parse(message.value);
            expect(row.raw.resource.section).toBeUndefined();
            expect(row.raw.resource._blobMeta.hash).toBe(resource._blobMeta.hash);
            expect(message.value.length).toBeLessThan(2000);
        });
    });
});
