const { describe, test, expect, beforeEach, jest } = require('@jest/globals');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { computeContentHashAsync } = require('../../../../utils/contentHash');
const { BLOB_OP } = require('../../../../constants');
const { MockS3Client } = require('../../../integration/export/mocks/s3Client');
const { ConfigManager } = require('../../../../utils/configManager');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { SecurityTagSystem } = require('../../../../utils/securityTagSystem');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { getLogger } = require('../../../../winstonInit');

// These unit tests deliberately cover ONLY the paths the Binary integration suite
// (blobStorage*.test.js, putPatchCleanup, danglingReferenceRace, *Reconciliation) can't reach:
//  - live-bucket self-heal and same-millisecond key collision, which need out-of-band S3 state;
//  - the path-aware helpers against a NESTED, ARRAY-valued config (content[]/attachment/data) —
//    integration only exercises Binary, whose payload is the single top-level `data` field.
// The happy-path write/read/history/cleanup behaviors are asserted end-to-end by the integration
// suite, so they are intentionally not duplicated here.

// NOTE: Base64DataManager's constructor runs real `assertTypeEquals(x, Class)` (instanceof)
// checks against configManager/requestSpecificCache, so plain object stubs won't
// satisfy it — construct real (minimally configured) instances instead.
function makeManager() {
    const client = new MockS3Client({ bucketName: 'b', region: 'us-east-1' });
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '0';
    const configManager = new ConfigManager();
    const requestSpecificCache = new RequestSpecificCache();
    const mgr = new Base64DataManager({
        base64FieldCloudStorageClient: client, historyResourceCloudStorageClient: client,
        configManager, requestSpecificCache
    });
    return { mgr, client };
}

describe('Base64DataManager — live-bucket write edges (unit-only)', () => {
    let ctx; beforeEach(() => { ctx = makeManager(); });

    test.each([
        ['a source assigning authority tag', ['owner', 'sourceAssigningAuthority']],
        ['an owner tag', ['owner']],
        ['only an access tag', ['access']]
    ])('a resource without a _uuid and with %s is stored under the _uuid of its id and authority', async (_name, kinds) => {
        const resource = {
            resourceType: 'Binary', id: 'b1', data: 'QQ==',
            meta: { security: kinds.map((kind) => ({ system: SecurityTagSystem[`${kind}`], code: 'client' })) }
        };

        await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r1' });

        const uuid = generateUUIDv5('b1|client');
        expect(resource._uuid).toBe(uuid);
        expect(resource._sourceAssigningAuthority).toBe('client');
        expect(Object.keys(ctx.client.uploadedData)).toEqual([
            `Binary_4_0_0/${uuid}/${resource._blobMeta.lastUpdated.getTime()}`
        ]);
    });

    test('a resource with no _uuid, a source id and no tags is refused and nothing is uploaded', async () => {
        const resource = { resourceType: 'Binary', id: 'b1', data: 'QQ==', meta: {} };

        await expect(
            ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r1' })
        ).rejects.toThrow('sourceAssigningAuthority is null for Binary/b1');
        expect(ctx.client.uploadedData).toEqual({});
    });

    test('unchanged content self-heals: uploads under a NEW key if the referenced object is missing', async () => {
        const data = 'QQ==';
        const hash = await computeContentHashAsync(data);
        const staleLastUpdated = new Date('2026-07-10T00:00:00.000Z');
        // Simulate: a prior version's live object existed, was legitimately superseded and deleted
        // by another writer, but THIS resource's stash still thinks the content is unchanged.
        const requestInfo = { requestId: 'r3' };
        // Resource carries a prior sidecar pointing at a live key that was never actually
        // uploaded here (simulating deletion by another writer after supersession) — this is
        // what the self-heal existence check verifies and finds missing.
        const resource = {
            resourceType: 'Binary', id: 'b3', _uuid: 'uuid-3', data, meta: {},
            _blobMeta: { hash, rawSize: 1, lastUpdated: staleLastUpdated }
        };
        // Prime the currentData stash to look "unchanged" against a now-deleted key.
        ctx.mgr._stashCurrentData(requestInfo, 'uuid-3', ['data'], [], { content: data, hash });
        await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, requestInfo);
        expect(resource._blobMeta.hash).toBe(hash);
        const newEpochMs = resource._blobMeta.lastUpdated.getTime();
        // Self-healed: uploaded under a fresh key (not the stale, now-nonexistent one).
        expect(ctx.client.uploadedData[`Binary_4_0_0/uuid-3/${newEpochMs}`]).toBe(data);
    });

    test('live-key collision retries to a new timestamp instead of overwriting', async () => {
        const dataA = 'QQ==';
        const dataB = 'Qg==';
        const fixedMs = 1_752_000_000_000;
        const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(fixedMs);
        try {
            const resourceA = { resourceType: 'Binary', id: 'ba', _uuid: 'uuid-collide', data: dataA, meta: {} };
            await ctx.mgr.transformAsync(resourceA, BLOB_OP.INSERT, { requestId: 'ra' });
            // Second resource on a DIFFERENT uuid computing the SAME Date.now() must not collide
            // (different uuid namespace) — sanity check the mechanism doesn't over-trigger.
            const resourceB = { resourceType: 'Binary', id: 'bb', _uuid: 'uuid-collide-2', data: dataB, meta: {} };
            await ctx.mgr.transformAsync(resourceB, BLOB_OP.INSERT, { requestId: 'rb' });
            expect(resourceA._blobMeta.lastUpdated.getTime()).toBe(fixedMs);
            expect(resourceB._blobMeta.lastUpdated.getTime()).toBe(fixedMs);
            // Now force a REAL same-uuid collision: pre-occupy the key this resource would use.
            ctx.client.uploadedData[`Binary_4_0_0/uuid-collide/${fixedMs}`] = 'occupied-by-someone-else';
            const resourceC = { resourceType: 'Binary', id: 'bc', _uuid: 'uuid-collide', data: dataB, meta: {} };
            await ctx.mgr.transformAsync(resourceC, BLOB_OP.INSERT, { requestId: 'rc' });
            expect(resourceC._blobMeta.lastUpdated.getTime()).toBeGreaterThan(fixedMs);
            expect(ctx.client.uploadedData[`Binary_4_0_0/uuid-collide/${fixedMs}`]).toBe('occupied-by-someone-else');
            expect(ctx.client.uploadedData[`Binary_4_0_0/uuid-collide/${resourceC._blobMeta.lastUpdated.getTime()}`]).toBe(dataB);
        } finally {
            nowSpy.mockRestore();
        }
    });
});

