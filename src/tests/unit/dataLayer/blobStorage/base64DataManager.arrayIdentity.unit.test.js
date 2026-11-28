'use strict';

// A merge that takes an element out of an array (an id ending in -delete), or a PUT with the flag
// off that reorders it, puts the attachments at other positions. Each stored attachment is found
// again in the result by the id of its element, else by the fingerprint of its body.

const { afterEach, describe, expect, test } = require('@jest/globals');
const deepcopy = require('deepcopy');
const { Base64DataManager } = require('../../../../dataLayer/base64DataManager');
const { computeContentHashAsync } = require('../../../../utils/contentHash');
const { MockS3Client } = require('../../../integration/export/mocks/s3Client');
const { ConfigManager } = require('../../../../utils/configManager');
const { RequestSpecificCache } = require('../../../../utils/requestSpecificCache');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');

const ENV_KEYS = [
    'BASE64_FIELD_CLOUD_STORAGE_ENABLED',
    'BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED',
    'BASE64_FIELD_DATA_THRESHOLD_KB'
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const UUID = '3f2b8c1e-5d4a-4e7b-9c6d-1a2b3c4d5e6f';
const REQUEST = { requestId: 'array-identity' };
const DATA_SEGMENTS = ['content', '[]', 'attachment', 'data'];
const bytesOf = (n) => String.fromCharCode(65 + n).repeat(64);

function makeManager({ documentReferenceFlag = true } = {}) {
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '0';
    if (documentReferenceFlag) {
        process.env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED = '1';
    } else {
        delete process.env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED;
    }
    return new Base64DataManager({
        base64FieldCloudStorageClient: new MockS3Client({ bucketName: 'live', region: 'r' }),
        historyResourceCloudStorageClient: new MockS3Client({ bucketName: 'h', region: 'r' }),
        configManager: new ConfigManager(),
        requestSpecificCache: new RequestSpecificCache(),
        preSaveManager: new PreSaveManager({ preSaveHandlers: [] })
    });
}

afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
});

// a stored element: its id (when it has one), a title, and a pointer to bytes number n
const stored = async (title, n, index, id) => ({
    ...(id ? { id } : {}),
    attachment: {
        contentType: 'text/plain', title,
        _blobMeta: {
            hash: await computeContentHashAsync(bytesOf(n)), rawSize: 1,
            lastUpdated: new Date(1000 + index), path: `content/${index}/attachment`
        }
    }
});
// what the merge made of an element: the same body, with no pointer (and data where it has some)
const merged = (title, id, n) => ({
    ...(id ? { id } : {}),
    attachment: {
        contentType: 'text/plain', title, ...(n === undefined ? {} : { data: bytesOf(n) })
    }
});
const documentOf = (...content) => ({
    resourceType: 'DocumentReference', id: 'd1', _uuid: UUID, meta: {}, content
});
const KEY = '0|';
const identify = (manager, current, result, smartMerge, incoming = result) => manager
    .captureArrayIdentitiesAsync({
        mergedObject: result, currentResource: current, resourceToMerge: incoming, smartMerge
    });
// the request that takes the element with this id out
const removing = (...ids) => documentOf(
    ...ids.map((id) => ({ id: `${id}-delete`, attachment: { contentType: 'text/plain' } }))
);
const threeStored = async () => documentOf(
    await stored('a', 0, 0, 'a1'), await stored('b', 1, 1, 'b1'), await stored('c', 2, 2, 'c1')
);

