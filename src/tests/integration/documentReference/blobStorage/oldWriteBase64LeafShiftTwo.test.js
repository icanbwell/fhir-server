'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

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
    const writeBetween = (id, change) => {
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
                const otherRequest = makeRequestInfo('other-writer');
                await original(other, BLOB_OP.INSERT, otherRequest);
                // as its write does after it: the bytes of its version go to the history bucket
                await manager.transformHistoryAsync({ resource: deepcopy(other) }, otherRequest);
                other.meta.versionId = String(Number(stored.meta.versionId) + 1);
                // the replacement keeps the stored _id (a deep copy does not keep its type)
                delete other._id;
                await collection.replaceOne({ _id: stored._id }, other);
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

    const SCENARIOS = [
        {
            name: 'two, no element ids, another writer inserts one at the start',
            make: item,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 5], ['b', 6]],
            change: (content) => [item('x', 3), ...content],
            expected: [['x', 3], ['a', 5], ['b', 6]],
            acts: 2
        },
        {
            name: 'two with ids, another writer inserts one at the start',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 5], ['b', 6]],
            change: (content) => [withId('x', 3), ...content],
            expected: [['x', 3], ['a', 5], ['b', 6]],
            acts: 2
        },
        {
            name: 'three with ids, another writer inserts one at the start',
            make: withId,
            stored: [['a', 0], ['b', 1], ['c', 2]],
            requested: [['a', 5], ['b', 6], ['c', 7]],
            change: (content) => [withId('x', 3), ...content],
            expected: [['x', 3], ['a', 5], ['b', 6], ['c', 7]],
            acts: 3
        },
        {
            name: 'two with ids, only the first changed, another writer inserts one at the start',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 5], ['b', 1]],
            change: (content) => [withId('x', 3), ...content],
            expected: [['x', 3], ['a', 5], ['b', 1]],
            // b is sent as it was read; its data is put back on it too
            acts: 2
        },
        {
            name: 'two with ids, the second changed, another writer swaps them',
            write: 'put',
            make: withId,
            stored: [['a', 0], ['b', 1]],
            requested: [['a', 0], ['b', 2]],
            change: (content) => [content[1], content[0]],
            // a PUT writes the attachments in its own order
            expected: [['a', 0], ['b', 2]],
            // a PUT sends both; the data of each is put back on it where the other writer left it
            acts: 2
        },
        {
            name: 'two with ids, another writer inserts one at the start and changes both',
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
            name: 'three with ids, another writer removes the first (a shift down)',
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
        '$merge, $name: each attachment keeps the data of the request',
        async ({
            write = 'merge', make, stored, requested, change, expected, acts
        }) => {
            const created = await WRITES.merge(request, buildDocumentReference({
                id: 'shift', content: stored.map(([title, n]) => make(title, n))
            }));
            await settle(requestId);
            const id = created.body.id;
            writeBetween(id, change);
            // a request id of its own: the clean-up of the requests before it clears the request
            // cache of their id when it ends, which can be while this one runs
            requestId = mockHttpContext({ systemGeneratedRequestId: 'shifting-request' });
            const retry = jest.spyOn(FastDatabaseUpdateManager.prototype, 'replaceOneAsync');
            const manager = getTestContainer().base64DataManager;
            const reconcile = jest.spyOn(manager, '_reconcileDivergedLeafAsync');
            const matching = jest.spyOn(manager, '_matchRequestLeavesAsync');

            const body = buildDocumentReference({
                id, content: requested.map(([title, n]) => make(title, n))
            });
            const response = write === 'put'
                ? await request.put(`/4_0_0/DocumentReference/${id}`).send(body).set(getHeaders())
                : await WRITES.merge(request, body);
            await settle(requestId);

            // the bulk write met the version of the other writer and the write was retried, putting
            // the data of the request on each changed attachment
            expect(retry).toHaveBeenCalledTimes(1);
            expect(reconcile).toHaveBeenCalledTimes(acts);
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