// The version-checked update managers (databaseUpdateManager / fastDatabaseUpdateManager) must not
// assume a single top-level `_blobMeta`: the config (base64DataResources.json) is JSON-Pointer
// based, so a configured leaf can be NESTED and MULTIPLE (e.g. an array of attachments). These
// tests drive the path-aware helpers the managers delegate to, against a resource whose base64
// leaves live at `content[]/attachment/data`.
describe('Base64DataManager — path-aware live-object helpers (nested/array config)', () => {
    let ctx;
    // A fake resource type whose payload lives at content[i].attachment.data (nested, array).
    const NESTED_CONFIG = [
        { dataPath: '/content/[]/attachment/data', blobMetaPath: '/content/[]/attachment/_blobMeta' }
    ];
    const makeDoc = (uuid, leaf0, leaf1) => ({
        resourceType: 'DocRefFake', id: 'd1', _uuid: uuid, meta: {},
        content: [
            { attachment: { _blobMeta: leaf0 } },
            { attachment: { _blobMeta: leaf1 } }
        ]
    });
    beforeEach(() => {
        ctx = makeManager();
        ctx.mgr.resourcePaths = { ...ctx.mgr.resourcePaths, DocRefFake: NESTED_CONFIG };
    });

    test('getLiveObjectRefsOrResourceLastUpdated (array path) falls back to resource.meta.lastUpdated for a leaf with no _blobMeta, and takes the later of the two where a sidecar exists', () => {
        const metaLu = new Date('2026-07-10T00:00:10.000Z');
        const olderBlobLu = new Date('2026-07-10T00:00:01.000Z');
        const newerBlobLu = new Date('2026-07-10T00:00:10.001Z');
        const resource = {
            resourceType: 'DocRefFake', id: 'd1', _uuid: 'uuid-fallback', meta: { lastUpdated: metaLu },
            content: [
                { attachment: { _blobMeta: { hash: 'h', rawSize: 1, lastUpdated: olderBlobLu } } },
                { attachment: {} },
                { attachment: { _blobMeta: { hash: 'h', rawSize: 1, lastUpdated: newerBlobLu } } }
            ]
        };
        const refs = ctx.mgr.getLiveObjectRefsOrResourceLastUpdated(resource);
        expect(refs.get('content/0/attachment/data').getTime()).toBe(metaLu.getTime());
        expect(refs.get('content/1/attachment/data').getTime()).toBe(metaLu.getTime());
        expect(refs.get('content/2/attachment/data').getTime()).toBe(newerBlobLu.getTime());
    });

    test('getLiveObjectRefsOrResourceLastUpdated (Binary) keeps the sidecar timestamp', () => {
        const metaLu = new Date('2026-07-10T00:00:10.000Z');
        const blobLu = new Date('2026-07-10T00:00:01.000Z');
        const resource = {
            resourceType: 'Binary', id: 'b1', _uuid: 'uuid-binary-fallback', meta: { lastUpdated: metaLu },
            _blobMeta: { hash: 'h', rawSize: 1, lastUpdated: blobLu }
        };
        const refs = ctx.mgr.getLiveObjectRefsOrResourceLastUpdated(resource);
        expect(refs.get('data').getTime()).toBe(blobLu.getTime());
    });

    test('getLiveObjectRefsOrResourceLastUpdated returns nothing for a leaf when both _blobMeta and resource.meta.lastUpdated are missing', () => {
        const resource = {
            resourceType: 'DocRefFake', id: 'd2', _uuid: 'uuid-fallback-2', meta: {},
            content: [{ attachment: {} }]
        };
        const refs = ctx.mgr.getLiveObjectRefsOrResourceLastUpdated(resource);
        expect(refs.size).toBe(0);
    });

    test('resolveWriteForExternalizedDataChange (nested): a diverged leaf re-uploads R\'s bytes and wins; a matching leaf is left alone', async () => {
        const requestInfo = { requestId: 'r-nested-reconcile' };
        const uuid = 'uuid-rc';
        const dataSegments = ['content', '[]', 'attachment', 'data'];

        // R's intended data per leaf lives entirely in the stash (hash + own key stamp + size +
        // bytes) — no copy of the incoming resource. Leaf 0 differs from current; its own live
        // object is GONE (hash-skip reused a now-deleted key, rLu0), so its bytes must be re-uploaded
        // to a fresh key. Leaf 1 matches current.
        const rLu0 = new Date('2026-07-10T00:00:09.000Z');
        ctx.mgr._stashOriginalData(requestInfo, uuid, dataSegments, [0], { hash: 'r0', changed: true, content: 'R-bytes-0', lastUpdated: rLu0, rawSize: 1 });
        ctx.mgr._stashOriginalData(requestInfo, uuid, dataSegments, [1], { hash: 'same1', changed: false, content: 'shared', lastUpdated: new Date('2026-07-10T00:00:01.000Z'), rawSize: 1 });
        // The version R is writing over: leaf 0 diverges (current0), leaf 1 matches (same1).
        const currentResource = makeDoc(uuid,
            { hash: 'current0', lastUpdated: new Date('2026-07-10T00:00:00.000Z') },
            { hash: 'same1', lastUpdated: new Date('2026-07-10T00:00:01.000Z') });
        // The merge result inherited the current version's sidecars for both leaves.
        const mergeResult = makeDoc(uuid,
            { hash: 'current0', lastUpdated: new Date('2026-07-10T00:00:00.000Z') },
            { hash: 'same1', lastUpdated: new Date('2026-07-10T00:00:01.000Z') });

        const result = await ctx.mgr.resolveWriteForExternalizedDataChange(
            mergeResult, currentResource, requestInfo,
            () => { throw new Error('forceWriteFactory must not be called when mergeResult is non-null'); }
        );

        // Leaf 0 diverged → R's data wins: re-uploaded to a fresh key (R's own was gone), sidecar
        // now carries R's hash.
        expect(result.content[0].attachment._blobMeta.hash).toBe('r0');
        const freshKey = `DocRefFake_4_0_0/${uuid}/r0/${result.content[0].attachment._blobMeta.lastUpdated.getTime()}`;
        expect(ctx.client.uploadedData[freshKey]).toBe('R-bytes-0');
        // Leaf 1 matched the current version → untouched (no re-upload, keeps current's sidecar).
        expect(result.content[1].attachment._blobMeta.hash).toBe('same1');
    });

    test('deleteOwnUploadedLiveObjectsAsync deletes only leaves this request uploaded (stash changed)', async () => {
        const requestInfo = { requestId: 'r-nested-own' };
        const uuid = 'uuid-own';
        const dataSegments = ['content', '[]', 'attachment', 'data'];
        const lu0 = new Date('2026-07-10T00:00:00.000Z');
        const lu1 = new Date('2026-07-10T00:00:01.000Z');
        const key0 = `DocRefFake_4_0_0/uuid-own/${lu0.getTime()}`;
        const key1 = `DocRefFake_4_0_0/uuid-own/${lu1.getTime()}`;
        ctx.client.uploadedData[key0] = 'own0';
        ctx.client.uploadedData[key1] = 'committed-prior1';
        // Leaf 0 uploaded this request; leaf 1 unchanged (sidecar points at a committed prior object).
        ctx.mgr._stashOriginalData(requestInfo, uuid, dataSegments, [0], { changed: true, lastUpdated: lu0 });
        ctx.mgr._stashOriginalData(requestInfo, uuid, dataSegments, [1], { changed: false, lastUpdated: lu1 });
        const doc = makeDoc(uuid, { lastUpdated: lu0 }, { lastUpdated: lu1 });
        await ctx.mgr.deleteOwnUploadedLiveObjectsAsync(doc, requestInfo);
        expect(ctx.client.uploadedData[key0]).toBeUndefined(); // this request's orphan → deleted
        expect(ctx.client.uploadedData[key1]).toBe('committed-prior1'); // committed prior → kept
    });

    test('deleteOwnUploadedLiveObjectsAsync deletes the key of the stash, not the pointer at that position', async () => {
        // a retry moved this request's stash to the positions of the merge result: position 1 now holds the
        // stash of this request's upload while the document passed in still has a committed attachment there
        const requestInfo = { requestId: 'r-moved-stash' };
        const uuid = 'uuid-moved';
        const dataSegments = ['content', '[]', 'attachment', 'data'];
        const committedLu = new Date('2026-07-10T00:00:00.000Z');
        const ownLu = new Date('2026-07-10T00:00:05.000Z');
        const committedKey = `DocRefFake_4_0_0/${uuid}/committed-hash/${committedLu.getTime()}`;
        const ownKey = `DocRefFake_4_0_0/${uuid}/own-hash/${ownLu.getTime()}`;
        ctx.client.uploadedData[committedKey] = 'committed';
        ctx.client.uploadedData[ownKey] = 'own';
        ctx.mgr._stashOriginalData(requestInfo, uuid, dataSegments, [0], { hash: 'committed-hash', changed: false, lastUpdated: committedLu });
        ctx.mgr._stashOriginalData(requestInfo, uuid, dataSegments, [1], { hash: 'own-hash', changed: true, lastUpdated: ownLu });
        const doc = makeDoc(uuid, { hash: 'own-hash', lastUpdated: ownLu }, { hash: 'committed-hash', lastUpdated: committedLu });

        await ctx.mgr.deleteOwnUploadedLiveObjectsAsync(doc, requestInfo);

        expect(ctx.client.uploadedData).toEqual({ [committedKey]: 'committed' });
    });

    test("deleteOwnUploadedLiveObjectsAsync must NOT sweep an older, still-committed live object under the same uuid prefix", async () => {
        // Regression test: deleteOwnUploadedLiveObjectsAsync must delegate to the narrow, exact-key
        // _deleteExactLiveObjectAsync — never to the sweeping deleteLiveObjectAsync, which deletes
        // everything at-or-below the target timestamp under the prefix, including a still-committed
        // OLDER version's live object that this rollback path must never touch.
        const requestInfo = { requestId: 'r-rollback-sweep-guard' };
        const uuid = 'uuid-rollback-guard';
        const dataSegments = ['content', '[]', 'attachment', 'data'];
        const committedLu = new Date('2026-07-10T00:00:00.000Z'); // still-committed prior version
        const ownUploadedLu = new Date('2026-07-10T00:00:05.000Z'); // this failed request's own key (newer)
        const committedKey = `DocRefFake_4_0_0/${uuid}/${committedLu.getTime()}`;
        const ownUploadedKey = `DocRefFake_4_0_0/${uuid}/${ownUploadedLu.getTime()}`;
        ctx.client.uploadedData[committedKey] = 'still-committed-v1';
        ctx.client.uploadedData[ownUploadedKey] = 'this-failed-requests-own-upload';
        // Leaf 0 is what this failed request uploaded (changed:true); the doc's CURRENT sidecar
        // (as of the failed write attempt) points at the failed request's own key.
        ctx.mgr._stashOriginalData(requestInfo, uuid, dataSegments, [0], { changed: true, lastUpdated: ownUploadedLu });
        const doc = makeDoc(uuid, { lastUpdated: ownUploadedLu }, undefined);
        await ctx.mgr.deleteOwnUploadedLiveObjectsAsync(doc, requestInfo);
        expect(ctx.client.uploadedData[ownUploadedKey]).toBeUndefined(); // this request's own orphan → deleted
        expect(ctx.client.uploadedData[committedKey]).toBe('still-committed-v1'); // still-committed prior → MUST survive
    });

    test('cleanupPreviousLiveObjectAsync must NOT sweep away the currently-committed live object when the stashed previousLastUpdated is numerically NEWER (concurrent-write key reuse)', async () => {
        const requestInfo = { requestId: 'r-cleanup-sweep-guard' };
        const uuid = 'uuid-cleanup-guard';
        const dataSegments = ['content', '[]', 'attachment', 'data'];
        const ownReusedLu = new Date('2026-07-10T00:00:00.000Z');
        const raceLostLu = new Date('2026-07-10T00:00:05.000Z');
        const strayOlderLu = new Date('2026-07-09T23:59:55.000Z');
        const ownReusedKey = `DocRefFake_4_0_0/${uuid}/${ownReusedLu.getTime()}`;
        const raceLostKey = `DocRefFake_4_0_0/${uuid}/${raceLostLu.getTime()}`;
        const strayOlderKey = `DocRefFake_4_0_0/${uuid}/${strayOlderLu.getTime()}`;
        ctx.client.uploadedData[ownReusedKey] = 'just-committed';
        ctx.client.uploadedData[raceLostKey] = 'superseded-by-this-write';
        ctx.client.uploadedData[strayOlderKey] = 'stray-older';
        ctx.mgr._stashOriginalData(requestInfo, uuid, dataSegments, [0], {
            changed: true, previousLastUpdated: raceLostLu
        });
        const resource = makeDoc(uuid, { lastUpdated: ownReusedLu }, undefined);
        await ctx.mgr.cleanupPreviousLiveObjectAsync(resource, requestInfo);
        expect(ctx.client.uploadedData[ownReusedKey]).toBe('just-committed');
        expect(ctx.client.uploadedData[raceLostKey]).toBe('superseded-by-this-write');
        expect(ctx.client.uploadedData[strayOlderKey]).toBeUndefined();
    });

    describe('live key', () => {
        const DATA = 'QQ==';
        const versionMs = Date.parse('2026-07-10T00:00:00.000Z');
        const resourceWith = (resourceType, body) => ({
            resourceType, id: 'k1', _uuid: 'uuid-key', meta: { lastUpdated: new Date(versionMs) }, ...body
        });

        test.each([
            ['a path without an array keeps the {uuid}/{ms} key', 'Binary', { data: DATA },
                () => `Binary_4_0_0/uuid-key/${versionMs}`],
            ['an array path puts the content hash before the ms', 'DocRefFake', { content: [{ attachment: { data: DATA } }] },
                (hash) => `DocRefFake_4_0_0/uuid-key/${hash}/${versionMs}`]
        ])('%s', async (_name, resourceType, body, expectedKey) => {
            const resource = resourceWith(resourceType, body);

            await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r-key' });

            expect(Object.keys(ctx.client.uploadedData)).toEqual([expectedKey(await computeContentHashAsync(DATA))]);
        });

        test('six different payloads in one write each get the version ms, with no collision retry', async () => {
            const datas = ['QQ==', 'Qg==', 'Qw==', 'RA==', 'RQ==', 'Rg=='];
            const resource = resourceWith('DocRefFake', { content: datas.map((data) => ({ attachment: { data } })) });

            await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r-six' });

            expect(resource.content.map((c) => c.attachment._blobMeta.lastUpdated.getTime()))
                .toEqual(datas.map(() => versionMs));
            expect(Object.values(ctx.client.uploadedData).sort()).toEqual([...datas].sort());
        });

        test('the same payload twice in one write gets two keys, and each leaf reads its own', async () => {
            const resource = resourceWith('DocRefFake', {
                content: [{ attachment: { data: DATA } }, { attachment: { data: DATA } }]
            });
            await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r-same-write' });
            const hash = await computeContentHashAsync(DATA);

            await ctx.mgr.transformAsync(resource, BLOB_OP.RETRIEVE, { requestId: 'r-same-read' });

            expect(Object.keys(ctx.client.uploadedData).sort()).toEqual([
                `DocRefFake_4_0_0/uuid-key/${hash}/${versionMs}`,
                `DocRefFake_4_0_0/uuid-key/${hash}/${versionMs + 1}`
            ]);
            expect(resource.content.map((c) => c.attachment.data)).toEqual([DATA, DATA]);
        });

        test('six copies of the same payload in one write each get their own key, and each leaf reads its own', async () => {
            const resource = resourceWith('DocRefFake', {
                content: Array.from({ length: 6 }, () => ({ attachment: { data: DATA } }))
            });
            await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r-six-same-write' });
            const hash = await computeContentHashAsync(DATA);

            await ctx.mgr.transformAsync(resource, BLOB_OP.RETRIEVE, { requestId: 'r-six-same-read' });

            expect(Object.keys(ctx.client.uploadedData).sort()).toEqual(
                [0, 1, 2, 3, 4, 5].map((i) => `DocRefFake_4_0_0/uuid-key/${hash}/${versionMs + i}`).sort()
            );
            expect(resource.content.map((c) => c.attachment.data)).toEqual(Array(6).fill(DATA));
        });

        test('a list failure after a collision falls back to the next ms', async () => {
            jest.spyOn(ctx.client, 'listObjectsAsync').mockRejectedValue(new Error('list unavailable'));
            const resource = resourceWith('DocRefFake', {
                content: [{ attachment: { data: DATA } }, { attachment: { data: DATA } }]
            });

            await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r-list-fails' });

            expect(resource.content.map((c) => c.attachment._blobMeta.lastUpdated.getTime()))
                .toEqual([versionMs, versionMs + 1]);
        });

        test('an unchanged array leaf finds its object under the hash key and uploads nothing', async () => {
            const hash = await computeContentHashAsync(DATA);
            const storedMs = versionMs - 1000;
            const storedKey = `DocRefFake_4_0_0/uuid-key/${hash}/${storedMs}`;
            ctx.client.uploadedData[storedKey] = DATA;
            const resource = resourceWith('DocRefFake', {
                content: [{ attachment: { data: DATA, _blobMeta: { hash, rawSize: 1, lastUpdated: new Date(storedMs) } } }]
            });

            await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, { requestId: 'r-unchanged' });

            expect(resource.content[0].attachment._blobMeta.lastUpdated.getTime()).toBe(storedMs);
            expect(Object.keys(ctx.client.uploadedData)).toEqual([storedKey]);
        });

        test('rolling back this request\'s upload deletes the hash key of the array leaf', async () => {
            const requestInfo = { requestId: 'r-own-hash' };
            const ownKey = `DocRefFake_4_0_0/uuid-key/own-hash/${versionMs}`;
            ctx.client.uploadedData[ownKey] = DATA;
            ctx.mgr._stashOriginalData(requestInfo, 'uuid-key', ['content', '[]', 'attachment', 'data'], [0], {
                hash: 'own-hash', changed: true, lastUpdated: new Date(versionMs)
            });
            const resource = resourceWith('DocRefFake', {
                content: [{ attachment: { _blobMeta: { hash: 'own-hash', rawSize: 1, lastUpdated: new Date(versionMs) } } }]
            });

            await ctx.mgr.deleteOwnUploadedLiveObjectsAsync(resource, requestInfo);

            expect(ctx.client.uploadedData).toEqual({});
        });
    });

    describe('superseded-object sweep', () => {
        const uuid = 'uuid-sweep';
        const initialMs = Date.parse('2026-07-10T00:00:10.000Z');
        const keyAt = (ms) => `DocRefFake_4_0_0/${uuid}/${ms}`;

        test('deletes only keys strictly older than the initial timestamp', async () => {
            [initialMs - 2, initialMs - 1, initialMs, initialMs + 1].forEach((ms) => {
                ctx.client.uploadedData[keyAt(ms)] = `v${ms}`;
            });
            await ctx.mgr._sweepSupersededLiveObjectsAsync('DocRefFake', uuid, new Date(initialMs), new Date(initialMs + 1));
            expect(Object.keys(ctx.client.uploadedData).sort()).toEqual([keyAt(initialMs), keyAt(initialMs + 1)]);
        });

        test('never deletes the committed key even when it is older than the initial timestamp', async () => {
            ctx.client.uploadedData[keyAt(initialMs - 5)] = 'committed-older';
            ctx.client.uploadedData[keyAt(initialMs - 6)] = 'older';
            await ctx.mgr._sweepSupersededLiveObjectsAsync('DocRefFake', uuid, new Date(initialMs), new Date(initialMs - 5));
            expect(Object.keys(ctx.client.uploadedData)).toEqual([keyAt(initialMs - 5)]);
        });

        test('never touches keys that are not a pure timestamp', async () => {
            const foreign = [`DocRefFake_4_0_0/${uuid}/abc`, `DocRefFake_4_0_0/${uuid}/12x`, `DocRefFake_4_0_0/${uuid}/1/nested`, `DocRefFake_4_0_0/${uuid}/`];
            foreign.forEach((key) => { ctx.client.uploadedData[key] = 'foreign'; });
            await ctx.mgr._sweepSupersededLiveObjectsAsync('DocRefFake', uuid, new Date(initialMs), undefined);
            foreign.forEach((key) => expect(ctx.client.uploadedData[key]).toBe('foreign'));
        });

        test('does not touch another uuid under the same resource type', async () => {
            const otherKey = `DocRefFake_4_0_0/${uuid}-other/${initialMs - 100}`;
            ctx.client.uploadedData[otherKey] = 'other-uuid';
            await ctx.mgr._sweepSupersededLiveObjectsAsync('DocRefFake', uuid, new Date(initialMs), undefined);
            expect(ctx.client.uploadedData[otherKey]).toBe('other-uuid');
        });

        test('is idempotent: a second pass over the same inputs changes nothing and does not throw', async () => {
            ctx.client.uploadedData[keyAt(initialMs - 3)] = 'older';
            ctx.client.uploadedData[keyAt(initialMs)] = 'initial';
            await ctx.mgr._sweepSupersededLiveObjectsAsync('DocRefFake', uuid, new Date(initialMs), new Date(initialMs + 1));
            const afterFirst = { ...ctx.client.uploadedData };
            await expect(
                ctx.mgr._sweepSupersededLiveObjectsAsync('DocRefFake', uuid, new Date(initialMs), new Date(initialMs + 1))
            ).resolves.toBeUndefined();
            expect(ctx.client.uploadedData).toEqual(afterFirst);
        });

        test('a list failure deletes nothing and does not throw', async () => {
            ctx.client.uploadedData[keyAt(initialMs - 3)] = 'older';
            jest.spyOn(ctx.client, 'listObjectsAsync').mockRejectedValue(new Error('list unavailable'));
            await expect(
                ctx.mgr._sweepSupersededLiveObjectsAsync('DocRefFake', uuid, new Date(initialMs), undefined)
            ).resolves.toBeUndefined();
            expect(ctx.client.uploadedData[keyAt(initialMs - 3)]).toBe('older');
        });

        test('a delete failure does not throw', async () => {
            ctx.client.uploadedData[keyAt(initialMs - 3)] = 'older';
            jest.spyOn(ctx.client, 'deleteObjectsAsync').mockRejectedValue(new Error('delete unavailable'));
            await expect(
                ctx.mgr._sweepSupersededLiveObjectsAsync('DocRefFake', uuid, new Date(initialMs), undefined)
            ).resolves.toBeUndefined();
        });

        test('is a no-op without an initial timestamp', async () => {
            ctx.client.uploadedData[keyAt(1)] = 'ancient';
            const listSpy = jest.spyOn(ctx.client, 'listObjectsAsync');
            await ctx.mgr._sweepSupersededLiveObjectsAsync('DocRefFake', uuid, undefined, undefined);
            expect(listSpy).not.toHaveBeenCalled();
            expect(ctx.client.uploadedData[keyAt(1)]).toBe('ancient');
        });

    });

    describe('cleanup after a write never deletes a key that a leaf references', () => {
        const uuid = 'uuid-cleanup-refs';
        const olderMs = Date.parse('2026-07-10T00:00:00.000Z');
        const readMs = olderMs + 10000;
        const writeMs = olderMs + 20000;
        const keyOf = (hash, ms) => `DocRefFake_4_0_0/${uuid}/${hash}/${ms}`;

        test.each([
            ['another leaf of the resulting document references', 1],
            ['two leaves of the resulting document share (a copied pointer)', 2]
        ])('an older object that %s is kept, an unreferenced older one is deleted', async (_name, copies) => {
            const [hashA, hashB, hashC, hashStray] = await Promise.all(
                ['QQ==', 'Qg==', 'Qw==', 'RA=='].map(computeContentHashAsync)
            );
            ctx.client.uploadedData[keyOf(hashA, readMs)] = 'QQ==';
            ctx.client.uploadedData[keyOf(hashB, olderMs)] = 'Qg==';
            ctx.client.uploadedData[keyOf(hashStray, olderMs - 5)] = 'RA==';
            const olderLeaf = () => ({ attachment: { _blobMeta: { hash: hashB, rawSize: 1, lastUpdated: new Date(olderMs) } } });
            const resource = {
                resourceType: 'DocRefFake', id: 'd1', _uuid: uuid, meta: { lastUpdated: new Date(readMs) },
                content: [
                    { attachment: { _blobMeta: { hash: hashA, rawSize: 1, lastUpdated: new Date(readMs) } } },
                    ...Array.from({ length: copies }, olderLeaf)
                ]
            };
            const requestInfo = { requestId: `r-cleanup-refs-${copies}` };

            // This request reads the stored document, changes the first attachment and writes it.
            await ctx.mgr.transformAsync(resource, BLOB_OP.RETRIEVE, requestInfo);
            resource.content[0].attachment.data = 'Qw==';
            resource.meta.lastUpdated = new Date(writeMs);
            await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, requestInfo);
            await ctx.mgr.cleanupPreviousLiveObjectAsync(resource, requestInfo);

            expect(Object.keys(ctx.client.uploadedData).sort()).toEqual(
                [keyOf(hashA, readMs), keyOf(hashB, olderMs), keyOf(hashC, writeMs)].sort()
            );
        });
    });
});