describe('captureArrayIdentitiesAsync finds each stored attachment in the merged array', () => {
    test('by the id of its element: the first of three was removed', async () => {
        const manager = makeManager();
        const result = documentOf(merged('b', 'b1'), merged('c', 'c1'));

        const identities = await identify(
            manager, await threeStored(), result, true, removing('a1')
        );

        expect(identities.get(KEY).storedToFinal).toStrictEqual([null, 0, 1]);
    });

    test('by the fingerprint of the body when there is no id', async () => {
        const manager = makeManager();
        const current = documentOf(
            await stored('x', 9, 0, 'x1'), await stored('b', 1, 1), await stored('c', 2, 2)
        );
        const result = documentOf(merged('c'), merged('b'));

        const identities = await identify(manager, current, result, true, removing('x1'));

        expect(identities.get(KEY).storedToFinal).toStrictEqual([null, 1, 0]);
    });

    test('the data of an element that came with the request is kept for its position', async () => {
        const manager = makeManager();
        const result = documentOf(merged('b', 'b1', 7), merged('c', 'c1'));

        const identities = await identify(
            manager, await threeStored(), result, true, removing('a1')
        );

        expect(identities.get(KEY).finalValues).toStrictEqual([bytesOf(7), undefined]);
    });

    test('an array that is merged in place is not covered', async () => {
        const manager = makeManager();
        const current = documentOf(await stored('a', 0, 0), await stored('b', 1, 1));
        const result = documentOf(merged('a'), merged('b'), merged('n', undefined, 5));

        expect((await identify(manager, current, result, true)).size).toBe(0);
    });

    test('a PUT with the flag on is not covered: its index is its identity', async () => {
        const manager = makeManager();
        const current = documentOf(await stored('first', 0, 0), await stored('second', 1, 1));
        const result = documentOf(merged('second'), merged('first'));

        expect((await identify(manager, current, result, false)).size).toBe(0);
    });

    test.each([
        ['different bytes', [0, 1], true],
        ['the same bytes', [0, 0], false]
    ])('alike bodies, %s, in a merge that removes an element', async (_name, bytes, conflict) => {
        const manager = makeManager();
        const current = documentOf(
            await stored('x', 9, 0, 'x1'),
            await stored('same', bytes[0], 1),
            await stored('same', bytes[1], 2)
        );
        const result = documentOf(merged('same'), merged('same'));

        const outcome = identify(manager, current, result, true, removing('x1'));

        if (conflict) {
            await expect(outcome).rejects.toMatchObject({
                statusCode: 409, name: 'Base64LeafConflict'
            });
        } else {
            expect((await outcome).get(KEY).storedToFinal).toStrictEqual([null, 0, 1]);
        }
    });

    test('a PUT with the flag off pairs alike bodies in their order, no conflict', async () => {
        const manager = makeManager({ documentReferenceFlag: false });
        const current = documentOf(await stored('same', 0, 0), await stored('same', 1, 1));
        const result = documentOf(merged('same'), merged('same'));

        const identities = await identify(manager, current, result, false);

        expect(identities.get(KEY).storedToFinal).toStrictEqual([0, 1]);
    });

    test('a PUT with the flag off finds a swapped pair by its bodies', async () => {
        const manager = makeManager({ documentReferenceFlag: false });
        const current = documentOf(await stored('first', 0, 0), await stored('second', 1, 1));
        const result = documentOf(merged('second'), merged('first'));

        const identities = await identify(manager, current, result, false);

        expect(identities.get(KEY).storedToFinal).toStrictEqual([1, 0]);
    });
});

describe('reconcileLeavesAsync puts each pointer on its element', () => {
    // what the index-wise patch left: the bodies of the merge, the pointers of the stored version
    const patchedLike = (current, bodies) => {
        const written = deepcopy(current);
        written.content = bodies.map((body, index) => {
            const pointer = current.content[index] && current.content[index].attachment._blobMeta;
            const attachment = { ...body.attachment, ...(pointer ? { _blobMeta: pointer } : {}) };
            return { ...body, attachment };
        });
        return written;
    };
    const reconcile = (manager, written, current, result, smartMerge, identities) => manager
        .reconcileLeavesAsync(written, current, result, smartMerge, REQUEST, null, identities);
    const pointerOf = (document, index) => document.content[index].attachment._blobMeta;
    const stashAt = (manager, index) => manager._readStashedOriginalData(
        REQUEST, UUID, DATA_SEGMENTS, [index]
    );

    test('removing the first of three: survivors have their pointers and stash', async () => {
        const manager = makeManager();
        const current = await threeStored();
        const result = documentOf(merged('b', 'b1'), merged('c', 'c1'));
        const identities = await identify(manager, current, result, true, removing('a1'));
        const written = patchedLike(current, result.content);

        await reconcile(manager, written, current, result, true, identities);

        expect(pointerOf(written, 0)).toStrictEqual(pointerOf(current, 1));
        expect(pointerOf(written, 1)).toStrictEqual(pointerOf(current, 2));
        expect(stashAt(manager, 0).hash).toBe(pointerOf(current, 1).hash);
        expect(stashAt(manager, 1).hash).toBe(pointerOf(current, 2).hash);
    });

    test('a new element does not take the pointer of the stored one at its position', async () => {
        const manager = makeManager();
        const current = documentOf(await stored('a', 0, 0, 'a1'), await stored('b', 1, 1, 'b1'));
        const result = documentOf(merged('b', 'b1'), merged('n', 'n1', 5));
        const identities = await identify(manager, current, result, true, removing('a1'));
        const written = patchedLike(current, result.content);

        await reconcile(manager, written, current, result, true, identities);

        expect(pointerOf(written, 0)).toStrictEqual(pointerOf(current, 1));
        expect(pointerOf(written, 1)).toBeUndefined();
    });

    test('a PUT with the flag off that swaps two attachments swaps their pointers', async () => {
        const manager = makeManager({ documentReferenceFlag: false });
        const current = documentOf(await stored('first', 0, 0), await stored('second', 1, 1));
        const result = documentOf(merged('second'), merged('first'));
        const identities = await identify(manager, current, result, false);
        const written = patchedLike(current, result.content);

        await reconcile(manager, written, current, result, false, identities);

        expect(pointerOf(written, 0)).toStrictEqual(pointerOf(current, 1));
        expect(pointerOf(written, 1)).toStrictEqual(pointerOf(current, 0));
    });
});
