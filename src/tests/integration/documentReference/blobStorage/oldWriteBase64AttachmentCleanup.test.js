'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// Which live objects a write or a DELETE of a DocumentReference removes. A write sweeps only the
// objects of the attachment it replaced, older than the one it replaced (that one and the new one
// stay), and never an object a pointer of the written document leads to. A DELETE removes the
// objects of every attachment. With the DocumentReference flag off nothing is removed by a write.

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, mockHttpContext
} = require('../../common');
const {
    ENV_FLAG_OFF, ENV_ON, WRITES, attachmentOf, buildDocumentReference, createRequestAsync,
    getLiveObjects, getMongoDocument, restoreEnv, saveEnv, settle
} = require('./blobStorageTestSupport');

// A distinct payload per number: 2048 characters of one letter, above the 1 KB threshold
const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
const contentOf = (...numbers) => numbers.map((n) => ({ attachment: attachmentOf(dataOf(n)) }));
// content elements with an id: a $merge pairs a sent element with the stored one by id (without an
// id, an element that differs is added after the stored ones)
const contentWithIds = (...numbers) => numbers.map((n, index) => ({
    id: `item-${index}`, attachment: attachmentOf(dataOf(n))
}));
// content elements by [element id, payload number], in the order given
const itemsOf = (...pairs) => pairs.map(([id, n]) => ({ id, attachment: attachmentOf(dataOf(n)) }));

const keyOf = (uuid, blobMeta) => `DocumentReference_4_0_0/${uuid}/${blobMeta.path}/` +
    `${new Date(blobMeta.lastUpdated).getTime()}`;
const liveKeys = (uuid) => getLiveObjects(uuid).map(([key]) => key).sort();
const keysOfPath = (uuid, path) => liveKeys(uuid)
    .filter((key) => key.startsWith(`DocumentReference_4_0_0/${uuid}/${path}/`));
const pointerKeys = (stored) => stored.content
    .filter(({ attachment }) => attachment._blobMeta)
    .map(({ attachment }) => keyOf(stored._uuid, attachment._blobMeta));