describe('Base64DataManager — live key timestamp parser', () => {
    const prefix = 'DocRefFake_4_0_0/uuid-parse/';
    let ctx;
    let hash;
    beforeEach(async () => {
        ctx = makeManager();
        hash = await computeContentHashAsync('QQ==');
    });

    test.each([
        ['the {ms} form', () => `${prefix}1234`, 1234],
        ['the {hash}/{ms} form', (h) => `${prefix}${h}/1234`, 1234],
        ['a non-numeric ms', () => `${prefix}12x`, null],
        ['a segment after the ms', () => `${prefix}1/nested`, null],
        ['a {hash}/{ms} key with a non-numeric ms', (h) => `${prefix}${h}/12x`, null],
        ['a segment after {hash}/{ms}', (h) => `${prefix}${h}/1234/5`, null],
        ['a segment before the ms with a character outside base64url', () => `${prefix}not.a.hash/1234`, null],
        ['a key under another prefix', (h) => `DocRefFake_4_0_0/uuid-other/${h}/1234`, null],
        ['the prefix itself', () => prefix, null]
    ])('%s', (_name, keyOf, expected) => {
        expect(ctx.mgr._parseLiveKeyTimestamp(keyOf(hash), prefix)).toBe(expected);
    });
});

describe('Base64DataManager — hasExternalizedLeaf', () => {
    let ctx;
    beforeEach(() => { ctx = makeManager(); });

    test('true when a configured leaf has _blobMeta set', () => {
        const resource = {
            resourceType: 'Binary', id: 'h1', _uuid: 'uuid-h1', meta: {},
            _blobMeta: { hash: 'h', rawSize: 1, lastUpdated: new Date() }
        };
        expect(ctx.mgr.hasExternalizedLeaf(resource)).toBe(true);
    });

    test('false when the leaf is still inline (no _blobMeta)', () => {
        const resource = { resourceType: 'Binary', id: 'h2', _uuid: 'uuid-h2', meta: {}, data: 'QQ==' };
        expect(ctx.mgr.hasExternalizedLeaf(resource)).toBe(false);
    });

    test('false for an unconfigured resource type', () => {
        const resource = { resourceType: 'Patient', id: 'h3', _uuid: 'uuid-h3', meta: {} };
        expect(ctx.mgr.hasExternalizedLeaf(resource)).toBe(false);
    });

    test('false when the feature is disabled', () => {
        ctx.mgr.enableBase64FieldCloudStorage = false;
        const resource = {
            resourceType: 'Binary', id: 'h4', _uuid: 'uuid-h4', meta: {},
            _blobMeta: { hash: 'h', rawSize: 1, lastUpdated: new Date() }
        };
        expect(ctx.mgr.hasExternalizedLeaf(resource)).toBe(false);
    });
});

