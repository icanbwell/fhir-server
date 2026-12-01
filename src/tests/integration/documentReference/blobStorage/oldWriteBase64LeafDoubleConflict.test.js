'use strict';

process.env.WRITE_PIPELINE_OPERATIONS = '';

// A $merge changes two attachments; another writer inserts one at the start before the bulk
// write, so the write is retried; while the retry writes, more writers insert one more at the
// start each time, so the retry meets another version and merges again. Each attachment must keep
// the data the request gave it, after every conflict.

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
const withId = (title, n) => ({
    id: `item-${title}`, attachment: { contentType: 'text/plain', title, data: dataOf(n) }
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

describe('several conflicts in a row', () => {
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

    // another writer puts a new attachment with its own object first and moves the version on;
    // the stored attachments keep their pointers as they are
    const insertFirst = async (id, title, n, writer) => {
        const container = getTestContainer();
        const manager = container.base64DataManager;
        const db = await container.mongoDatabaseManager.getClientDbAsync();
        const collection = db.collection('DocumentReference_4_0_0');
        const stored = await collection.findOne({ id });
        // only the new attachment is externalized by this writer
        const added = deepcopy(stored);
        added.content = [withId(title, n)];
        const otherRequest = makeRequestInfo(writer);
        await manager.transformAsync(added, BLOB_OP.INSERT, otherRequest);
        await manager.transformHistoryAsync({ resource: deepcopy(added) }, otherRequest);
        const other = deepcopy(stored);
        other.content = [added.content[0], ...deepcopy(stored.content)];
        other.meta.versionId = String(Number(stored.meta.versionId) + 1);
        // the replacement keeps the stored _id (a deep copy does not keep its type)
        delete other._id;
        await collection.replaceOne({ _id: stored._id }, other);
    };

    const contentOf = (resource) => resource.content
        .map(({ attachment }) => [attachment.title, numberOf(attachment.data)]);

    test.each([
        ['two conflicts', [['y', 4]]],
        ['three conflicts', [['y', 4], ['z', 7]]]
    ])('$merge of two changed attachments: each keeps its data after %s', async (_name, later) => {
        const created = await WRITES.merge(request, buildDocumentReference({
            id: 'conflicts', content: [withId('a', 0), withId('b', 1)]
        }));
        await settle(requestId);
        const id = created.body.id;
        const manager = getTestContainer().base64DataManager;
        // the first other writer: after the request has read the document, before it writes
        const transform = manager.transformAsync.bind(manager);
        let firstDone = false;
        jest.spyOn(manager, 'transformAsync').mockImplementation(async (...args) => {
            if (args[1] === BLOB_OP.INSERT && args[0].id === id && !firstDone) {
                firstDone = true;
                await insertFirst(id, 'x', 3, 'first-other-writer');
            }
            return transform(...args);
        });
        // the later other writers: one each time the retry has resolved its write, before it writes
        const resolve = manager.resolveWriteForExternalizedDataChange.bind(manager);
        const pending = [...later];
        const resolves = jest.spyOn(manager, 'resolveWriteForExternalizedDataChange')
            .mockImplementation(async (...args) => {
                const result = await resolve(...args);
                const next = pending.shift();
                if (next) {
                    await insertFirst(id, next[0], next[1], `other-writer-${next[0]}`);
                }
                return result;
            });
        // a request id of its own: the clean-up of the requests before it clears the request
        // cache of their id when it ends, which can be while this one runs
        requestId = mockHttpContext({ systemGeneratedRequestId: 'conflicts-request' });
        const retry = jest.spyOn(FastDatabaseUpdateManager.prototype, 'replaceOneAsync');
        const reconcile = jest.spyOn(manager, '_reconcileDivergedLeafAsync');

        const response = await WRITES.merge(request, buildDocumentReference({
            id, content: [withId('a', 5), withId('b', 6)]
        }));
        await settle(requestId);

        // the bulk write met the first other version; the retry met each later one and merged
        // again, putting the data of the request on both attachments each time
        expect(retry).toHaveBeenCalledTimes(1);
        expect(resolves).toHaveBeenCalledTimes(later.length + 1);
        expect(reconcile).toHaveBeenCalledTimes(2 * (later.length + 1));
        expect(response.body.updated).toBe(true);
        const stored = await getMongoDocument(id);
        const versionId = String(3 + later.length);
        expect(stored.meta.versionId).toBe(versionId);
        const expected = [...[...later].reverse(), ['x', 3], ['a', 5], ['b', 6]];
        const read = (await request
            .get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(contentOf(read)).toStrictEqual(expected);
        const version = (await request
            .get(`/4_0_0/DocumentReference/${id}/_history/${versionId}`)
            .set(getHeaders()).expect(200)).body;
        expect(contentOf(version)).toStrictEqual(expected);
    });
});
