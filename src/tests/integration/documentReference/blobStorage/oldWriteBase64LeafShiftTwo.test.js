'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// A $merge changes the data of several attachments; between its read and its write another
// writer inserts or removes an attachment, so they move. The write meets the other
// version and is retried; each attachment must keep the data the request gave it, in the document
// and in the history of the version the request writes.

const { afterEach, beforeEach, describe, expect, jest, test } = require('@jest/globals');
const deepcopy = require('deepcopy');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getHeadersJsonPatch, getTestContainer,
    mockHttpContext
} = require('../../common');
const { FhirRequestInfo } = require('../../../../utils/fhirRequestInfo');
const { BLOB_OP } = require('../../../../constants');
const { FastDatabaseUpdateManager } = require('../../../../dataLayer/fastDatabaseUpdateManager');
const {
    MongoBulkWriteExecutor
} = require('../../../../dataLayer/bulkWriteExecutors/mongoBulkWriteExecutor');
const {
    ENV_ON, WRITES, buildDocumentReference, createRequestAsync, getMongoDocument, restoreEnv,
    saveEnv, settle
} = require('./blobStorageTestSupport');

// one payload per number, above the 1 KB threshold
const dataOf = (n) => String.fromCharCode(65 + n).repeat(2048);
// one per number below it: kept in the document
const smallDataOf = (n) => String.fromCharCode(65 + n).repeat(100);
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
    // an attachment that carries the size and a hash of its bytes, as a client may send it
    const withMeta = (title, n) => {
        const element = withId(title, n);
        return {
            ...element,
            attachment: {
                ...element.attachment, size: 2048, hash: Buffer.from(`hash-${n}`).toString('base64')
            }
        };
    };
    // the stored element of that title with other data, size and hash, as another writer sends it
    const rewrittenMeta = (content, title, n) => content.map((element) => (
        element.attachment.title === title ? withMeta(title, n) : element
    ));
    const smallWithId = (title, n) => ({
        id: `item-${title}`, attachment: { contentType: 'text/plain', title, data: smallDataOf(n) }
    });
    // a $merge element that removes a (see mergeObject: an id ending in -delete)
    const removeA = { id: 'item-a-delete', attachment: { contentType: 'text/plain' } };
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
            // another writer that changes the data writes another pointer there: the PUT can not
            // tell it from another attachment, and is refused
            name: 'PUT, two with ids, another writer changes the data of both in place: conflict',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => rewritten(rewritten(content, 'a', 8), 'b', 9),
            conflict: true,
            reason: 'PositionChanged',
            expected: [['a', 8], ['b', 9]],
            acts: 0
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
            // the pointer at that position is the one the request read: the attachment is where
            // it was, and the PUT writes its title and data over the other writer's
            name: 'PUT, two with ids, the second changed, another writer renames it',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => content.map((element) => (element.attachment.title === 'b'
                ? { ...element, attachment: { ...element.attachment, title: 'renamed' } }
                : element)),
            expected: [['a', 0], ['b', 2]],
            acts: 1
        },
        {
            name: 'PUT, two with ids, the second changed, ' +
                'another writer inserts one at the start: conflict',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => [withId('x', 3), ...content],
            conflict: true,
            reason: 'PositionChanged',
            expected: [['x', 3], ['a', 0], ['b', 1]],
            acts: 0
        },
        {
            // size and hash are part of the body: another writer that changes the data in place
            // changes them too, and the attachments are still where they were
            name: 'PUT, two with ids, size and hash, another writer changes the data, size and ' +
                'hash of both in place: conflict',
            write: 'put',
            make: withMeta,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => rewrittenMeta(rewrittenMeta(content, 'a', 8), 'b', 9),
            conflict: true,
            reason: 'PositionChanged',
            expected: [['a', 8], ['b', 9]],
            acts: 0
        },
        {
            name: '$merge, two with ids, size and hash, ' +
                'another writer changes the data, size and hash of both in place',
            make: withMeta,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 5], ['b', 6]],
            change: (content) => rewrittenMeta(rewrittenMeta(content, 'a', 8), 'b', 9),
            expected: [['a', 5], ['b', 6]],
            acts: 2
        },
        {
            // without smartMerge a $merge is merged by position as a PUT is
            name: '$merge?smartMerge=false, two with ids, another writer swaps them: conflict',
            smartMerge: false,
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 5], ['b', 6]],
            change: (content) => [content[1], content[0]],
            conflict: true,
            reason: 'PositionChanged',
            expected: [['b', 1], ['a', 0]],
            acts: 0
        },
        {
            name: '$merge?smartMerge=false, two with ids, the second changed, another writer ' +
                'swaps them: conflict',
            smartMerge: false,
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 6]],
            change: (content) => [content[1], content[0]],
            conflict: true,
            reason: 'PositionChanged',
            expected: [['b', 1], ['a', 0]],
            acts: 0
        },
        // a write merged by position over a version where another writer inserted one in front
        // of the only attachment, or removed the first of two. Without smartMerge a $merge
        // replaces the array, as a PUT does.
        ...[['put', 'PUT'], ['merge', '$merge?smartMerge=false']].flatMap(([write, label]) => [
            {
                // the new one is written under the path the stored one had, with another stamp:
                // the pointer there is not the one the request read
                name: `${label}, one stored attachment, another writer inserts one in front: ` +
                    'conflict',
                write,
                smartMerge: write === 'put',
                make: withId,
                stored: [['a', 0]],
                requested: [['a', 5]],
                change: (content) => [withId('x', 3), ...content],
                conflict: true,
                reason: 'PositionChanged',
                expected: [['x', 3], ['a', 0]],
                acts: 0
            },
            {
                name: `${label}, two with ids, the request changes the second, ` +
                    'another writer removes the first: conflict',
                write,
                smartMerge: write === 'put',
                make: withId,
                stored: [['a', 0], ['b', 1]],
                requested: [['a', 0], ['b', 6]],
                change: (content) => content.slice(1),
                conflict: true,
                reason: 'PositionChanged',
                expected: [['b', 1]],
                acts: 0
            }
        ]),
        // another writer changes an attachment the request had read: its pointer there is
        // another one, whatever path it has
        ...[['put', 'PUT'], ['merge', '$merge?smartMerge=false']].flatMap(([write, label]) => [
            {
                // b was moved to content[0] before, its object keeps the path of content[1];
                // the data of the other writer is stored under the path of content[0]
                name: `${label}, one moved before by a removal, the request changes it, ` +
                    'another writer changes its data in place: conflict',
                write,
                smartMerge: write === 'put',
                make: withId,
                stored: [['a', 0], ['b', 1]],
                before: (id) => request.post('/4_0_0/DocumentReference/$merge')
                    .send(buildDocumentReference({ id, content: [removeA] }))
                    .set(getHeaders()).expect(200),
                requested: [['b', 6]],
                change: (content) => rewritten(content, 'b', 9),
                conflict: true,
                reason: 'PositionChanged',
                expected: [['b', 9]],
                acts: 0
            },
            {
                name: `${label}, two with ids, the request changes the second, ` +
                    'another writer puts data below the threshold in it: conflict',
                write,
                smartMerge: write === 'put',
                make: withId,
                stored: [['a', 0], ['b', 1]],
                requested: [['a', 0], ['b', 6]],
                change: (content) => content.map((element) => (
                    element.attachment.title === 'b' ? smallWithId('b', 9) : element
                )),
                conflict: true,
                reason: 'PositionChanged',
                expected: [['a', 0], ['b', 9]],
                acts: 0
            }
        ]),
        // an attachment sent as it was read is checked by the pointer it read too: another
        // writer that changed its data wrote another pointer there
        ...[['put', 'PUT'], ['merge', '$merge?smartMerge=false']].map(([write, label]) => ({
            name: `${label}, two with ids, the request changes the second, ` +
                'another writer changes the data of the first in place: conflict',
            write,
            smartMerge: write === 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 6]],
            change: (content) => rewritten(content, 'a', 8),
            conflict: true,
            reason: 'PositionChanged',
            expected: [['a', 8], ['b', 1]],
            acts: 0
        })),
        {
            name: '$merge?smartMerge=false, two with ids, the second changed, ' +
                'another writer appends one at the end',
            smartMerge: false,
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => [...content, withId('x', 3)],
            // without smartMerge it writes what it sends, in its order: the appended one is not
            // in it
            expected: [['a', 0], ['b', 2]],
            acts: 1
        },
        {
            name: '$merge, two with ids, the request adds c at the end, ' +
                'another writer changes another field',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 1], ['c', 2]],
            change: (content) => content,
            changeDoc: changeDescription,
            expected: [['a', 0], ['b', 1], ['c', 2]],
            acts: 1
        },
        {
            // a known limit: an attachment kept in the document has no pointer the request read,
            // so where another writer moved it is not checked; nothing of it is in the live bucket
            // to mix up, and the PUT writes what it sends
            name: 'PUT, two kept in the document, the request sends data above the threshold, ' +
                'another writer swaps them: not checked',
            write: 'put',
            make: smallWithId,
            stored: [['a', 0], ['b', 1]],
            body: () => [withId('a', 5), withId('b', 6)],
            change: (content) => [content[1], content[0]],
            expected: [['a', 5], ['b', 6]],
            acts: 2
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

    // This write path answers a PUT with 200 and writes over what is stored (it checks no version),
    // so a PUT never meets the other version here; only a $merge does.
    test.each(SCENARIOS.filter(({ write }) => write !== 'put'))(
        '$name',
        async ({
            write = 'merge', smartMerge = true, make, stored, requested, body: bodyContent, change,
            changeDoc, before, conflict = false, reason, expected, acts
        }) => {
            const created = await WRITES.merge(request, buildDocumentReference({
                id: 'shift', content: stored.map(([title, n]) => make(title, n))
            }));
            await settle(requestId);
            const id = created.body.id;
            if (before) {
                await before(id);
                await settle(requestId);
            }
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
                : await request
                    .post(`/4_0_0/DocumentReference/$merge${smartMerge ? '' : '?smartMerge=false'}`)
                    .send(body).set(getHeaders());
            await settle(requestId);

            // the bulk write met the version of the other writer and the write was retried, putting
            // the data of the request on each changed attachment
            expect(retry).toHaveBeenCalledTimes(1);
            expect(reconcile).toHaveBeenCalledTimes(acts);
            // a write merged by position is checked for moved attachments once; a smart merge is
            // not
            expect(refuse).toHaveBeenCalledTimes(write === 'put' || !smartMerge ? 1 : 0);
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

    // Attachments sent as they were read, with another field changed. Each has the pointer the
    // request read: another writer that moved one wrote another pointer at its position, and the
    // write is refused rather than leaving the bytes of another attachment there. Where nothing
    // moved, each attachment reads its own bytes.
    const SENT_AS_READ = [2, 3].flatMap((count) => {
        const stored = ['a', 'b', 'c'].slice(0, count).map((title, n) => [title, n]);
        const changes = [
            {
                what: 'another writer inserts one at the start: conflict',
                change: (content) => [withId('x', 9), ...content],
                otherContent: [['x', 9], ...stored]
            },
            {
                what: 'another writer removes the first: conflict',
                change: (content) => content.slice(1),
                otherContent: stored.slice(1)
            },
            {
                what: 'another writer swaps the first two: conflict',
                change: (content) => [content[1], content[0], ...content.slice(2)],
                otherContent: [stored[1], stored[0], ...stored.slice(2)]
            },
            {
                what: 'another writer changes another field',
                change: (content) => content,
                changeDoc: (other) => {
                    other.docStatus = 'preliminary';
                }
            },
            {
                // a PUT writes what it sends, in its order: the appended one is not in it
                what: 'another writer appends one at the end',
                change: (content) => [...content, withId('x', 9)]
            },
            { what: 'no other writer', change: null }
        ];
        return [['put', 'PUT'], ['merge', '$merge?smartMerge=false']].flatMap(([write, label]) =>
            changes.map((scenario) => ({
                ...scenario,
                name: `${label}, ${count} with ids sent as read, another field changed, ` +
                    scenario.what,
                write,
                stored
            })));
    }).concat([['put', 'PUT'], ['merge', '$merge?smartMerge=false']].map(([write, label]) => ({
        // two with the same bytes: what is at each position is the bytes the request read there
        name: `${label}, two with ids and the same bytes sent as read, another field changed, ` +
            'another writer swaps them',
        write,
        stored: [['a', 0], ['b', 0]],
        change: (content) => [content[1], content[0]]
    })));

    test.each(SENT_AS_READ.filter(({ write }) => write !== 'put'))(
        '$name',
        async ({ write, stored, change, changeDoc, otherContent }) => {
            const created = await WRITES.merge(request, buildDocumentReference({
                id: 'shift', content: stored.map(([title, n]) => withId(title, n))
            }));
            await settle(requestId);
            const id = created.body.id;
            if (change) {
                writeBetween(id, change, changeDoc);
            }
            requestId = mockHttpContext({ systemGeneratedRequestId: 'shifting-request' });
            const retry = jest.spyOn(FastDatabaseUpdateManager.prototype, 'replaceOneAsync');
            const refuse = jest.spyOn(
                getTestContainer().base64DataManager, '_refuseMovedArrayLeavesAsync'
            );

            const body = buildDocumentReference({
                id, content: stored.map(([title, n]) => withId(title, n))
            });
            body.description = 'changed by the request';
            const response = write === 'put'
                ? await request.put(`/4_0_0/DocumentReference/${id}`).send(body).set(getHeaders())
                : await request.post('/4_0_0/DocumentReference/$merge?smartMerge=false')
                    .send(body).set(getHeaders());
            await settle(requestId);

            // with another writer the bulk write met its version and was retried
            expect(retry).toHaveBeenCalledTimes(change ? 1 : 0);
            expect(refuse).toHaveBeenCalledTimes(change ? 1 : 0);
            const read = (await request
                .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
            if (otherContent) {
                // nothing of the request is left: the version and the live objects of the other
                // writer are as it wrote them
                expect(response.status).toBe(409);
                expect(response.body.issue[0].code).toBe('conflict');
                const reasons = await Promise.all(refuse.mock.results.map(({ value }) => value
                    .then(() => null, (error) => error.reason)));
                expect(reasons).toStrictEqual(['PositionChanged']);
                expect(liveKeys()).toStrictEqual(keysAfterOtherWriter);
                expect(contentOf(read)).toStrictEqual(otherContent);
                expect(read.meta.versionId).toBe(otherWriterVersion.versionId);
                expect(read.description).toBe(otherWriterVersion.description);
                return;
            }
            // each attachment reads its own bytes, in the order of the request, in the document
            // and in the history of the version the request wrote
            expect(response.status).toBe(200);
            expect(contentOf(read)).toStrictEqual(stored);
            expect(read.description).toBe('changed by the request');
            const versionId = (await getMongoDocument(id)).meta.versionId;
            const version = (await request
                .get(`/4_0_0/DocumentReference/${id}/_history/${versionId}`)
                .set(getHeaders()).expect(200)).body;
            expect(contentOf(version)).toStrictEqual(stored);
        }
    );

    // Another writer, a real request between the read and the write of this one, uploads every
    // attachment again with the same bytes: a PATCH of another field (it uploads each attachment
    // it keeps) or a PUT on the old write path. The pointers it writes have the same hash and
    // another stamp; the attachments are what the request read.
    const pointersOf = async (id) => (await getMongoDocument(id)).content
        .map(({ attachment: { _blobMeta: pointer } }) => ({
            hash: pointer.hash, ms: new Date(pointer.lastUpdated).getTime()
        }));
    test.each([['$merge?smartMerge=false', 'merge']].flatMap(([label, write]) => [
        { label, write, other: 'patch', what: 'a PATCH of another field' },
        { label, write, other: 'oldPut', what: 'a PUT on the old write path with the same data' }
    ]))(
        '$label, two sent as read with another field changed, another writer uploads them ' +
            'again ($what)',
        async ({ write, other }) => {
            const created = await WRITES.merge(request, buildDocumentReference({
                id: 'shift', content: [withId('a', 0), withId('b', 1)]
            }));
            await settle(requestId);
            const id = created.body.id;
            const pointersBefore = await pointersOf(id);
            // the client reads the document and sends it back with another field changed
            const readByClient = (await request
                .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
            const body = deepcopy(readByClient);
            body.description = 'changed by the request';

            const manager = getTestContainer().base64DataManager;
            const retry = jest.spyOn(FastDatabaseUpdateManager.prototype, 'replaceOneAsync');
            const refuse = jest.spyOn(manager, '_refuseMovedArrayLeavesAsync');
            const original = manager.transformAsync.bind(manager);
            let otherStatus = null;
            let pointersOfOther = null;
            jest.spyOn(manager, 'transformAsync').mockImplementation(async (...args) => {
                if (args[1] === BLOB_OP.INSERT && args[0].id === id && otherStatus === null) {
                    otherStatus = 0;
                    // a request id of its own for the other writer, then this one's again
                    mockHttpContext({ systemGeneratedRequestId: 'other-writer' });
                    const operations = process.env.WRITE_PIPELINE_OPERATIONS;
                    if (other === 'patch') {
                        otherStatus = (await request.patch(`/4_0_0/DocumentReference/${id}`)
                            .send([{ op: 'add', path: '/docStatus', value: 'preliminary' }])
                            .set(getHeadersJsonPatch())).status;
                    } else {
                        process.env.WRITE_PIPELINE_OPERATIONS = '';
                        otherStatus = (await request.put(`/4_0_0/DocumentReference/${id}`)
                            .send({ ...deepcopy(readByClient), docStatus: 'preliminary' })
                            .set(getHeaders())).status;
                        process.env.WRITE_PIPELINE_OPERATIONS = operations;
                    }
                    await settle('other-writer');
                    pointersOfOther = await pointersOf(id);
                    mockHttpContext({ systemGeneratedRequestId: 'shifting-request' });
                }
                return original(...args);
            });
            requestId = mockHttpContext({ systemGeneratedRequestId: 'shifting-request' });
            const response = write === 'put'
                ? await request.put(`/4_0_0/DocumentReference/${id}`).send(body).set(getHeaders())
                : await request.post('/4_0_0/DocumentReference/$merge?smartMerge=false')
                    .send(body).set(getHeaders());
            await settle(requestId);

            // the other writer wrote the same bytes under new stamps, and this write met its
            // version and was retried
            expect(otherStatus).toBe(200);
            expect(pointersOfOther.map(({ hash }) => hash))
                .toStrictEqual(pointersBefore.map(({ hash }) => hash));
            pointersOfOther.forEach(({ ms }, index) => {
                expect(ms).not.toBe(pointersBefore[index].ms);
            });
            expect(retry).toHaveBeenCalledTimes(1);
            expect(refuse).toHaveBeenCalledTimes(1);
            expect(response.status).toBe(200);
            // each attachment reads its own bytes, in the document and in the history of the
            // version the request wrote
            const read = (await request
                .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
            expect(contentOf(read)).toStrictEqual([['a', 0], ['b', 1]]);
            expect(read.description).toBe('changed by the request');
            expect((await pointersOf(id)).map(({ hash }) => hash))
                .toStrictEqual(pointersBefore.map(({ hash }) => hash));
            const versionId = (await getMongoDocument(id)).meta.versionId;
            const version = (await request
                .get(`/4_0_0/DocumentReference/${id}/_history/${versionId}`)
                .set(getHeaders()).expect(200)).body;
            expect(contentOf(version)).toStrictEqual([['a', 0], ['b', 1]]);
        }
    );

    // A $merge of two documents. Another writer changes only a field of X, so the bulk write
    // saves Y but not X, and every document of the batch is written again one by one: Y over the
    // version this request has just written. There the pointer of the attachment Y changed is the
    // request's own: that write changes nothing and removes no object of Y.
    const BATCHES = [false, true].flatMap((smartMerge) => [false, true].map((yFirst) => ({
        label: smartMerge ? '$merge' : '$merge?smartMerge=false',
        order: yFirst ? 'Y first' : 'X first',
        smartMerge,
        yFirst
    })));
    const writeBatchAsync = async ({ smartMerge, yFirst }) => {
        await WRITES.merge(request, [
            buildDocumentReference({ id: 'x-doc', content: [withId('p', 3)] }),
            buildDocumentReference({ id: 'y-doc', content: [withId('a', 0), withId('b', 1)] })
        ]);
        await settle(requestId);
        writeBetween('x-doc', (content) => content, changeDescription);
        requestId = mockHttpContext({ systemGeneratedRequestId: 'shifting-request' });
        const oneByOne = jest.spyOn(
            MongoBulkWriteExecutor.prototype, '_updateResourcesOneByOneAsync'
        );
        const refuse = jest.spyOn(
            getTestContainer().base64DataManager, '_refuseMovedArrayLeavesAsync'
        );
        const x = {
            ...buildDocumentReference({ id: 'x-doc', content: [withId('p', 3)] }),
            docStatus: 'preliminary'
        };
        const y = buildDocumentReference({
            id: 'y-doc', content: [withId('a', 5), withId('b', 1)]
        });
        const response = await request
            .post(`/4_0_0/DocumentReference/$merge${smartMerge ? '' : '?smartMerge=false'}`)
            .send(yFirst ? [y, x] : [x, y]).set(getHeaders());
        await settle(requestId);
        // the bulk write saved Y and met the other version of X: both were written again
        expect(keysAfterOtherWriter).not.toBeNull();
        expect(oneByOne.mock.calls.map(([{ bulkInsertUpdateEntries }]) =>
            bulkInsertUpdateEntries.map(({ resource }) => resource.id).sort()))
            .toStrictEqual([['x-doc', 'y-doc']]);
        // a write merged by position checks both documents, a smart merge neither
        expect(refuse).toHaveBeenCalledTimes(smartMerge ? 0 : 2);
        return response;
    };

    test.each(BATCHES)(
        '$label of two, Y changes the data of an attachment, another writer changes a field ' +
            'of X ($order): both are written, Y keeps its data',
        async (batch) => {
            const response = await writeBatchAsync(batch);

            expect(response.status).toBe(200);
            expect(response.body.map(({ id, issue }) => [id, issue]).sort())
                .toStrictEqual([['x-doc', undefined], ['y-doc', undefined]]);
            const storedY = await getMongoDocument('y-doc');
            expect(storedY.meta.versionId).toBe('2');
            const read = (await request
                .get('/4_0_0/DocumentReference/y-doc').set(getHeaders()).expect(200)).body;
            expect(contentOf(read)).toStrictEqual([['a', 5], ['b', 1]]);
            // each pointer of Y names an object in the live bucket that holds its bytes
            const live = getTestContainer().base64FieldCloudStorageClient.uploadedData;
            expect(storedY.content.map(({ attachment: { _blobMeta: pointer } }) => numberOf(
                String(live[`DocumentReference_4_0_0/${storedY._uuid}/${pointer.path}/` +
                    `${new Date(pointer.lastUpdated).getTime()}`])
            ))).toStrictEqual([5, 1]);
        }
    );

    // A known limit of the bulk write, not of the attachments: a document the bulk write has
    // already saved, written again one by one with nothing to change, is taken as unchanged. Its
    // version gets no history and no change events, and the answer says it was not updated.
    test.failing.each(BATCHES)(
        '$label of two, another writer changes a field of X ($order): Y, saved by the bulk ' +
            'write, has the history of its version and is answered as updated',
        async (batch) => {
            const response = await writeBatchAsync(batch);

            expect(response.body.find(({ id }) => id === 'y-doc').updated).toBe(true);
            const version = (await request
                .get('/4_0_0/DocumentReference/y-doc/_history/2').set(getHeaders()).expect(200))
                .body;
            expect(contentOf(version)).toStrictEqual([['a', 5], ['b', 1]]);
        }
    );
});