describe('Base64DataManager — hasPointerInArray', () => {
    const pointer = { hash: 'h', rawSize: 1, lastUpdated: new Date() };
    const documentReference = (attachment, extensionAttachment) => ({
        resourceType: 'DocumentReference', id: 'p1', _uuid: 'uuid-p1', meta: {},
        content: [{ attachment: { contentType: 'application/pdf' } }, { attachment }],
        ...(extensionAttachment ? { extension: [{ url: 'https://example.com/x', valueAttachment: extensionAttachment }] } : {})
    });

    test.each([
        { name: 'a content attachment with a pointer', resource: documentReference({ _blobMeta: pointer }), expected: true },
        {
            name: 'a root extension attachment with a pointer',
            resource: documentReference({ data: 'QQ==' }, { _blobMeta: pointer }),
            expected: true
        },
        { name: 'the same with the global flag off', resource: documentReference({ _blobMeta: pointer }), globalOff: true, expected: true },
        { name: 'attachments without a pointer (inline or GridFS)', resource: documentReference({ _file_id: 'f1' }, { data: 'QQ==' }), expected: false },
        {
            name: 'Binary with a pointer (no array path)',
            resource: { resourceType: 'Binary', id: 'p2', _uuid: 'uuid-p2', meta: {}, _blobMeta: pointer },
            expected: false
        },
        { name: 'an unconfigured resource type', resource: { resourceType: 'Patient', id: 'p3', _uuid: 'uuid-p3', meta: {} }, expected: false }
    ])('$name: $expected', ({ resource, globalOff, expected }) => {
        const ctx = makeManager();
        if (globalOff) {
            ctx.mgr.enableBase64FieldCloudStorage = false;
        }
        expect(ctx.mgr.hasPointerInArray(resource)).toBe(expected);
    });
});

describe('Base64DataManager — useStoredPointersForSameData', () => {
    const stored = { hash: 'h1', rawSize: 1, lastUpdated: new Date('2026-07-10T00:00:00.000Z') };
    const reuploaded = { hash: 'h1', rawSize: 1, lastUpdated: new Date('2026-07-10T00:00:05.000Z') };
    const other = { hash: 'h2', rawSize: 1, lastUpdated: new Date('2026-07-10T00:00:05.000Z') };
    const documentReference = (attachments) => ({
        resourceType: 'DocumentReference', id: 'u1', _uuid: 'uuid-u1', meta: {},
        content: attachments.map((attachment) => ({ attachment: { contentType: 'application/pdf', ...attachment } }))
    });

    test.each([
        { name: 'the same hash and metadata take the stored pointer', mine: [{ _blobMeta: reuploaded }], expected: [stored] },
        { name: 'another hash keeps its own pointer', mine: [{ _blobMeta: other }], expected: [other] },
        { name: 'other metadata keeps its own pointer', mine: [{ _blobMeta: reuploaded, title: 'changed' }], expected: [reuploaded] },
        { name: 'inline data is left as it is', mine: [{ data: 'QQ==', _blobMeta: reuploaded }], expected: [reuploaded] },
        {
            name: 'each stored element is matched once',
            mine: [{ _blobMeta: reuploaded }, { _blobMeta: reuploaded }],
            expected: [stored, reuploaded]
        }
    ])('$name', ({ mine, expected }) => {
        const { mgr } = makeManager();
        const resourceToMerge = documentReference(mine);
        const before = JSON.stringify(resourceToMerge);

        const result = mgr.useStoredPointersForSameData(resourceToMerge, documentReference([{ _blobMeta: stored }]));

        expect(result.content.map((content) => content.attachment._blobMeta)).toEqual(expected);
        expect(JSON.stringify(resourceToMerge)).toBe(before);
    });
});