describe('DocumentReference live objects a write or a DELETE removes', () => {
    let savedEnv;
    let requestId;
    let request;

    beforeEach(async () => {
        savedEnv = saveEnv();
        await commonBeforeEach();
        requestId = mockHttpContext();
        request = await createRequestAsync(ENV_ON);
    });

    afterEach(async () => {
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    const createWith = async (id, content) => {
        const created = await WRITES.post(request, buildDocumentReference({ id, content }));
        await settle(requestId);
        return created.body.id;
    };

    const SEND = {
        put: (id, content) => request
            .put(`/4_0_0/DocumentReference/${id}`)
            .send(buildDocumentReference({ id, content }))
            .set(getHeaders()),
        merge: (id, content) => request
            .post('/4_0_0/DocumentReference/$merge')
            .send(buildDocumentReference({ id, content }))
            .set(getHeaders())
    };
    const write = async (how, id, content) => {
        const response = await SEND[how](id, content);
        expect(response.status).toBeLessThan(300);
        await settle(requestId);
    };

    const readData = async (id) => (await request
        .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200))
        .body.content.map((item) => item.attachment.data);

    // This write path uploads every attachment of a PUT again (it does not compare with what is
    // stored), so an attachment a PUT sends unchanged gets a new object; only a $merge keeps it.
    test.each(['merge'])(
        '%s: one of two attachments changed three times; the other keeps its one object',
        async (how) => {
            const id = await createWith(`one-of-two-${how}`, contentWithIds(0, 1));
            const first = await getMongoDocument(id);
            const uuid = first._uuid;
            const [firstOfChanged, untouched] = pointerKeys(first);

            await write(how, id, contentWithIds(2, 1));
            await write(how, id, contentWithIds(3, 1));
            await write(how, id, contentWithIds(4, 1));

            const stored = await getMongoDocument(id);
            // the untouched attachment: its one object, never swept
            expect(keysOfPath(uuid, 'content/1/attachment')).toStrictEqual([untouched]);
            // the changed attachment: the object it replaced last and the one it points to now;
            // the older ones are gone
            const changed = keysOfPath(uuid, 'content/0/attachment');
            expect(changed).toHaveLength(2);
            expect(changed).toContain(pointerKeys(stored)[0]);
            expect(changed).not.toContain(firstOfChanged);
            expect(await readData(id)).toStrictEqual([dataOf(4), dataOf(1)]);
        }
    );

    // As above: here a PUT uploads the other attachment again, so only a $merge is checked.
    test.each(['merge'])(
        '%s: an earlier object of the other attachment is not swept by changes of this one',
        async (how) => {
            const id = await createWith(`other-earlier-${how}`, contentWithIds(0, 1));
            const uuid = (await getMongoDocument(id))._uuid;
            await write(how, id, contentWithIds(0, 2));
            const otherObjects = keysOfPath(uuid, 'content/1/attachment');
            expect(otherObjects).toHaveLength(2);

            await write(how, id, contentWithIds(3, 2));
            await write(how, id, contentWithIds(4, 2));

            expect(keysOfPath(uuid, 'content/1/attachment')).toStrictEqual(otherObjects);
            expect(await readData(id)).toStrictEqual([dataOf(4), dataOf(2)]);
        }
    );

    // After the first of three is removed, b sits at position 0 and keeps its object under
    // content/1; c, now at position 1, is written under content/1 too. Sweeping what c replaced
    // must not take the object of b, which is older than it.
    test('after an element is removed, edits of its neighbour keep the object of the moved one',
        async () => {
            const id = await createWith('shift-neighbour', itemsOf(['a', 0], ['b', 1], ['c', 2]));
            const uuid = (await getMongoDocument(id))._uuid;
            await write('merge', id, [
                { id: 'a-delete', attachment: { contentType: 'text/plain' } }
            ]);
            const shifted = await getMongoDocument(id);
            expect(shifted.content.map((entry) => entry.id)).toStrictEqual(['b', 'c']);
            const keyOfB = pointerKeys(shifted)[0];
            expect(keyOfB).toContain('/content/1/attachment/');

            await write('merge', id, itemsOf(['c', 5]));
            await write('merge', id, itemsOf(['c', 6]));

            const stored = await getMongoDocument(id);
            expect(pointerKeys(stored)[0]).toBe(keyOfB);
            for (const key of pointerKeys(stored)) {
                expect(liveKeys(uuid)).toContain(key);
            }
            expect(await readData(id)).toStrictEqual([dataOf(1), dataOf(6)]);
        });

    test('with the flag off, writes that replace or drop the attachments remove no object',
        async () => {
            const id = await createWith('flag-off-writes', contentOf(0, 1));
            const uuid = (await getMongoDocument(id))._uuid;
            await write('put', id, contentOf(2, 1));
            const objectsBefore = liveKeys(uuid);
            expect(objectsBefore.length).toBeGreaterThan(0);
            request = await createRequestAsync(ENV_FLAG_OFF, { carryOverS3: true });

            await write('put', id, contentOf(3, 1));
            await write('merge', id, contentOf(4));
            await write('put', id, contentOf(5));

            expect(liveKeys(uuid)).toStrictEqual(objectsBefore);
        });

    test('DELETE of a resource with attachments in content, extension and modifierExtension, ' +
        'some of them rewritten, removes all of its objects', async () => {
        let id;
        const resourceOf = (content, extension, modifierExtension) => {
            const resource = buildDocumentReference({ id, content: contentOf(...content) });
            resource.extension = [{
                url: 'http://example.com/synthetic',
                valueAttachment: attachmentOf(dataOf(extension))
            }];
            resource.modifierExtension = [{
                url: 'http://example.com/synthetic',
                valueAttachment: attachmentOf(dataOf(modifierExtension))
            }];
            return resource;
        };
        const put = async (resource) => {
            const response = await request
                .put(`/4_0_0/DocumentReference/${id}`).send(resource).set(getHeaders());
            expect(response.status).toBeLessThan(300);
            await settle(requestId);
        };
        const created = await WRITES.post(request, resourceOf([0, 1, 2], 3, 4));
        await settle(requestId);
        id = created.body.id;
        const uuid = (await getMongoDocument(id))._uuid;
        await put(resourceOf([5, 1, 2], 3, 4));
        await put(resourceOf([5, 1, 7], 8, 4));
        // the newest object is not the one of the first attachment
        await put(resourceOf([5, 1, 7], 8, 9));
        const stored = await getMongoDocument(id);
        expect(stored.modifierExtension[0].valueAttachment._blobMeta).toBeDefined();
        expect(liveKeys(uuid).length).toBeGreaterThan(5);

        await request.delete(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(204);
        await settle(requestId);

        expect(await getMongoDocument(id)).toBeNull();
        expect(liveKeys(uuid)).toStrictEqual([]);
    });

    test('DELETE of a resource removes only its own objects', async () => {
        const deleted = await createWith('delete-own', contentOf(0, 1));
        const kept = await createWith('delete-other', contentOf(2, 3));
        const keptUuid = (await getMongoDocument(kept))._uuid;
        const keptObjects = liveKeys(keptUuid);

        await request.delete(`/4_0_0/DocumentReference/${deleted}`).set(getHeaders()).expect(204);
        await settle(requestId);

        expect(liveKeys(keptUuid)).toStrictEqual(keptObjects);
        expect(await readData(kept)).toStrictEqual([dataOf(2), dataOf(3)]);
    });

    // Known limitation: with the flag off, a write that replaces every attachment leaves the
    // document with no pointer, and a DELETE lists live objects only where a pointer says so (with
    // the flag off it has no other boundary). The objects of the earlier versions stay in the live
    // bucket. Their bytes are also in the history bucket, so nothing is lost; they are orphans.
    test.failing('with the flag off, a DELETE after every attachment was replaced removes the ' +
        'objects of the earlier versions', async () => {
        const id = await createWith('flag-off-delete', contentOf(0, 1));
        const uuid = (await getMongoDocument(id))._uuid;
        request = await createRequestAsync(ENV_FLAG_OFF, { carryOverS3: true });
        await write('put', id, contentOf(2, 3));
        expect(pointerKeys(await getMongoDocument(id))).toStrictEqual([]);
        expect(liveKeys(uuid)).toHaveLength(2);

        await request.delete(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(204);
        await settle(requestId);

        expect(liveKeys(uuid)).toStrictEqual([]);
    });
});
