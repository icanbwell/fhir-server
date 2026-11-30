'use strict';

// A $merge changes the data of several attachments; between its read and its write another
// writer inserts or removes an attachment, so they move. The write meets the other
// version and is retried; each attachment must keep the data the request gave it, in the document
// and in the history of the version the request writes.

const { afterEach, beforeEach, describe, expect, jest, test } = require('@jest/globals');
const deepcopy = require('deepcopy');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const { FhirRequestInfo } = require('../../../../utils/fhirRequestInfo');
const { BLOB_OP } = require('../../../../constants');
const { FastDatabaseUpdateManager } = require('../../../../dataLayer/fastDatabaseUpdateManager');
const {
    ENV_ON, WRITES, buildDocumentReference, createRequestAsync, getMongoDocument, restoreEnv,
    saveEnv, settle
} = require('./blobStorageTestSupport');

// one payload per number, above the 1 KB threshold
const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
const numberOf = (data) => (typeof data === 'string' ? data.charCodeAt(0) - 65 : undefined);
const item = (title, n) => ({
    attachment: { contentType: 'text/plain', title, data: dataOf(n) }
});

const makeRequestInfo = (requestId) => new FhirRequestInfo({
    user: 'test-user',
    scope: 'user/*.read user/*.write access/*.*',
    remoteIpAddress: '127.0.0.1',
    requestId,
    userRequestId: requestId,
    protocol: 'https',
    originalUrl: '/4_0_0/DocumentReference',
    path: '/4_0_0/DocumentReference',
    host: 'localhost',
    body: null,
    accept: 'application/fhir+json',
    isUser: false,
    userType: null,
    personIdFromJwtToken: null,
    masterPersonIdFromJwtToken: null,
    managingOrganizationId: null,
    headers: {},
    method: 'POST',
    contentTypeFromHeader: null,
    alternateUserId: ''
});