describe('Base64DataManager — excludeExternalizedLeaves', () => {
    let ctx;
    beforeEach(() => { ctx = makeManager(); });

    test('deletes the leaf key from the view when currentResource has _blobMeta', () => {
        const currentResource = {
            resourceType: 'Binary', id: 'e1', _uuid: 'uuid-e1', meta: {},
            _blobMeta: { hash: 'h', rawSize: 1, lastUpdated: new Date() }
        };
        const view = { resourceType: 'Binary', id: 'e1', data: 'stale-value', contentType: 'application/pdf' };
        ctx.mgr.excludeExternalizedLeaves(view, currentResource);
        expect('data' in view).toBe(false);
        expect(view.contentType).toBe('application/pdf');
    });

    test('leaves the view untouched when the leaf is not externalized', () => {
        const currentResource = { resourceType: 'Binary', id: 'e2', _uuid: 'uuid-e2', meta: {}, data: 'QQ==' };
        const view = { resourceType: 'Binary', id: 'e2', data: 'QQ==' };
        ctx.mgr.excludeExternalizedLeaves(view, currentResource);
        expect(view.data).toBe('QQ==');
    });

    test('no-op when the feature is disabled', () => {
        ctx.mgr.enableBase64FieldCloudStorage = false;
        const currentResource = {
            resourceType: 'Binary', id: 'e3', _uuid: 'uuid-e3', meta: {},
            _blobMeta: { hash: 'h', rawSize: 1, lastUpdated: new Date() }
        };
        const view = { resourceType: 'Binary', id: 'e3', data: 'stale-value' };
        ctx.mgr.excludeExternalizedLeaves(view, currentResource);
        expect(view.data).toBe('stale-value');
    });
});

describe('Base64DataManager — fillDataFromIncomingByHashAsync', () => {
    let ctx;
    let hashA;
    beforeEach(async () => {
        ctx = makeManager();
        hashA = await computeContentHashAsync('QQ==');
    });
    const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
    const docRef = (attachments) => ({
        resourceType: 'DocumentReference', id: 'f1', _uuid: 'uuid-f1', meta: {},
        content: attachments.map((attachment) => ({ attachment }))
    });
    const stored = (hash) => ({ contentType: 'application/pdf', _blobMeta: { hash, rawSize: 4, lastUpdated } });

    test.each([
        {
            name: 'same hash: the copy gets the incoming data instead of _blobMeta',
            storedItems: (h) => [stored(h)],
            incomingItems: [{ contentType: 'application/pdf', data: 'QQ==' }],
            expected: () => [{ contentType: 'application/pdf', data: 'QQ==' }]
        },
        {
            name: 'same hash at another index: matched by hash, not by position',
            storedItems: (h) => [stored(h)],
            incomingItems: [{ data: 'Qg==' }, { data: 'QQ==' }],
            expected: () => [{ contentType: 'application/pdf', data: 'QQ==' }]
        },
        {
            name: 'different data: the copy stays as stored',
            storedItems: (h) => [stored(h)],
            incomingItems: [{ data: 'Qg==' }],
            expected: (h) => [stored(h)]
        },
        {
            name: 'incoming without data: the copy stays as stored',
            storedItems: (h) => [stored(h)],
            incomingItems: [{ contentType: 'application/pdf' }],
            expected: (h) => [stored(h)]
        },
        {
            name: 'stored inline data: untouched',
            storedItems: () => [{ data: 'QQ==' }],
            incomingItems: [{ data: 'QQ==' }],
            expected: () => [{ data: 'QQ==' }]
        },
        {
            name: 'stored in GridFS: untouched',
            storedItems: () => [{ _file_id: 'file-1' }],
            incomingItems: [{ data: 'QQ==' }],
            expected: () => [{ _file_id: 'file-1' }]
        }
    ])('DocumentReference, $name', async ({ storedItems, incomingItems, expected }) => {
        const currentCopy = docRef(storedItems(hashA));
        await ctx.mgr.fillDataFromIncomingByHashAsync(currentCopy, docRef(incomingItems));
        expect(currentCopy.content.map((c) => c.attachment)).toEqual(expected(hashA));
    });

    test('Binary (path without an array): the copy stays as stored even with the same hash', async () => {
        const currentCopy = {
            resourceType: 'Binary', id: 'f2', _uuid: 'uuid-f2', meta: {},
            _blobMeta: { hash: hashA, rawSize: 4, lastUpdated }
        };
        await ctx.mgr.fillDataFromIncomingByHashAsync(currentCopy, { resourceType: 'Binary', data: 'QQ==' });
        expect(currentCopy.data).toBeUndefined();
        expect(currentCopy._blobMeta).toEqual({ hash: hashA, rawSize: 4, lastUpdated });
    });
});

describe('Base64DataManager — clearExternalizedLeaf', () => {
    let ctx;
    beforeEach(() => { ctx = makeManager(); });

    test('array path: clears only the leaf at the given indices', () => {
        const lu0 = new Date('2026-07-10T00:00:00.000Z');
        const lu1 = new Date('2026-07-10T00:00:01.000Z');
        const finalResource = {
            resourceType: 'DocumentReference', id: 'c3', _uuid: 'uuid-c3', meta: {},
            content: [
                { attachment: { _blobMeta: { hash: 'h0', rawSize: 1, lastUpdated: lu0 } } },
                { attachment: { _blobMeta: { hash: 'h1', rawSize: 1, lastUpdated: lu1 } } }
            ]
        };
        const requestInfo = { requestId: 'clear-req-3' };
        const entry = ctx.mgr.resourcePaths.DocumentReference.find((e) => e.dataPath.startsWith('/content/'));
        const dataSegments = ['content', '[]', 'attachment', 'data'];
        ctx.mgr.clearExternalizedLeaf(finalResource, entry, requestInfo, [1]);
        expect(finalResource.content[0].attachment._blobMeta).toEqual({ hash: 'h0', rawSize: 1, lastUpdated: lu0 });
        expect(finalResource.content[1].attachment._blobMeta).toBeUndefined();
        expect(ctx.mgr._readStashedOriginalData(requestInfo, 'uuid-c3', dataSegments, [0])).toBeNull();
        expect(ctx.mgr._readStashedOriginalData(requestInfo, 'uuid-c3', dataSegments, [1]).previousLastUpdated).toEqual(lu1);
    });

    test('clears _blobMeta and stashes previousLastUpdated for cleanup', () => {
        const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
        const finalResource = {
            resourceType: 'Binary', id: 'c1', _uuid: 'uuid-c1', meta: {},
            _blobMeta: { hash: 'h', rawSize: 1, lastUpdated }
        };
        const requestInfo = { requestId: 'clear-req-1' };
        const entry = ctx.mgr.resourcePaths.Binary[0];
        ctx.mgr.clearExternalizedLeaf(finalResource, entry, requestInfo);
        expect(finalResource._blobMeta).toBeUndefined();
        const stashed = ctx.mgr._readStashedOriginalData(requestInfo, 'uuid-c1', ['data'], []);
        expect(stashed.previousLastUpdated).toEqual(lastUpdated);
        expect(stashed.changed).toBe(false);
    });

    test('no-op when there is no _blobMeta to clear', () => {
        const finalResource = { resourceType: 'Binary', id: 'c2', _uuid: 'uuid-c2', meta: {} };
        const requestInfo = { requestId: 'clear-req-2' };
        const entry = ctx.mgr.resourcePaths.Binary[0];
        expect(() => ctx.mgr.clearExternalizedLeaf(finalResource, entry, requestInfo)).not.toThrow();
        expect(finalResource._blobMeta).toBeUndefined();
    });
});

describe('Base64DataManager — unchanged-leaf marker', () => {
    let ctx;
    beforeEach(() => { ctx = makeManager(); });

    test('_readUnchangedLeafMarker is false until stashed, true after', () => {
        const requestInfo = { requestId: 'marker-req-1' };
        expect(ctx.mgr._readUnchangedLeafMarker(requestInfo, 'uuid-m1', ['data'], [])).toBe(false);
        ctx.mgr._stashUnchangedLeaf(requestInfo, 'uuid-m1', ['data'], []);
        expect(ctx.mgr._readUnchangedLeafMarker(requestInfo, 'uuid-m1', ['data'], [])).toBe(true);
    });

    test('marker is scoped per uuid|path, not global', () => {
        const requestInfo = { requestId: 'marker-req-2' };
        ctx.mgr._stashUnchangedLeaf(requestInfo, 'uuid-m2', ['data'], []);
        expect(ctx.mgr._readUnchangedLeafMarker(requestInfo, 'uuid-different', ['data'], [])).toBe(false);
    });
});

