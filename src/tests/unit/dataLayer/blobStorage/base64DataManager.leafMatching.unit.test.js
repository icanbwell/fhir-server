'use strict';

// What a request tells about an attachment it wrote is matched to an attachment of the version it
// is written over by what the attachment is (its body without the data and the pointer) and by the
// pointers, not by the position: see `resolveWriteForExternalizedDataChange`.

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
const FOLDER = `DocumentReference_4_0_0/${UUID}/`;
const REQUEST = { requestId: 'leaf-matching' };
const DATA_SEGMENTS = ['content', '[]', 'attachment', 'data'];
const bytesOf = (n) => String.fromCharCode(65 + n).repeat(64);

function makeManager() {
    process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
    process.env.BASE64_FIELD_DATA_THRESHOLD_KB = '0';
    process.env.BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED = '1';
    const live = new MockS3Client({ bucketName: 'live', region: 'us-east-1' });
    const manager = new Base64DataManager({
        base64FieldCloudStorageClient: live,
        historyResourceCloudStorageClient: new MockS3Client({ bucketName: 'h', region: 'r' }),
        configManager: new ConfigManager(),
        requestSpecificCache: new RequestSpecificCache(),
        preSaveManager: new PreSaveManager({ preSaveHandlers: [] })
    });
    return { manager, live };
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

// a stored attachment: its body and, with `n`, a pointer to bytes number n
const stored = async (title, n, index, ms = 1000) => ({
    attachment: {
        contentType: 'text/plain', title,
        ...(n === undefined ? {} : {
            _blobMeta: {
                hash: await computeContentHashAsync(bytesOf(n)), rawSize: 1,
                lastUpdated: new Date(ms), path: `content/${index}/attachment`
            }
        })
    }
});
const documentOf = (...content) => ({
    resourceType: 'DocumentReference', id: 'd1', _uuid: UUID, meta: {}, content
});
const readAt = (manager, index) => manager._readStashedOriginalData(
    REQUEST, UUID, DATA_SEGMENTS, [index]
);
const hashOf = (document, index) => document.content[index].attachment._blobMeta.hash;

// What the request wrote at `index`: the attachment as it was when the request uploaded it
const stash = async (manager, live, { body, index, n, previous, changed = true, ms = 5000 }) => {
    const entry = {
        hash: await computeContentHashAsync(bytesOf(n)), content: bytesOf(n), changed, rawSize: 1,
        lastUpdated: new Date(ms), path: `content/${index}/attachment`,
        bodyFingerprint: await manager._fingerprintLeafElementAsync(
            { content: [body] }, DATA_SEGMENTS, [0], '_blobMeta'
        )
    };
    if (previous) {
        entry.previousLastUpdated = new Date(previous.ms);
        entry.previousPath = previous.path;
    }
    live.uploadedData[`${FOLDER}${entry.path}/${ms}`] = bytesOf(n);
    manager._stashOriginalData(REQUEST, UUID, DATA_SEGMENTS, [index], entry);
    return entry;
};

const resolve = (manager, written, current) => manager.resolveWriteForExternalizedDataChange(
    written, current, REQUEST, (stored) => deepcopy(stored)
);

describe('the fingerprint of the body of an attachment', () => {
    test('is the same whatever the data, the pointer and the order of the keys', async () => {
        const { manager } = makeManager();
        const plain = { content: [{ attachment: { contentType: 'text/plain', title: 'a' } }] };
        const heavy = {
            content: [{
                attachment: {
                    title: 'a', data: 'QUJD', contentType: 'text/plain',
                    _blobMeta: { hash: 'h', lastUpdated: new Date(1) }
                }
            }]
        };

        const fingerprint = (resource) => manager
            ._fingerprintLeafElementAsync(resource, DATA_SEGMENTS, [0], '_blobMeta');
        expect(await fingerprint(heavy)).toBe(await fingerprint(plain));
    });

    test.each([
        ['another title', { attachment: { contentType: 'text/plain', title: 'b' } }],
        ['another field of the element', {
            format: { code: 'x' }, attachment: { contentType: 'text/plain', title: 'a' }
        }]
    ])('differs for %s', async (_name, other) => {
        const { manager } = makeManager();
        const base = { content: [{ attachment: { contentType: 'text/plain', title: 'a' } }] };

        expect(await manager._fingerprintLeafElementAsync(
            { content: [other] }, DATA_SEGMENTS, [0], '_blobMeta'
        )).not.toBe(await manager._fingerprintLeafElementAsync(
            base, DATA_SEGMENTS, [0], '_blobMeta'
        ));
    });
});

// Assumption: the request and the stored version write a date the same way, as a date or as its
// ISO text with the milliseconds (a Date and that text give one fingerprint, below). The same
// moment written in another form (a date only, an offset) gives another fingerprint: the
// attachments are then not matched, which ends in Base64LeafConflict, never in a wrong match.
describe('the fingerprint of an element with values of every kind', () => {
    const extraOf = (changes = {}) => ({
        flag: true, count: 0, nested: { b: 1, a: [1, { y: 1, x: 2 }], c: null }, ...changes
    });
    const element = (overrides = {}) => ({
        attachment: {
            contentType: 'text/plain', title: 'a', size: 12, language: 'en',
            creation: new Date('2026-01-02T03:04:05.000Z'), data: 'QUJD',
            _blobMeta: { hash: 'h' }
        },
        extra: extraOf(),
        ...overrides
    });
    const fingerprint = (manager, content) => manager._fingerprintLeafElementAsync(
        { content: [content] }, DATA_SEGMENTS, [0], '_blobMeta'
    );

    test('does not depend on key order, or on a date being a date or its ISO text', async () => {
        const { manager } = makeManager();
        const reordered = {
            extra: { nested: { c: null, a: [1, { x: 2, y: 1 }], b: 1 }, count: 0, flag: true },
            attachment: {
                _blobMeta: { hash: 'other' }, data: 'REVG', language: 'en', size: 12,
                creation: '2026-01-02T03:04:05.000Z', title: 'a', contentType: 'text/plain'
            }
        };

        expect(await fingerprint(manager, reordered)).toBe(await fingerprint(manager, element()));
    });

    test.each([
        ['a boolean', { extra: extraOf({ flag: false }) }],
        ['a number', { extra: extraOf({ count: 1 }) }],
        ['zero for false', { extra: extraOf({ count: false }) }],
        ['a nested value', {
            extra: extraOf({ nested: { b: 2, a: [1, { y: 1, x: 2 }], c: null } })
        }],
        ['the order of an array', {
            extra: extraOf({ nested: { b: 1, a: [{ y: 1, x: 2 }, 1], c: null } })
        }],
        ['a null that is gone', { extra: extraOf({ nested: { b: 1, a: [1, { y: 1, x: 2 }] } }) }],
        ['a date', {
            attachment: { ...element().attachment, creation: new Date('2026-01-02T03:04:06.000Z') }
        }]
    ])('differs for %s', async (_name, overrides) => {
        const { manager } = makeManager();

        expect(await fingerprint(manager, element(overrides)))
            .not.toBe(await fingerprint(manager, element()));
    });
});

describe('an attachment of the request is matched to one of the version it is written over', () => {
    test('its own pointer is found: nothing to do, wherever it sits', async () => {
        const { manager, live } = makeManager();
        const body = (await stored('a', undefined, 0)).attachment;
        await stash(manager, live, { body: { attachment: body }, index: 0, n: 1, ms: 5000 });
        const current = documentOf(await stored('x', 9, 0), await stored('a', 1, 0, 5000));
        current.content[1].attachment._blobMeta.path = 'content/0/attachment';

        const written = await resolve(manager, deepcopy(current), current);

        expect(hashOf(written, 0)).toBe(hashOf(current, 0));
        expect(hashOf(written, 1)).toBe(hashOf(current, 1));
    });

    test('one attachment of that body, other bytes: the request wins there', async () => {
        const { manager, live } = makeManager();
        const body = await stored('b', undefined, 1);
        // an edit of the attachment b, which the request read at position 1
        await stash(manager, live, {
            body, index: 1, n: 2, previous: { ms: 900, path: 'content/1/attachment' }
        });
        // the version now has x first: the position of b is not the one of the request
        const current = documentOf(
            await stored('x', 9, 0), await stored('a', 0, 1), await stored('b', 1, 2)
        );

        const written = await resolve(manager, deepcopy(current), current);

        expect(hashOf(written, 0)).toBe(hashOf(current, 0));
        expect(hashOf(written, 1)).toBe(hashOf(current, 1));
        expect(hashOf(written, 2)).toBe(await computeContentHashAsync(bytesOf(2)));
        expect(Object.values(live.uploadedData)).toContain(bytesOf(2));
    });

    test('the pointer the request read is still on one attachment: it is edited', async () => {
        const { manager, live } = makeManager();
        const body = await stored('a', undefined, 0);
        await stash(manager, live, {
            body, index: 0, n: 3, previous: { ms: 1000, path: 'content/0/attachment' }
        });
        // another attachment of the same body was appended, with other bytes
        const current = documentOf(await stored('a', 0, 0, 1000), await stored('a', 2, 1, 2000));

        const written = await resolve(manager, deepcopy(current), current);

        expect(hashOf(written, 0)).toBe(await computeContentHashAsync(bytesOf(3)));
        expect(hashOf(written, 1)).toBe(hashOf(current, 1));
    });

    test('no attachment of that body: Base64LeafConflict', async () => {
        const { manager, live } = makeManager();
        await stash(manager, live, { body: await stored('b', undefined, 0), index: 0, n: 2 });
        const current = documentOf(await stored('c', 1, 0));

        await expect(resolve(manager, deepcopy(current), current)).rejects.toMatchObject({
            statusCode: 409, name: 'Base64LeafConflict'
        });
    });

    test('a copy of the request attachment with no pointer is the one that gets it', async () => {
        const { manager, live } = makeManager();
        await stash(manager, live, { body: await stored('n', undefined, 1), index: 1, n: 5 });
        const current = documentOf(await stored('a', 0, 0));
        const written = deepcopy(current);
        written.content.push(await stored('n', undefined, 1));

        const result = await resolve(manager, written, current);

        expect(hashOf(result, 0)).toBe(hashOf(current, 0));
        expect(hashOf(result, 1)).toBe(await computeContentHashAsync(bytesOf(5)));
    });

    // the positions of the request are taken in their order as numbers: 2 comes before 10
    test('eleven copies of one body each get the attachment of the request at their place',
        async () => {
        const { manager, live } = makeManager();
        const count = 11;
        for (let index = 0; index < count; index++) {
            await stash(manager, live, {
                body: await stored('same', undefined, index), index, n: index, ms: 5000 + index
            });
        }
        const current = documentOf();
        const written = documentOf(...await Promise.all(
            Array.from({ length: count }, (_, index) => stored('same', undefined, index))
        ));

        const result = await resolve(manager, written, current);

        for (let index = 0; index < count; index++) {
            expect(hashOf(result, index)).toBe(await computeContentHashAsync(bytesOf(index)));
        }
    });

    test('two copies for one attachment of the request: Base64LeafConflict', async () => {
        const { manager, live } = makeManager();
        await stash(manager, live, { body: await stored('n', undefined, 1), index: 1, n: 5 });
        const current = documentOf(await stored('a', 0, 0));
        const written = deepcopy(current);
        written.content.push(await stored('n', undefined, 1), await stored('n', undefined, 2));

        await expect(resolve(manager, written, current)).rejects.toMatchObject({
            statusCode: 409, name: 'Base64LeafConflict'
        });
    });

    test('a new attachment of the request is not written over one of the same body', async () => {
        const { manager, live } = makeManager();
        await stash(manager, live, { body: await stored('a', undefined, 1), index: 1, n: 5 });
        const current = documentOf(await stored('b', 1, 0), await stored('a', 2, 1));

        await expect(resolve(manager, deepcopy(current), current)).rejects.toMatchObject({
            name: 'Base64LeafConflict'
        });
        expect(hashOf(current, 1)).toBe(await computeContentHashAsync(bytesOf(2)));
    });

    test.each([
        ['all with the bytes of the request: nothing to do', [4, 4], false],
        ['one with other bytes: Base64LeafConflict', [4, 6], true]
    ])('several attachments of that body, %s', async (_name, stored_, conflict) => {
        const { manager, live } = makeManager();
        await stash(manager, live, {
            body: await stored('s', undefined, 0), index: 0, n: 4, changed: false
        });
        const current = documentOf(
            await stored('s', stored_[0], 0), await stored('s', stored_[1], 1)
        );

        const outcome = resolve(manager, deepcopy(current), current);

        if (conflict) {
            await expect(outcome).rejects.toMatchObject({ name: 'Base64LeafConflict' });
        } else {
            const written = await outcome;
            expect(hashOf(written, 0)).toBe(hashOf(current, 0));
            expect(hashOf(written, 1)).toBe(hashOf(current, 1));
        }
    });

    test('what the request stashed for a position follows the attachment', async () => {
        const { manager, live } = makeManager();
        await stash(manager, live, {
            body: await stored('b', undefined, 0), index: 0, n: 2,
            previous: { ms: 900, path: 'content/0/attachment' }
        });
        const current = documentOf(await stored('x', 9, 0), await stored('b', 1, 1));

        await resolve(manager, deepcopy(current), current);

        // position 0 holds x now: nothing of the request is stashed there any more
        expect(readAt(manager, 0)).toBeNull();
        expect(readAt(manager, 1).hash).toBe(await computeContentHashAsync(bytesOf(2)));
    });
});