describe('two changed attachments shifted by a concurrent insert at the start', () => {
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
        jest.restoreAllMocks();
        await commonAfterEach();
        restoreEnv(savedEnv);
    });

    // another writer, after the request has read the document and before it writes: `change`
    // gives its content from the stored one (new attachments carry data and get their own objects)
    const liveKeys = () => Object
        .keys(getTestContainer().base64FieldCloudStorageClient.uploadedData).sort();
    // the live objects as the other writer left them, before the request uploads anything
    let keysAfterOtherWriter = null;
    // the version the other writer wrote: its versionId and description
    let otherWriterVersion = null;
    const writeBetween = (id, change, changeDoc) => {
        keysAfterOtherWriter = null;
        otherWriterVersion = null;
        const container = getTestContainer();
        const manager = container.base64DataManager;
        const original = manager.transformAsync.bind(manager);
        let done = false;
        jest.spyOn(manager, 'transformAsync').mockImplementation(async (...args) => {
            if (args[1] === BLOB_OP.INSERT && args[0].id === id && !done) {
                done = true;
                const db = await container.mongoDatabaseManager.getClientDbAsync();
                const collection = db.collection('DocumentReference_4_0_0');
                const stored = await collection.findOne({ id });
                const other = deepcopy(stored);
                other.content = change(deepcopy(stored.content));
                if (changeDoc) {
                    changeDoc(other);
                }
                const otherRequest = makeRequestInfo('other-writer');
                // it uploads only what it sends data for; a stored attachment it sends as it is
                // keeps its pointer
                const kept = other.content.map(({ attachment }) => (
                    typeof attachment.data === 'string' ? null : attachment._blobMeta
                ));
                await original(other, BLOB_OP.INSERT, otherRequest);
                other.content.forEach(({ attachment }, index) => {
                    if (kept[index]) {
                        attachment._blobMeta = kept[index];
                    }
                });
                // as its write does after it: the bytes of its version go to the history bucket
                await manager.transformHistoryAsync({ resource: deepcopy(other) }, otherRequest);
                other.meta.versionId = String(Number(stored.meta.versionId) + 1);
                // the replacement keeps the stored _id (a deep copy does not keep its type)
                delete other._id;
                await collection.replaceOne({ _id: stored._id }, other);
                keysAfterOtherWriter = liveKeys();
                otherWriterVersion = {
                    versionId: other.meta.versionId, description: other.description
                };
            }
            return original(...args);
        });
    };

    const contentOf = (resource) => resource.content
        .map(({ attachment }) => [attachment.title, numberOf(attachment.data)]);
    const withId = (title, n) => ({ id: `item-${title}`, ...item(title, n) });
    // the stored element of that title with other data, as another writer sends it
    const rewritten = (content, title, n) => content.map((element) => (
        element.attachment.title === title
            ? { ...element, attachment: { ...item(title, n).attachment } }
            : element
    ));
    // another writer changes a field outside the attachments
    const changeDescription = (other) => {
        other.description = 'changed by the other writer';
    };
    // the request renames its own b, sending the data of n
    const renameOwnB = (n) => () => [
        withId('a', 0),
        { ...withId('b', n), attachment: { ...withId('b', n).attachment, title: 'renamed' } }
    ];

    const SCENARIOS = [
        {
            // without element ids the merge adds both again, after the stored ones they are alike;
            // in the version of the other writer such a pair cannot be told apart: it is refused
            name: '$merge, two, no element ids, another writer inserts one at the start: conflict',
            make: item,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 5], ['b', 6]],
            change: (content) => [item('x', 3), ...content],
            conflict: true,
            expected: [['x', 3], ['a', 0], ['b', 1]],
            acts: 0
        },
        {
            name: '$merge, two with ids, another writer inserts one at the start',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 5], ['b', 6]],
            change: (content) => [withId('x', 3), ...content],
            expected: [['x', 3], ['a', 5], ['b', 6]],
            acts: 2
        },
        {
            name: '$merge, three with ids, another writer inserts one at the start',
            make: withId,
            stored: [['a', 0], ['b', 1], ['c', 2]],
            requested: [['a', 5], ['b', 6], ['c', 7]],
            change: (content) => [withId('x', 3), ...content],
            expected: [['x', 3], ['a', 5], ['b', 6], ['c', 7]],
            acts: 3
        },
        {
            name: '$merge, two with ids, only the first changed, ' +
                'another writer inserts one at the start',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 5], ['b', 1]],
            change: (content) => [withId('x', 3), ...content],
            expected: [['x', 3], ['a', 5], ['b', 1]],
            // b is sent as it was read: it keeps its object and only moves
            acts: 1
        },
        {
            // a PUT is merged by position: it can not tell where the other writer moved an
            // attachment, so it is refused rather than written over the wrong one
            name: 'PUT, two with ids, the second changed, another writer swaps them: conflict',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => [content[1], content[0]],
            conflict: true,
            expected: [['b', 1], ['a', 0]],
            acts: 0
        },
        {
            name: 'PUT, two with ids, the second changed, another writer appends one at the end',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => [...content, withId('x', 3)],
            // a PUT writes what it sends, in its order: the appended one is not in it
            expected: [['a', 0], ['b', 2]],
            acts: 1
        },
        {
            name: 'PUT, two with ids, another writer changes the data of both in place',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => rewritten(rewritten(content, 'a', 8), 'b', 9),
            // the request wins: its data goes back on both
            expected: [['a', 0], ['b', 2]],
            acts: 2
        },
        {
            name: 'PUT, two with ids, the second changed, another writer changes another field',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => content,
            changeDoc: (other) => {
                other.description = 'changed by the other writer';
            },
            // the attachments are where they were: the request wins
            expected: [['a', 0], ['b', 2]],
            acts: 1
        },
        {
            // the fingerprint of an attachment is its body: another title at the same position
            // reads as another attachment there, and the PUT is refused
            name: 'PUT, two with ids, the second changed, another writer renames it: conflict',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => content.map((element) => (element.attachment.title === 'b'
                ? { ...element, attachment: { ...element.attachment, title: 'renamed' } }
                : element)),
            conflict: true,
            expected: [['a', 0], ['renamed', 1]],
            acts: 0
        },
        {
            // the request is compared with the version it read, not with its own body
            name: 'PUT, the request renames its own b with other data, ' +
                'another writer changes another field',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            body: renameOwnB(2),
            change: (content) => content,
            changeDoc: changeDescription,
            expected: [['a', 0], ['renamed', 2]],
            acts: 1
        },
        {
            name: 'PUT, the request renames its own b with the same data, ' +
                'another writer changes another field',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            body: renameOwnB(1),
            change: (content) => content,
            changeDoc: changeDescription,
            expected: [['a', 0], ['renamed', 1]],
            acts: 0
        },
        {
            // a position the read version did not have can not have been moved
            name: 'PUT, the request adds c at the end, another writer changes another field',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 1], ['c', 2]],
            change: (content) => content,
            changeDoc: changeDescription,
            expected: [['a', 0], ['b', 1], ['c', 2]],
            acts: 1
        },
        {
            // a known limit: the added one is alike the stored one, and a retry can not tell
            // which of the two the request had read; nothing of either writer is lost
            name: '$merge, no element ids, adds one alike the stored one, ' +
                'another writer changes another field: conflict',
            make: item,
            stored: [['a', 0]],
            requested: [['a', 5]],
            change: (content) => content,
            changeDoc: changeDescription,
            conflict: true,
            reason: 'NewAttachmentIsNotUnique',
            expected: [['a', 0]],
            acts: 0
        },
        {
            name: '$merge, two with ids, another writer inserts one at the start and changes both',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 5], ['b', 6]],
            change: (content) => [
                withId('x', 3), ...rewritten(rewritten(content, 'a', 8), 'b', 9)
            ],
            expected: [['x', 3], ['a', 5], ['b', 6]],
            acts: 2
        },
        {
            name: '$merge, three with ids, another writer removes the first (a shift down)',
            make: withId,
            stored: [['x', 3], ['a', 0], ['b', 1]],
            requested: [['x', 3], ['a', 5], ['b', 6]],
            change: (content) => content.slice(1),
            expected: [['a', 5], ['b', 6], ['x', 3]],
            // x is sent again after the other writer removed it: its data is put back too
            acts: 3
        }
    ];

    test.each(SCENARIOS)(
        '$name',
        async ({
            write = 'merge', make, stored, requested, body: bodyContent, change, changeDoc,
            conflict = false, reason, expected, acts
        }) => {
            const created = await WRITES.merge(request, buildDocumentReference({
                id: 'shift', content: stored.map(([title, n]) => make(title, n))
            }));
            await settle(requestId);
            const id = created.body.id;
            writeBetween(id, change, changeDoc);
            // a request id of its own: the clean-up of the requests before it clears the request
            // cache of their id when it ends, which can be while this one runs
            requestId = mockHttpContext({ systemGeneratedRequestId: 'shifting-request' });
            const retry = jest.spyOn(FastDatabaseUpdateManager.prototype, 'replaceOneAsync');
            const manager = getTestContainer().base64DataManager;
            const reconcile = jest.spyOn(manager, '_reconcileDivergedLeafAsync');
            const matching = jest.spyOn(manager, '_matchRequestLeavesAsync');
            const refuse = jest.spyOn(manager, '_refuseMovedArrayLeavesAsync');

            const body = buildDocumentReference({
                id,
                content: bodyContent
                    ? bodyContent()
                    : requested.map(([title, n]) => make(title, n))
            });
            const response = write === 'put'
                ? await request.put(`/4_0_0/DocumentReference/${id}`).send(body).set(getHeaders())
                : await request.post('/4_0_0/DocumentReference/$merge').send(body)
                    .set(getHeaders());
            await settle(requestId);

            // the bulk write met the version of the other writer and the write was retried, putting
            // the data of the request on each changed attachment
            expect(retry).toHaveBeenCalledTimes(1);
            expect(reconcile).toHaveBeenCalledTimes(acts);
            // a PUT is checked for moved attachments once, a $merge is not
            expect(refuse).toHaveBeenCalledTimes(write === 'put' ? 1 : 0);
            if (conflict) {
                expect(response.status).toBe(409);
                expect(response.body.issue[0].code).toBe('conflict');
                // the live objects are those the other writer left (what the request uploaded is
                // gone again), and the version of the other writer is as it wrote it
                expect(keysAfterOtherWriter).not.toBeNull();
                expect(liveKeys()).toStrictEqual(keysAfterOtherWriter);
                const kept = (await request
                    .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
                expect(contentOf(kept)).toStrictEqual(expected);
                if (reason) {
                    const results = [...refuse.mock.results, ...matching.mock.results];
                    const reasons = await Promise.all(results.map(({ value }) => value
                        .then(() => null, (error) => error.reason)));
                    expect(reasons).toContain(reason);
                    expect(kept.meta.versionId).toBe(otherWriterVersion.versionId);
                    expect(kept.description).toBe(otherWriterVersion.description);
                }
                return;
            }
            const { matches } = await matching.mock.results[matching.mock.results.length - 1].value;
            expect(matches.filter((match) => match.act)).toHaveLength(acts);
            expect(response.status).toBeLessThan(300);
            if (write === 'merge') {
                expect(response.body.updated).toBe(true);
            }
            const read = (await request
                .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
            expect(contentOf(read)).toStrictEqual(expected);
            const versionId = (await getMongoDocument(id)).meta.versionId;
            const version = (await request
                .get(`/4_0_0/DocumentReference/${id}/_history/${versionId}`)
                .set(getHeaders()).expect(200)).body;
            expect(contentOf(version)).toStrictEqual(expected);
        }
    );
});