describe('Base64DataManager — reconcileLeavesAsync', () => {
    let ctx;
    beforeEach(() => { ctx = makeManager(); });

    test('literal value present, unchanged: forwards it to finalResource, returns no patch entry, stashes the history-TTL entry', async () => {
        const data = 'QQ==';
        const hash = await computeContentHashAsync(data);
        const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
        const currentResource = {
            resourceType: 'Binary', id: 'r1', _uuid: 'uuid-r1', meta: {},
            _blobMeta: { hash, rawSize: 1, lastUpdated }
        };
        const resourceToMerge = { resourceType: 'Binary', id: 'r1', _uuid: 'uuid-r1', meta: {}, data };
        const finalResource = { resourceType: 'Binary', id: 'r1', _uuid: 'uuid-r1', meta: {}, _blobMeta: { hash, rawSize: 1, lastUpdated } };
        const requestInfo = { requestId: 'reconcile-req-1' };
        const patches = await ctx.mgr.reconcileLeavesAsync(finalResource, currentResource, resourceToMerge, true, requestInfo);
        expect(finalResource.data).toBe(data);
        expect(patches).toEqual([]);
    });

    test('literal value present, changed: forwards it and returns a replace entry', async () => {
        const oldData = 'QQ==';
        const newData = 'Qg==';
        const oldHash = await computeContentHashAsync(oldData);
        const currentResource = {
            resourceType: 'Binary', id: 'r2', _uuid: 'uuid-r2', meta: {},
            _blobMeta: { hash: oldHash, rawSize: 1, lastUpdated: new Date() }
        };
        const resourceToMerge = { resourceType: 'Binary', id: 'r2', _uuid: 'uuid-r2', meta: {}, data: newData };
        const finalResource = { resourceType: 'Binary', id: 'r2', _uuid: 'uuid-r2', meta: {} };
        const requestInfo = { requestId: 'reconcile-req-2' };
        const patches = await ctx.mgr.reconcileLeavesAsync(finalResource, currentResource, resourceToMerge, true, requestInfo);
        expect(finalResource.data).toBe(newData);
        expect(patches).toEqual([{ op: 'replace', path: '/data', value: newData }]);
    });

    test('omitted + smartMerge false: clears the sidecar and returns a remove entry', async () => {
        const currentResource = {
            resourceType: 'Binary', id: 'r3', _uuid: 'uuid-r3', meta: {},
            _blobMeta: { hash: 'h', rawSize: 1, lastUpdated: new Date() }
        };
        const resourceToMerge = { resourceType: 'Binary', id: 'r3', _uuid: 'uuid-r3', meta: {} };
        const finalResource = { resourceType: 'Binary', id: 'r3', _uuid: 'uuid-r3', meta: {}, _blobMeta: { hash: 'h', rawSize: 1, lastUpdated: new Date() } };
        const requestInfo = { requestId: 'reconcile-req-3' };
        const patches = await ctx.mgr.reconcileLeavesAsync(finalResource, currentResource, resourceToMerge, false, requestInfo);
        expect(finalResource._blobMeta).toBeUndefined();
        expect(patches).toEqual([{ op: 'remove', path: '/data' }]);
    });

    test('omitted + smartMerge true: touches nothing, stashes the unchanged marker AND the history-TTL entry, returns no patch entry', async () => {
        const currentResource = {
            resourceType: 'Binary', id: 'r4', _uuid: 'uuid-r4', meta: {},
            _blobMeta: { hash: 'stable-hash', rawSize: 1, lastUpdated: new Date() }
        };
        const resourceToMerge = { resourceType: 'Binary', id: 'r4', _uuid: 'uuid-r4', meta: {} };
        const finalResource = { resourceType: 'Binary', id: 'r4', _uuid: 'uuid-r4', meta: {}, _blobMeta: { hash: 'stable-hash', rawSize: 1, lastUpdated: new Date() } };
        const requestInfo = { requestId: 'reconcile-req-4' };
        const patches = await ctx.mgr.reconcileLeavesAsync(finalResource, currentResource, resourceToMerge, true, requestInfo);
        expect(finalResource._blobMeta).toBeDefined();
        expect(finalResource.data).toBeUndefined();
        expect(patches).toEqual([]);
        expect(ctx.mgr._readUnchangedLeafMarker(requestInfo, 'uuid-r4', ['data'], [])).toBe(true);
        const stashed = ctx.mgr._readStashedOriginalData(requestInfo, 'uuid-r4', ['data'], []);
        expect(stashed).toEqual({ hash: 'stable-hash', changed: false });
    });

    test('leaf not externalized: returns no patch entry and does not touch finalResource', async () => {
        const currentResource = { resourceType: 'Binary', id: 'r5', _uuid: 'uuid-r5', meta: {}, data: 'inline' };
        const resourceToMerge = { resourceType: 'Binary', id: 'r5', _uuid: 'uuid-r5', meta: {}, data: 'inline-2' };
        const finalResource = { resourceType: 'Binary', id: 'r5', _uuid: 'uuid-r5', meta: {}, data: 'inline-2' };
        const requestInfo = { requestId: 'reconcile-req-5' };
        const patches = await ctx.mgr.reconcileLeavesAsync(finalResource, currentResource, resourceToMerge, true, requestInfo);
        expect(patches).toEqual([]);
        expect(finalResource.data).toBe('inline-2');
    });

    test('array path, smartMerge true: reads the merged value at the stored position, so an appended attachment does not replace the stored one', async () => {
        const hashA = await computeContentHashAsync('QQ==');
        const blobMetaA = { hash: hashA, rawSize: 4, lastUpdated: new Date('2026-07-10T00:00:00.000Z') };
        const docRef = (attachments) => ({
            resourceType: 'DocumentReference', id: 'r6', _uuid: 'uuid-r6', meta: {},
            content: attachments.map((attachment) => ({ attachment }))
        });
        const currentResource = docRef([{ _blobMeta: blobMetaA }]);
        const mergedResource = docRef([{ _blobMeta: blobMetaA }, { data: 'Qg==' }]);
        const finalResource = docRef([{ _blobMeta: { ...blobMetaA } }, { data: 'Qg==' }]);
        const requestInfo = { requestId: 'reconcile-req-6' };
        const patches = await ctx.mgr.reconcileLeavesAsync(finalResource, currentResource, mergedResource, true, requestInfo);
        expect(patches).toEqual([]);
        expect(finalResource.content[0].attachment).toEqual({ _blobMeta: blobMetaA });
        expect(finalResource.content[1].attachment).toEqual({ data: 'Qg==' });
    });

    const withDocumentReferenceFlag = (value) => {
        const key = 'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED';
        const saved = process.env[key];
        process.env[key] = value;
        const { mgr } = makeManager();
        if (saved === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = saved;
        }
        return mgr;
    };

    test('array path, smartMerge false: an omitted leaf clears only its own sidecar', async () => {
        const hashA = await computeContentHashAsync('QQ==');
        const blobMetaA = { hash: hashA, rawSize: 4, lastUpdated: new Date('2026-07-10T00:00:00.000Z') };
        const blobMetaB = { hash: 'hash-b', rawSize: 4, lastUpdated: new Date('2026-07-10T00:00:01.000Z') };
        const docRef = (attachments) => ({
            resourceType: 'DocumentReference', id: 'r7', _uuid: 'uuid-r7', meta: {},
            content: attachments.map((attachment) => ({ attachment }))
        });
        const currentResource = docRef([{ _blobMeta: blobMetaA }, { _blobMeta: blobMetaB }]);
        const mergedResource = docRef([{ data: 'QQ==' }]);
        const finalResource = docRef([{ _blobMeta: { ...blobMetaA } }]);
        const requestInfo = { requestId: 'reconcile-req-7' };
        const mgr = withDocumentReferenceFlag('1');
        const patches = await mgr.reconcileLeavesAsync(finalResource, currentResource, mergedResource, false, requestInfo);
        expect(patches).toEqual([{ op: 'remove', path: '/content/1/attachment/data' }]);
        expect(finalResource.content[0].attachment).toEqual({ _blobMeta: blobMetaA, data: 'QQ==' });
    });

    test('array path, smartMerge false, DocumentReference flag off: an omitted leaf keeps its sidecar', async () => {
        const blobMetaA = { hash: 'hash-a', rawSize: 4, lastUpdated: new Date('2026-07-10T00:00:00.000Z') };
        const blobMetaB = { hash: 'hash-b', rawSize: 4, lastUpdated: new Date('2026-07-10T00:00:01.000Z') };
        const docRef = (attachments) => ({
            resourceType: 'DocumentReference', id: 'r8', _uuid: 'uuid-r8', meta: {},
            content: attachments.map((attachment) => ({ attachment }))
        });
        const currentResource = docRef([{ _blobMeta: blobMetaA }, { _blobMeta: blobMetaB }]);
        // the elements as resourceMerger hands them over: recognised, each with its own pointer
        const mergedResource = docRef([{ title: 'a', _blobMeta: blobMetaA }, { title: 'b', _blobMeta: blobMetaB }]);
        const finalResource = docRef([{ _blobMeta: { ...blobMetaA }, title: 'a' }, { _blobMeta: { ...blobMetaB }, title: 'b' }]);
        const requestInfo = { requestId: 'reconcile-req-8' };
        const mgr = withDocumentReferenceFlag('0');
        const patches = await mgr.reconcileLeavesAsync(finalResource, currentResource, mergedResource, false, requestInfo);
        expect(patches).toEqual([]);
        expect(finalResource.content.map((item) => item.attachment._blobMeta)).toEqual([blobMetaA, blobMetaB]);
    });
});

describe('Base64DataManager — _processEntry marker check and hash-skip source (fix B)', () => {
    let ctx;
    beforeEach(() => { ctx = makeManager(); });

    test('marked leaf is skipped entirely: no clear, no upload, _blobMeta untouched', async () => {
        const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
        const resource = {
            resourceType: 'Binary', id: 'p1', _uuid: 'uuid-p1', meta: {},
            _blobMeta: { hash: 'stable-hash', rawSize: 1, lastUpdated }
        };
        const requestInfo = { requestId: 'process-entry-req-1' };
        ctx.mgr._stashUnchangedLeaf(requestInfo, 'uuid-p1', ['data'], []);
        await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, requestInfo);
        expect(resource._blobMeta).toEqual({ hash: 'stable-hash', rawSize: 1, lastUpdated });
        expect(ctx.client.uploadedData).toEqual({});
    });

    test('hash-skip compares against priorBlobMeta.hash, not a RETRIEVE-populated cache', async () => {
        // No RETRIEVE ever ran this request, so CURRENT_DATA_CACHE is empty — the old check
        // (_readCurrentData) would always see "changed" here; fix B must not.
        const data = 'QQ==';
        const hash = await computeContentHashAsync(data);
        const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
        const resource = {
            resourceType: 'Binary', id: 'p2', _uuid: 'uuid-p2', data, meta: {},
            _blobMeta: { hash, rawSize: 1, lastUpdated }
        };
        const requestInfo = { requestId: 'process-entry-req-2' };
        ctx.client.uploadedData[`Binary_4_0_0/uuid-p2/${lastUpdated.getTime()}`] = data;
        await ctx.mgr.transformAsync(resource, BLOB_OP.INSERT, requestInfo);
        // Unchanged: live key must NOT rotate.
        expect(resource._blobMeta.lastUpdated).toEqual(lastUpdated);
        expect(ctx.client.uploadedData).toEqual({
            [`Binary_4_0_0/uuid-p2/${lastUpdated.getTime()}`]: data
        });
    });
});

