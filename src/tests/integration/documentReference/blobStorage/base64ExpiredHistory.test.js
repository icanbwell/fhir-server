'use strict';

// The history bucket keeps the bytes of each version for a limited time. Once the object of a
// version is gone, a history read of that version answers without its data, not with an error.
// The reads do not depend on the write path, so this file has no copy for the old one.

const { afterEach, beforeEach, describe, expect, test } = require('@jest/globals');
const {
    commonAfterEach, commonBeforeEach, getHeaders, getTestContainer, mockHttpContext
} = require('../../common');
const {
    ENV_ON, PATHS, WRITES, attachmentOf, buildDocumentReference, createRequestAsync,
    expectNoStorageFields, getMongoDocument, restoreEnv, saveEnv, settle, waitForAsync,
    waitForHistoryRowsAsync
} = require('./blobStorageTestSupport');

const ID = 'expired-history';
// Distinct bytes per version: the history key is the hash of the bytes, so the same bytes in two
// versions share one object
const DATA_A = 'P'.repeat(2048);
const DATA_B = 'Q'.repeat(2048);

const historyKeyOf = (uuid, hash) => `DocumentReference_4_0_0_History/${uuid}/${hash}`;

describe('DocumentReference history read once the history object of a version is gone', () => {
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

    const historyObjects = () => getTestContainer().historyResourceCloudStorageClient.uploadedData;

    test.each(PATHS.map((path) => [path.name, path]))(
        '%s: vread and _history of the expired version answer 200 without its data',
        async (_name, path) => {
            await WRITES.merge(request, buildDocumentReference({
                id: ID, place: path.place, attachment: attachmentOf(DATA_A)
            }));
            await settle(requestId);
            const { _uuid: uuid, ...first } = await getMongoDocument(ID);
            const keyA = historyKeyOf(uuid, path.read(first)._blobMeta.hash);
            await request
                .put(`/4_0_0/DocumentReference/${ID}`)
                .send(buildDocumentReference({
                    id: ID, place: path.place, attachment: attachmentOf(DATA_B)
                }))
                .set(getHeaders())
                .expect(200);
            await settle(requestId);
            const keyB = historyKeyOf(uuid, path.read(await getMongoDocument(ID))._blobMeta.hash);
            await waitForHistoryRowsAsync(2);
            // a post-request task may still be writing a history object after settle()
            expect(await waitForAsync(() => historyObjects()[keyA] && historyObjects()[keyB]))
                .toBe(DATA_B);
            expect(historyObjects()[keyA]).toBe(DATA_A);

            delete historyObjects()[keyA];

            const vread = await request
                .get(`/4_0_0/DocumentReference/${ID}/_history/1`).set(getHeaders());
            const history = await request
                .get(`/4_0_0/DocumentReference/${ID}/_history`).set(getHeaders());

            expect(vread.status).toBe(200);
            expect(path.read(vread.body).data).toBeUndefined();
            expect(history.status).toBe(200);
            const dataByVersion = Object.fromEntries(history.body.entry.map(({ resource }) => [
                resource.meta.versionId, path.read(resource).data
            ]));
            expect(dataByVersion).toStrictEqual({ 1: undefined, 2: DATA_B });
            expectNoStorageFields([vread.body, history.body]);
        }
    );
});