describe('Base64DataManager — BLOB_OP.DELETE (unit-only)', () => {
    // makeManager() (used by the describes above) points live and history at the SAME client
    // instance, which would hide exactly the live-vs-history distinction these tests assert.
    function makeManagerWithSeparateBuckets() {
        const liveClient = new MockS3Client({ bucketName: 'live', region: 'us-east-1' });
        const historyClient = new MockS3Client({ bucketName: 'history', region: 'us-east-1' });
        process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
        process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '64';
        const configManager = new ConfigManager();
        const requestSpecificCache = new RequestSpecificCache();
        const mgr = new Base64DataManager({
            base64FieldCloudStorageClient: liveClient, historyResourceCloudStorageClient: historyClient,
            configManager, requestSpecificCache
        });
        return { mgr, liveClient, historyClient };
    }

    test('already externalized, data absent: fetches from the live bucket and uploads to history bucket', async () => {
        const { mgr, liveClient, historyClient } = makeManagerWithSeparateBuckets();
        const data = 'QQ==';
        const hash = await computeContentHashAsync(data);
        const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
        liveClient.uploadedData[`Binary_4_0_0/uuid-d1/${lastUpdated.getTime()}`] = data;
        const resource = {
            resourceType: 'Binary', id: 'd1', _uuid: 'uuid-d1', meta: { lastUpdated },
            _blobMeta: { hash, rawSize: 1, lastUpdated }
        };
        await mgr.transformAsync(resource, BLOB_OP.DELETE);
        expect(historyClient.uploadedData[`Binary_4_0_0_History/uuid-d1/${hash}`]).toBe(data);
        expect(resource.data).toBeUndefined();
        expect(resource._blobMeta).toEqual({ hash, rawSize: 1, lastUpdated });
    });

    test('already externalized, data already inlined ($graph/$everything shape): uses in-memory bytes without touching the live bucket', async () => {
        const { mgr, liveClient, historyClient } = makeManagerWithSeparateBuckets();
        const data = 'QQ==';
        const hash = await computeContentHashAsync(data);
        const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        const resource = {
            resourceType: 'Binary', id: 'd2', _uuid: 'uuid-d2', meta: { lastUpdated }, data,
            _blobMeta: { hash, rawSize: 1, lastUpdated }
        };
        await mgr.transformAsync(resource, BLOB_OP.DELETE);
        expect(downloadSpy).not.toHaveBeenCalled();
        expect(historyClient.uploadedData[`Binary_4_0_0_History/uuid-d2/${hash}`]).toBe(data);
        expect(resource.data).toBeUndefined();
    });

    test('history object already exists: refreshes via copy-onto-self, never touches the live bucket', async () => {
        const { mgr, liveClient, historyClient } = makeManagerWithSeparateBuckets();
        const data = 'QQ==';
        const hash = await computeContentHashAsync(data);
        const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
        const historyKey = `Binary_4_0_0_History/uuid-d3/${hash}`;
        // Seeded — simulates an earlier version with identical content already persisted to history.
        historyClient.uploadedData[historyKey] = data;
        const downloadSpy = jest.spyOn(liveClient, 'downloadAsync');
        const resource = {
            resourceType: 'Binary', id: 'd3', _uuid: 'uuid-d3', meta: { lastUpdated },
            _blobMeta: { hash, rawSize: 1, lastUpdated }
        };
        await mgr.transformAsync(resource, BLOB_OP.DELETE);
        expect(historyClient.copyCalls).toContain(historyKey);
        expect(downloadSpy).not.toHaveBeenCalled();
        expect(resource.data).toBeUndefined();
    });

    test('never externalized, over threshold (feature was off when this version was written): computes hash, uploads to history, sets _blobMeta', async () => {
        const { mgr, historyClient } = makeManagerWithSeparateBuckets();
        mgr.base64FieldDataThresholdKB = 1; // 1 KB threshold for this test
        const data = 'A'.repeat(2048); // 2 KB — over threshold
        const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
        const resource = { resourceType: 'Binary', id: 'd4', _uuid: 'uuid-d4', meta: { lastUpdated }, data };
        await mgr.transformAsync(resource, BLOB_OP.DELETE);
        const hash = await computeContentHashAsync(data);
        expect(historyClient.uploadedData[`Binary_4_0_0_History/uuid-d4/${hash}`]).toBe(data);
        expect(resource.data).toBeUndefined();
        expect(resource._blobMeta).toEqual({ hash, rawSize: 2, lastUpdated });
    });

    test('never externalized, under threshold: no-op, no S3 traffic', async () => {
        const { mgr, liveClient, historyClient } = makeManagerWithSeparateBuckets();
        const data = 'QQ==';
        const resource = { resourceType: 'Binary', id: 'd5', _uuid: 'uuid-d5', meta: {}, data };
        await mgr.transformAsync(resource, BLOB_OP.DELETE);
        expect(resource.data).toBe(data);
        expect(resource._blobMeta).toBeUndefined();
        expect(Object.keys(liveClient.uploadedData)).toHaveLength(0);
        expect(Object.keys(historyClient.uploadedData)).toHaveLength(0);
    });

    test('already externalized, payload unrecoverable (neither live nor history bucket has it): logs and lets the delete proceed rather than throwing', async () => {
        const { mgr, historyClient } = makeManagerWithSeparateBuckets();
        const hash = 'unrecoverable-hash';
        const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
        // Neither bucket has an object at the relevant key — simulates a payload externalized
        // before delete-time history persistence existed, whose live object already expired with
        // no history copy ever made.
        const resource = {
            resourceType: 'Binary', id: 'd7', _uuid: 'uuid-d7', meta: { lastUpdated },
            _blobMeta: { hash, rawSize: 1, lastUpdated }
        };
        await expect(mgr.transformAsync(resource, BLOB_OP.DELETE)).resolves.toBe(resource);
        expect(Object.keys(historyClient.uploadedData)).toHaveLength(0);
        expect(resource.data).toBeUndefined();
    });

    test('S3 failure while persisting to history: throws, does not swallow the error', async () => {
        const { mgr, historyClient } = makeManagerWithSeparateBuckets();
        const data = 'QQ==';
        const hash = await computeContentHashAsync(data);
        const lastUpdated = new Date('2026-07-10T00:00:00.000Z');
        jest.spyOn(historyClient, 'copyObjectAsync').mockRejectedValue(new Error('S3 outage'));
        const resource = {
            resourceType: 'Binary', id: 'd6', _uuid: 'uuid-d6', meta: { lastUpdated }, data,
            _blobMeta: { hash, rawSize: 1, lastUpdated }
        };
        await expect(mgr.transformAsync(resource, BLOB_OP.DELETE))
            .rejects.toThrow(/Failed to persist base64 delete history payload/);
    });
});

describe('Base64DataManager — deleteLiveObjectAsync (live-folder sweep)', () => {
    let ctx;
    beforeEach(() => { ctx = makeManager(); });

    test('deletes every key at-or-below the target timestamp under the prefix and preserves a strictly newer key', async () => {
        const uuid = 'uuid-sweep-1';
        const staleKey = `Binary_4_0_0/${uuid}/1000`;
        const targetKey = `Binary_4_0_0/${uuid}/2000`;
        const newerKey = `Binary_4_0_0/${uuid}/3000`;
        ctx.client.uploadedData[staleKey] = 'stale-orphan';
        ctx.client.uploadedData[targetKey] = 'target';
        ctx.client.uploadedData[newerKey] = 'newer-concurrent-write';

        await ctx.mgr.deleteLiveObjectAsync('Binary', uuid, new Date(2000));

        expect(ctx.client.uploadedData[staleKey]).toBeUndefined();
        expect(ctx.client.uploadedData[targetKey]).toBeUndefined();
        expect(ctx.client.uploadedData[newerKey]).toBe('newer-concurrent-write');
    });

    test('skips an unparseable/foreign key under the prefix without deleting it', async () => {
        const uuid = 'uuid-sweep-2';
        const staleKey = `Binary_4_0_0/${uuid}/1000`;
        const targetKey = `Binary_4_0_0/${uuid}/2000`;
        const foreignKey = `Binary_4_0_0/${uuid}/not-a-timestamp`;
        ctx.client.uploadedData[staleKey] = 'stale-orphan';
        ctx.client.uploadedData[targetKey] = 'target';
        ctx.client.uploadedData[foreignKey] = 'unrelated-object';

        await ctx.mgr.deleteLiveObjectAsync('Binary', uuid, new Date(2000));

        expect(ctx.client.uploadedData[staleKey]).toBeUndefined();
        expect(ctx.client.uploadedData[targetKey]).toBeUndefined();
        expect(ctx.client.uploadedData[foreignKey]).toBe('unrelated-object');
    });

    test('also deletes {hash}/{ms} keys at or below the target timestamp and keeps a strictly newer one', async () => {
        const uuid = 'uuid-sweep-hash';
        const hash = await computeContentHashAsync('QQ==');
        const keyAt = (ms) => `DocumentReference_4_0_0/${uuid}/${hash}/${ms}`;
        [1000, 2000, 3000].forEach((ms) => { ctx.client.uploadedData[keyAt(ms)] = `v${ms}`; });

        await ctx.mgr.deleteLiveObjectAsync('DocumentReference', uuid, new Date(2000));

        expect(Object.keys(ctx.client.uploadedData)).toEqual([keyAt(3000)]);
    });

    test("one key's delete failure doesn't prevent other keys in the same sweep from being deleted", async () => {
        const uuid = 'uuid-sweep-3';
        const staleKey = `Binary_4_0_0/${uuid}/1000`;
        const targetKey = `Binary_4_0_0/${uuid}/2000`;
        ctx.client.uploadedData[staleKey] = 'stale-orphan';
        ctx.client.uploadedData[targetKey] = 'target';
        jest.spyOn(ctx.client, 'deleteObjectsAsync').mockImplementation(async ({ filePaths }) => {
            const deletedKeys = [];
            const errors = [];
            for (const filePath of filePaths) {
                if (filePath === targetKey) {
                    errors.push({ Key: filePath, Code: 'InternalError', Message: 'S3 outage' });
                    continue;
                }
                delete ctx.client.uploadedData[filePath];
                deletedKeys.push(filePath);
            }
            return { deletedKeys, errors };
        });

        await expect(ctx.mgr.deleteLiveObjectAsync('Binary', uuid, new Date(2000))).resolves.toBeUndefined();

        expect(ctx.client.uploadedData[staleKey]).toBeUndefined();
    });

    test('a listObjectsAsync failure is caught and logged: never throws and never attempts a delete', async () => {
        jest.spyOn(ctx.client, 'listObjectsAsync').mockRejectedValue(new Error('S3 outage'));
        const deleteSpy = jest.spyOn(ctx.client, 'deleteObjectsAsync');

        await expect(ctx.mgr.deleteLiveObjectAsync('Binary', 'uuid-sweep-4', new Date(2000))).resolves.toBeUndefined();

        expect(deleteSpy).not.toHaveBeenCalled();
    });
});

describe('Base64DataManager — DocumentReference attachments behind their own flag', () => {
    const DATA = 'U3ludGhldGljIGF0dGFjaG1lbnQgYnl0ZXM=';
    const NEW_DATA = 'TmV3IHN5bnRoZXRpYyBieXRlcw==';
    const FLAG_KEYS = [
        'BASE64_FIELD_CLOUD_STORAGE_ENABLED',
        'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED',
        'BASE64_FIELD_DATA_THRESHOLD_KB'
    ];

    function setEnvValue(key, value) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }

    // Builds a manager with the given flags (threshold 0 KB, so any data is externalized) and
    // restores the env right away: the manager reads its config in the constructor.
    function makeDocumentReferenceManager({ globalFlag = '1', documentReferenceFlag, client }) {
        const saved = FLAG_KEYS.map((key) => process.env[key]);
        setEnvValue(FLAG_KEYS[0], globalFlag);
        setEnvValue(FLAG_KEYS[1], documentReferenceFlag);
        setEnvValue(FLAG_KEYS[2], '0');
        try {
            const s3Client = client || new MockS3Client({ bucketName: 'b', region: 'us-east-1' });
            const mgr = new Base64DataManager({
                base64FieldCloudStorageClient: s3Client,
                historyResourceCloudStorageClient: s3Client,
                configManager: new ConfigManager(),
                requestSpecificCache: new RequestSpecificCache()
            });
            return { mgr, client: s3Client };
        } finally {
            FLAG_KEYS.forEach((key, i) => setEnvValue(key, saved[i]));
        }
    }

    const ATTACHMENT_PATHS = [
        ['content[].attachment', (attachment) => ({ content: [{ attachment }] }), (doc) => doc.content[0].attachment],
        ['extension[].valueAttachment', (valueAttachment) => ({ extension: [{ url: 'http://example.org/a', valueAttachment }] }), (doc) => doc.extension[0].valueAttachment],
        ['modifierExtension[].valueAttachment', (valueAttachment) => ({ modifierExtension: [{ url: 'http://example.org/m', valueAttachment }] }), (doc) => doc.modifierExtension[0].valueAttachment]
    ];

    function documentReference(uuid, body) {
        return {
            resourceType: 'DocumentReference', id: 'doc-1', _uuid: uuid,
            meta: { lastUpdated: new Date('2026-07-10T00:00:00.000Z') }, ...body
        };
    }

    test.each([
        ['Binary', undefined, true],
        ['Binary', '1', true],
        ['DocumentReference', undefined, false],
        ['DocumentReference', '1', true]
    ])('isResourceTypeEnabled(%p) with the DocumentReference flag %p is %p', (resourceType, documentReferenceFlag, expected) => {
        const { mgr } = makeDocumentReferenceManager({ documentReferenceFlag });

        expect(mgr.isResourceTypeEnabled(resourceType)).toBe(expected);
    });

    test.each(ATTACHMENT_PATHS)('flag on: data at %s is uploaded on write and read back', async (_name, build, leafOf) => {
        const { mgr, client } = makeDocumentReferenceManager({ documentReferenceFlag: '1' });
        const doc = documentReference('uuid-on', build({ contentType: 'text/plain', data: DATA }));

        await mgr.transformAsync(doc, BLOB_OP.INSERT, { requestId: 'write' });
        const written = leafOf(doc);
        await mgr.transformAsync(doc, BLOB_OP.RETRIEVE, { requestId: 'read' });

        expect(written._blobMeta.hash).toBe(await computeContentHashAsync(DATA));
        expect(Object.values(client.uploadedData)).toContain(DATA);
        expect(leafOf(doc).data).toBe(DATA);
    });

    test.each(ATTACHMENT_PATHS)('flag off: data at %s stays inline and nothing is uploaded', async (_name, build, leafOf) => {
        const { mgr, client } = makeDocumentReferenceManager({});
        const doc = documentReference('uuid-off', build({ contentType: 'text/plain', data: DATA }));

        await mgr.transformAsync(doc, BLOB_OP.INSERT, { requestId: 'write' });

        expect(leafOf(doc).data).toBe(DATA);
        expect(leafOf(doc)._blobMeta).toBeUndefined();
        expect(client.uploadedData).toEqual({});
    });

    test('flag off: new data or a new GridFS file drops the pointer, an untouched leaf keeps it, the old object stays', async () => {
        const { mgr, client } = makeDocumentReferenceManager({});
        const lastUpdated = new Date('2026-07-01T00:00:00.000Z');
        const pointer = () => ({ hash: 'stored-hash', rawSize: 1, lastUpdated });
        const oldKey = mgr._buildLiveKey('DocumentReference', 'uuid-drop', lastUpdated.getTime());
        client.uploadedData[oldKey] = DATA;
        const doc = documentReference('uuid-drop', {
            content: [
                { attachment: { data: NEW_DATA, _blobMeta: pointer() } },
                { attachment: { _file_id: '65a000000000000000000001', _blobMeta: pointer() } },
                { attachment: { _blobMeta: pointer() } }
            ]
        });
        const requestInfo = { requestId: 'write-off' };

        await mgr.transformAsync(doc, BLOB_OP.INSERT, requestInfo);
        await mgr.cleanupPreviousLiveObjectAsync(doc, requestInfo);

        expect(doc.content.map((c) => c.attachment._blobMeta !== undefined)).toEqual([false, false, true]);
        expect(doc.content[0].attachment.data).toBe(NEW_DATA);
        expect(client.uploadedData).toEqual({ [oldKey]: DATA });
    });

    test('flag off then on again: the stored pointer is read without data and no error, then with the same data', async () => {
        const { mgr: onManager, client } = makeDocumentReferenceManager({ documentReferenceFlag: '1' });
        const stored = documentReference('uuid-rollback', { content: [{ attachment: { data: DATA } }] });
        await onManager.transformAsync(stored, BLOB_OP.INSERT, { requestId: 'write' });
        const { mgr: offManager } = makeDocumentReferenceManager({ client });
        const { mgr: onAgainManager } = makeDocumentReferenceManager({ documentReferenceFlag: '1', client });
        const readWithFlagOff = structuredClone(stored);
        const readWithFlagOnAgain = structuredClone(stored);

        await offManager.transformAsync(readWithFlagOff, BLOB_OP.RETRIEVE, { requestId: 'read-off' });
        await onAgainManager.transformAsync(readWithFlagOnAgain, BLOB_OP.RETRIEVE, { requestId: 'read-on' });

        expect(readWithFlagOff.content[0].attachment.data).toBeUndefined();
        expect(readWithFlagOff.content[0].attachment._blobMeta).toEqual(stored.content[0].attachment._blobMeta);
        expect(readWithFlagOnAgain.content[0].attachment.data).toBe(DATA);
    });

    test('flag off: delete keeps the history copy of a stored pointer but does not externalize inline data', async () => {
        const { mgr, client } = makeDocumentReferenceManager({});
        const lastUpdated = new Date('2026-07-01T00:00:00.000Z');
        const hash = await computeContentHashAsync(DATA);
        client.uploadedData[`DocumentReference_4_0_0/uuid-del/${hash}/${lastUpdated.getTime()}`] = DATA;
        const doc = documentReference('uuid-del', {
            content: [
                { attachment: { _blobMeta: { hash, rawSize: 1, lastUpdated } } },
                { attachment: { data: NEW_DATA } }
            ]
        });

        await mgr.transformAsync(doc, BLOB_OP.DELETE);

        expect(client.uploadedData[mgr._buildHistoryKey('DocumentReference', 'uuid-del', hash)]).toBe(DATA);
        expect(doc.content[1].attachment).toEqual({ data: NEW_DATA });
        expect(Object.keys(client.uploadedData)).toHaveLength(2);
    });

    test.each([
        ['0', '1', 1],
        ['1', '1', 0],
        ['0', undefined, 0]
    ])('global flag %p and DocumentReference flag %p log %p warning(s)', (globalFlag, documentReferenceFlag, warnings) => {
        const warnSpy = jest.spyOn(getLogger(), 'warn');
        try {
            makeDocumentReferenceManager({ globalFlag, documentReferenceFlag });

            const flagWarnings = warnSpy.mock.calls.filter(
                ([message]) => String(message).includes('BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED')
            );
            expect(flagWarnings).toHaveLength(warnings);
        } finally {
            warnSpy.mockRestore();
        }
    });
});
