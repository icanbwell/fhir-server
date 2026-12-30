const { describe, expect, jest, test } = require('@jest/globals');
const { Collection } = require('mongodb');
const httpContext = require('express-http-context');
const { createTestRequest, getHeaders, getTestContainer, mockHttpContext } = require('../../common');
const { computeContentHashAsync } = require('../../../../utils/contentHash');
const {
    buildDocumentReference,
    createRequestWithFlag,
    createSharedMockClients,
    drainPostRequest,
    labelOf,
    largeData,
    readDocumentReferenceFromMongo,
    registerMockClients,
    setUpDocumentReferenceBlobStorage
} = require('./documentReferenceBlobStorageSetup');

const DATA = {
    A: largeData('A'), B: largeData('B'), C: largeData('C'), D: largeData('D'), S: Buffer.from('S'.repeat(30)).toString('base64')
};
const FORMAT = { system: 'http://example.com/format', code: 'added-by-y' };

/**
 * @param {string} id
 * @param {Array<[string, string]>} items - `[element id, DATA key]` per `content[]` item
 * @param {Array<string>} [extension] - DATA keys of root `extension[]`
 * @param {boolean} [plain] - `content[]` items without `id` and `title`, so they differ only in their data
 */
const documentWith = (id, items, extension, plain) => {
    const resource = buildDocumentReference({
        id, datas: items.map(([, key]) => DATA[key]), extension: extension && extension.map((key) => DATA[key])
    });
    resource.content.forEach((content, i) => {
        content.id = items[i][0];
        content.attachment.title = items[i][0];
        content.attachment.creation = '2026-01-02T03:04:05.000Z';
        if (plain) {
            delete content.id;
            delete content.attachment.title;
        }
    });
    return resource;
};

const labels = (elements, attachmentOf) => (elements || []).map(
    (element) => `${element.id || ''}:${labelOf(attachmentOf(element).data)}`
);
const contentView = (resource) => labels(resource.content, (c) => c.attachment);
const extensionView = (resource) => labels(resource.extension, (e) => e.valueAttachment);

// stored: v1 as `[element id, DATA key]`; concurrentWrite: Y as a `$set` built from v1 and the `extra` elements
// (written with v1 so their live objects exist, then removed from v1), or from the result of `concurrentRequest`
// (run for real before X, then v1 is written back); X sends `sent` by `verb`, changed by `edit`
const SCENARIOS = [
    {
        name: '$merge adding c, Y removed a', stored: [['a', 'A'], ['b', 'B']], concurrentWrite: (v1) => ({ content: [v1.content[1]] }),
        verb: 'merge', sent: [['a', 'A'], ['b', 'B'], ['c', 'C']], expectedContent: ['b:Bx81920', 'a:Ax81920', 'c:Cx81920']
    },
    {
        name: '$merge resending both, Y removed a', stored: [['a', 'A'], ['b', 'B']], concurrentWrite: (v1) => ({ content: [v1.content[1]] }),
        verb: 'merge', sent: [['a', 'A'], ['b', 'B']], expectedContent: ['b:Bx81920', 'a:Ax81920']
    },
    {
        name: '$merge changing b, Y removed a', stored: [['a', 'A'], ['b', 'B']], concurrentWrite: (v1) => ({ content: [v1.content[1]] }),
        verb: 'merge', sent: [['b', 'D']], expectedContent: ['b:Dx81920', 'a:Ax81920']
    },
    {
        name: '$merge resending both, Y swapped them', stored: [['a', 'A'], ['b', 'B']],
        concurrentWrite: (v1) => ({ content: [v1.content[1], v1.content[0]] }),
        verb: 'merge', sent: [['a', 'A'], ['b', 'B']], expectedContent: ['b:Bx81920', 'a:Ax81920']
    },
    {
        name: 'PUT of b only, Y changed another field', stored: [['a', 'A'], ['b', 'B']], concurrentWrite: () => ({}),
        verb: 'put', sent: [['b', 'B']], expectedContent: ['b:Bx81920']
    },
    {
        name: 'PUT swapping a and b, Y changed another field', stored: [['a', 'A'], ['b', 'B']], concurrentWrite: () => ({}),
        verb: 'put', sent: [['b', 'B'], ['a', 'A']], expectedContent: ['b:Bx81920', 'a:Ax81920']
    },
    {
        name: 'PUT changing b, Y removed a', stored: [['a', 'A'], ['b', 'B']], concurrentWrite: (v1) => ({ content: [v1.content[1]] }),
        verb: 'put', sent: [['a', 'A'], ['b', 'D']], expectedContent: ['a:Ax81920', 'b:Dx81920']
    },
    {
        name: 'PUT of both extensions, Y removed the first', stored: [['a', 'C']], storedExtension: ['A', 'B'],
        concurrentWrite: (v1) => ({ extension: [v1.extension[1]] }),
        verb: 'put', sent: [['a', 'C']], sentExtension: ['A', 'B'], expectedContent: ['a:Cx81920'], expectedExtension: [':Ax81920', ':Bx81920']
    },
    {
        name: '$merge adding c, Y added d, items without ids and with the same metadata', plain: true,
        stored: [['', 'A']], extra: [['', 'D']], concurrentWrite: (v1, extra) => ({ content: [v1.content[0], extra[0]] }),
        verb: 'merge', sent: [['', 'A'], ['', 'C']], expectedContent: [':Ax81920', ':Dx81920', ':Cx81920']
    },
    {
        name: '$merge adding c, Y added d', stored: [['a', 'A']], extra: [['d', 'D']],
        concurrentWrite: (v1, extra) => ({ content: [v1.content[0], extra[0]] }),
        verb: 'merge', sent: [['a', 'A'], ['c', 'C']], expectedContent: ['a:Ax81920', 'd:Dx81920', 'c:Cx81920']
    },
    {
        name: '$merge changing the title of a, Y added a format to a', stored: [['a', 'A'], ['b', 'B']],
        concurrentWrite: (v1) => ({ content: [{ ...v1.content[0], format: FORMAT }, v1.content[1]] }),
        verb: 'merge', sent: [['a', 'A']], edit: (body) => { body.content[0].attachment.title = 'a2'; },
        expectedContent: ['a:Ax81920', 'b:Bx81920']
    },
    {
        name: '$merge changing the data of a, Y added a format to a', stored: [['a', 'A'], ['b', 'B']],
        concurrentWrite: (v1) => ({ content: [{ ...v1.content[0], format: FORMAT }, v1.content[1]] }),
        verb: 'merge', sent: [['a', 'D']], expectedContent: ['a:Dx81920', 'b:Bx81920']
    },
    {
        name: '$merge with small data for a, Y added a format to a', stored: [['a', 'A'], ['b', 'B']],
        concurrentWrite: (v1) => ({ content: [{ ...v1.content[0], format: FORMAT }, v1.content[1]] }),
        verb: 'merge', sent: [['a', 'S']], expectedContent: ['a:Ux40', 'b:Bx81920']
    },
    {
        name: '$merge resending items without ids, Y uploaded them again by PATCH', plain: true, stored: [['', 'A'], ['', 'B']],
        concurrentRequest: (request, id) => request.patch(`/4_0_0/DocumentReference/${id}`)
            .send([{ op: 'replace', path: '/status', value: 'superseded' }])
            .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' }),
        concurrentWrite: (v1, extra, concurrentResult) => ({ content: concurrentResult.content }),
        verb: 'merge', sent: [['', 'A'], ['', 'B']], expectedContent: [':Ax81920', ':Bx81920']
    },
    {
        name: '$merge resending items without ids, Y uploaded them again by PUT', plain: true, stored: [['', 'A'], ['', 'B']],
        concurrentRequest: (request, id) => request.put(`/4_0_0/DocumentReference/${id}`)
            .send({ ...documentWith(id, [['', 'A'], ['', 'B']], undefined, true), status: 'superseded' }).set(getHeaders()),
        concurrentWrite: (v1, extra, concurrentResult) => ({ content: concurrentResult.content }),
        verb: 'merge', sent: [['', 'A'], ['', 'B']], expectedContent: [':Ax81920', ':Bx81920']
    },
    {
        name: '$merge changing the title of a, Y set small data on a: the data X sent wins, as for inline data', stored: [['a', 'A'], ['b', 'B']],
        concurrentWrite: (v1) => {
            const attachment = { ...v1.content[0].attachment, data: DATA.S };
            delete attachment._blobMeta;
            return { content: [{ ...v1.content[0], attachment }, v1.content[1]] };
        },
        verb: 'merge', sent: [['a', 'A']], edit: (body) => { body.content[0].attachment.title = 'a2'; },
        expectedContent: ['a:Ax81920', 'b:Bx81920']
    }
];

describe('DocumentReference attachments when a write loses a version conflict and is retried', () => {
    setUpDocumentReferenceBlobStorage();
    let sequence = 0;

    // each request gets its own request id, as in production, so X does not share Y's stash
    const send = async (pending) => {
        sequence += 1;
        const requestId = mockHttpContext({ systemGeneratedRequestId: `version-conflict-retry-${sequence}` });
        const response = await pending;
        await drainPostRequest(requestId);
        return response;
    };

    // Y commits between X's read and X's versioned bulk write, so X's bulk write misses and X retries
    const commitBeforeNextBulkWrite = (id, update) => {
        const original = Collection.prototype.bulkWrite;
        let pending = true;
        const spy = jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (...args) {
            if (pending && this.collectionName === 'DocumentReference_4_0_0') {
                pending = false;
                await this.updateOne({ id }, { $set: update });
            }
            return original.apply(this, args);
        });
        return { restore: () => spy.mockRestore(), committed: () => !pending };
    };

    test.each(SCENARIOS)('$name', async ({
        stored, extra = [], plain, storedExtension, concurrentRequest, concurrentWrite, verb, sent, sentExtension, edit = () => {},
        expectedContent, expectedExtension = []
    }) => {
        const request = await createTestRequest(registerMockClients);
        const id = `retry-${sequence}`;
        await send(request.put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [...stored, ...extra], storedExtension, plain)).set(getHeaders()));
        const seeded = await readDocumentReferenceFromMongo(id);
        if (extra.length > 0) {
            const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
            await db.collection('DocumentReference_4_0_0').updateOne({ id }, { $set: { content: seeded.content.slice(0, stored.length) } });
        }
        const v1 = await readDocumentReferenceFromMongo(id);
        let concurrentResult;
        if (concurrentRequest) {
            await send(concurrentRequest(request, id));
            concurrentResult = await readDocumentReferenceFromMongo(id);
            const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
            await db.collection('DocumentReference_4_0_0').replaceOne({ id }, v1);
        }
        const concurrent = commitBeforeNextBulkWrite(id, {
            ...concurrentWrite(v1, seeded.content.slice(stored.length), concurrentResult), status: 'superseded',
            'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });

        const body = { ...documentWith(id, sent, sentExtension, plain), description: 'written by X' };
        edit(body);
        let response;
        try {
            response = verb === 'put'
                ? await send(request.put(`/4_0_0/DocumentReference/${id}`).send(body).set(getHeaders()))
                : await send(request.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const written = await readDocumentReferenceFromMongo(id);
        const read = (await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(expectedContent);
        expect(extensionView(read)).toEqual(expectedExtension);
        const version = (await request.get(`/4_0_0/DocumentReference/${id}/_history/${written.meta.versionId}`).set(getHeaders()).expect(200)).body;
        expect(contentView(version)).toEqual(expectedContent);
        expect(extensionView(version)).toEqual(expectedExtension);
        // the history bucket is keyed by content hash: every object holds the bytes of its hash
        const byHash = new Map();
        for (const data of Object.values(DATA)) {
            byHash.set(await computeContentHashAsync(data), data);
        }
        for (const [key, bytes] of Object.entries(getTestContainer().historyResourceCloudStorageClient.uploadedData)) {
            expect(labelOf(bytes)).toBe(labelOf(byHash.get(key.split('/').pop())));
        }
    });

    test('a retry that fails on a live bucket error deletes only its own upload', async () => {
        const request = await createTestRequest(registerMockClients);
        const id = `retry-${sequence}`;
        await send(request.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, [['a', 'A'], ['b', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const concurrent = commitBeforeNextBulkWrite(id, {
            content: [v1.content[1]], status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        // after Y committed, the retry uploads X's data for a again, and the live bucket fails once
        const live = getTestContainer().base64FieldCloudStorageClient;
        const uploadAsync = live.uploadAsync.bind(live);
        let failed = false;
        const upload = jest.spyOn(live, 'uploadAsync').mockImplementation(async (args) => {
            if (concurrent.committed() && !failed) {
                failed = true;
                throw new Error('live bucket unavailable');
            }
            return uploadAsync(args);
        });

        const body = { ...documentWith(id, [['a', 'D'], ['b', 'B']]), description: 'written by X' };
        let response;
        try {
            response = await send(request.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders()));
        } finally {
            concurrent.restore();
            upload.mockRestore();
        }

        expect(failed).toBe(true);
        expect(response.status).toBe(500);
        const read = (await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBeUndefined();
        expect(contentView(read)).toEqual(['b:Bx81920']);
        const liveObjects = Object.entries(live.uploadedData).filter(([key]) => key.includes(`/${v1._uuid}/`));
        expect(liveObjects.map(([, bytes]) => labelOf(bytes)).sort()).toEqual(['Ax81920', 'Bx81920']);
    });

    // a concurrent write adds attachments after b, so the retry moves this request's new attachment c to a later
    // position than the pre-retry document has
    test('a retry that fails on a live bucket error deletes its own upload that the retry moved to a later position', async () => {
        const request = await createTestRequest(registerMockClients);
        const id = `retry-${sequence}`;
        await send(request.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, [['a', 'A'], ['b', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const added = ['d', 'e'].map((name) => ({ id: name, attachment: { contentType: 'application/pdf', title: name } }));
        const concurrent = commitBeforeNextBulkWrite(id, {
            content: [...v1.content, ...added], status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        const live = getTestContainer().base64FieldCloudStorageClient;
        const uploadAsync = live.uploadAsync.bind(live);
        let failed = false;
        const upload = jest.spyOn(live, 'uploadAsync').mockImplementation(async (args) => {
            if (concurrent.committed() && !failed) {
                failed = true;
                throw new Error('live bucket unavailable');
            }
            return uploadAsync(args);
        });

        let response;
        try {
            response = await send(request.post('/4_0_0/DocumentReference/$merge')
                .send(documentWith(id, [['a', 'A'], ['b', 'B'], ['c', 'C']])).set(getHeaders()));
        } finally {
            concurrent.restore();
            upload.mockRestore();
        }

        expect(failed).toBe(true);
        expect(response.status).toBe(500);
        const read = (await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(contentView(read)).toEqual(['a:Ax81920', 'b:Bx81920', 'd:undefined', 'e:undefined']);
        const liveObjects = Object.entries(live.uploadedData).filter(([key]) => key.includes(`/${v1._uuid}/`));
        expect(liveObjects.map(([, bytes]) => labelOf(bytes)).sort()).toEqual(['Ax81920', 'Bx81920']);
    });

    // a streaming $merge writes in batches of 100: the same document in two batches is written twice in one request.
    // The second write fails in its retry after Y added attachments; the rollback must keep the first write's upload
    // of c, which the stored version still points at
    test.each([
        { name: 'the live bucket fails in the retry', fails: 'live' },
        { name: 'the database fails after the retry merge', fails: 'database' }
    ])('a streaming $merge writing a document in two batches keeps the upload of the first batch when $name', async ({ fails }) => {
        const request = await createTestRequest(registerMockClients);
        const id = `retry-stream-${sequence}`;
        await send(request.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, [['a', 'A'], ['b', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const added = ['d', 'e'].map((name) => ({ id: name, attachment: { contentType: 'application/pdf', title: name } }));
        // Y commits right before the first bulk write that finds c stored, i.e. the second batch
        const original = Collection.prototype.bulkWrite;
        let committed = false;
        const bulkWrite = jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (...args) {
            if (!committed && this.collectionName === 'DocumentReference_4_0_0') {
                const stored = await this.findOne({ id });
                if (stored && stored.content.length === 3) {
                    committed = true;
                    await this.updateOne({ id }, {
                        $set: { content: [...stored.content, ...added], status: 'superseded', 'meta.versionId': String(Number(stored.meta.versionId) + 1) }
                    });
                }
            }
            return original.apply(this, args);
        });
        let failed = false;
        const live = getTestContainer().base64FieldCloudStorageClient;
        const uploadAsync = live.uploadAsync.bind(live);
        const upload = jest.spyOn(live, 'uploadAsync').mockImplementation(async (args) => {
            if (fails === 'live' && committed && !failed) {
                failed = true;
                throw new Error('live bucket unavailable');
            }
            return uploadAsync(args);
        });
        const replaceOne = Collection.prototype.replaceOne;
        const replace = jest.spyOn(Collection.prototype, 'replaceOne').mockImplementation(async function (...args) {
            if (fails === 'database' && committed && !failed && this.collectionName === 'DocumentReference_4_0_0') {
                failed = true;
                throw new Error('database unavailable');
            }
            return replaceOne.apply(this, args);
        });
        const fillers = Array.from({ length: 120 }, (_, i) => ({
            ...documentWith(`${id}-filler-${i}`, []), content: [{ attachment: { contentType: 'application/pdf', title: 'filler' } }]
        }));
        const second = documentWith(id, [['a', 'D']]);
        second.content.push({ id: 'c-delete' });
        const lines = [documentWith(id, [['a', 'A'], ['b', 'B'], ['c', 'C']]), ...fillers, second];

        try {
            await send(request.post('/4_0_0/DocumentReference/$merge')
                .send(lines.map((line) => JSON.stringify(line)).join('\n'))
                .set({ ...getHeaders(), 'Content-Type': 'application/fhir+ndjson', Accept: 'application/fhir+ndjson' }));
        } finally {
            bulkWrite.mockRestore();
            upload.mockRestore();
            replace.mockRestore();
        }

        expect(committed).toBe(true);
        expect(failed).toBe(true);
        const read = (await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(contentView(read)).toEqual(['a:Ax81920', 'b:Bx81920', 'c:Cx81920', 'd:undefined', 'e:undefined']);
        const liveObjects = Object.entries(live.uploadedData).filter(([key]) => key.includes(`/${v1._uuid}/`));
        expect(liveObjects.map(([, bytes]) => labelOf(bytes)).sort()).toEqual(['Ax81920', 'Bx81920', 'Cx81920']);
    });

    // the global flag turned off after writing with it on: the retry has to keep each pointer on its attachment,
    // or turning the flag on again serves another attachment's bytes
    test.each([
        {
            name: 'PUT without the first attachment',
            change: (body) => ({ ...body, content: [body.content[1]] }),
            expectedContent: ['b:Bx81920']
        },
        {
            name: 'PUT with the attachments swapped',
            change: (body) => ({ ...body, content: [body.content[1], body.content[0]] }),
            expectedContent: ['b:Bx81920', 'a:Ax81920']
        },
        {
            name: 'PUT with an attachment without data in front',
            change: (body) => ({
                ...body, content: [{ id: 'x', attachment: { contentType: 'application/pdf', title: 'x' } }, ...body.content]
            }),
            expectedContent: ['x:undefined', 'a:Ax81920', 'b:Bx81920']
        }
    ])('global flag off: a $name retried after a version conflict keeps the data of each attachment', async ({ change, expectedContent }) => {
        const clients = createSharedMockClients();
        const id = `retry-global-off-${sequence}`;
        await send(createRequestWithFlag(true, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['a', 'A'], ['b', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        let response;
        let committed;
        process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '0';
        try {
            const off = createRequestWithFlag(true, clients);
            const readOff = (await off.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
            const concurrent = commitBeforeNextBulkWrite(id, {
                status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
            });
            try {
                response = await send(off.put(`/4_0_0/DocumentReference/${id}`)
                    .send({ ...change(readOff), description: 'written by X' }).set(getHeaders()));
            } finally {
                concurrent.restore();
            }
            committed = concurrent.committed();
        } finally {
            process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
        }

        expect(committed).toBe(true);
        expect(response.status).toBe(200);
        const read = (await createRequestWithFlag(true, clients).get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(expectedContent);
    });

    // the DocumentReference flag turned off after writing with it on: the retry has to keep the GridFS file this
    // request wrote for each attachment
    test.each([
        { name: 'PUT with the same attachments', change: (body) => body, expectedContent: ['a:Ax81920', 'b:Bx81920'] },
        {
            name: 'PUT with the attachments swapped',
            change: (body) => ({ ...body, content: [body.content[1], body.content[0]] }),
            expectedContent: ['b:Bx81920', 'a:Ax81920']
        },
        {
            name: 'PUT without the first attachment',
            change: (body) => ({ ...body, content: [body.content[1]] }),
            expectedContent: ['b:Bx81920']
        }
    ])('DocumentReference flag off: a $name retried after a version conflict keeps the data of each attachment', async ({ change, expectedContent }) => {
        const clients = createSharedMockClients();
        const id = `retry-type-off-${sequence}`;
        await send(createRequestWithFlag(true, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['a', 'A'], ['b', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        // the client sends the data again: a read with the flag off returns the attachments without it
        const off = createRequestWithFlag(false, clients);
        const concurrent = commitBeforeNextBulkWrite(id, {
            status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        let response;
        try {
            response = await send(off.put(`/4_0_0/DocumentReference/${id}`)
                .send({ ...change(documentWith(id, [['a', 'A'], ['b', 'B']])), description: 'written by X' }).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const read = (await createRequestWithFlag(true, clients).get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(expectedContent);
    });

    // attachments on GridFS: Y replaces the data of e, X changes only the description; X's retry must keep Y's file
    test.each([
        { name: 'both flags off, no live bucket', global: '0', withoutLiveBucket: true },
        { name: 'global flag on, DocumentReference flag off', global: '1', withoutLiveBucket: false }
    ])('$name: a $merge of the description retried after a version conflict keeps the data another writer set', async ({
        global, withoutLiveBucket
    }) => {
        const clients = createSharedMockClients();
        const id = `retry-gridfs-${sequence}`;
        let response;
        let committed;
        let read;
        process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = global;
        try {
            const gridFs = createRequestWithFlag(false, clients, withoutLiveBucket
                ? (c) => c.register('base64FieldCloudStorageClient', () => null)
                : undefined);
            await send(gridFs.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, [['e', 'A'], ['f', 'B']])).set(getHeaders()));
            const v1 = await readDocumentReferenceFromMongo(id);
            await send(gridFs.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, [['e', 'D'], ['f', 'B']])).set(getHeaders()));
            const written = await readDocumentReferenceFromMongo(id);
            const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
            await db.collection('DocumentReference_4_0_0').replaceOne({ id }, v1);
            const concurrent = commitBeforeNextBulkWrite(id, {
                content: written.content, status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
            });
            try {
                response = await send(gridFs.post('/4_0_0/DocumentReference/$merge')
                    .send({ ...documentWith(id, []), content: undefined, description: 'written by X' }).set(getHeaders()));
            } finally {
                concurrent.restore();
            }
            committed = concurrent.committed();
            read = (await gridFs.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        } finally {
            process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
            // the next test starts from the last container built, which must have a live bucket
            createRequestWithFlag(true, clients);
        }

        expect(committed).toBe(true);
        expect(response.status).toBe(200);
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(['e:Dx81920', 'f:Bx81920']);
    });

    test('a $merge retried after a version conflict hands the post-save step and the store a document with Dates', async () => {
        const request = createRequestWithFlag(true, createSharedMockClients());
        const id = `retry-dates-${sequence}`;
        await send(request.put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['a', 'A']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);

        const postSaveDocuments = [];
        const postSaveProcessor = getTestContainer().postSaveProcessor;
        const afterSaveAsync = postSaveProcessor.afterSaveAsync.bind(postSaveProcessor);
        const afterSaveSpy = jest.spyOn(postSaveProcessor, 'afterSaveAsync').mockImplementation(async (args) => {
            if (args.resourceType === 'DocumentReference' && args.doc.id === id) {
                postSaveDocuments.push({ date: args.doc.date, lastUpdated: args.doc.meta.lastUpdated });
            }
            return afterSaveAsync(args);
        });
        const concurrent = commitBeforeNextBulkWrite(id, {
            status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        let response;
        try {
            response = await send(request.post('/4_0_0/DocumentReference/$merge')
                .send({ ...documentWith(id, [['a', 'A']]), date: '2026-01-02T08:34:05+05:30', description: 'written by X' })
                .set(getHeaders()));
        } finally {
            concurrent.restore();
            afterSaveSpy.mockRestore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        expect(postSaveDocuments).toHaveLength(1);
        expect(postSaveDocuments[0].date).toBeInstanceOf(Date);
        expect(postSaveDocuments[0].date.toISOString()).toBe('2026-01-02T03:04:05.000Z');
        expect(postSaveDocuments[0].lastUpdated).toBeInstanceOf(Date);
        const written = await readDocumentReferenceFromMongo(id);
        expect(written.description).toBe('written by X');
        expect(written.date).toBeInstanceOf(Date);
        expect(written.date.toISOString()).toBe('2026-01-02T03:04:05.000Z');
    });

    // the global flag turned off after writing with it on, and no live bucket as in production: Y removes a, X sends
    // back the body it read (without data); X's retry must not need the live bucket
    test('global flag off without a live bucket: a $merge of the read body retried after a version conflict succeeds', async () => {
        const clients = createSharedMockClients();
        const id = `retry-no-live-bucket-${sequence}`;
        await send(createRequestWithFlag(true, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['a', 'A'], ['b', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const readBody = documentWith(id, [['a', 'A'], ['b', 'B']]);
        readBody.content.forEach((content) => { delete content.attachment.data; });
        let response;
        let committed;
        let on;
        process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '0';
        try {
            const off = createRequestWithFlag(true, clients, (c) => c.register('base64FieldCloudStorageClient', () => null));
            await send(off.post('/4_0_0/DocumentReference/$merge')
                .send({ ...documentWith(id, []), content: [{ id: 'a-delete' }] }).set(getHeaders()));
            const written = await readDocumentReferenceFromMongo(id);
            const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
            await db.collection('DocumentReference_4_0_0').replaceOne({ id }, v1);
            const concurrent = commitBeforeNextBulkWrite(id, {
                content: written.content, status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
            });
            try {
                response = await send(off.post('/4_0_0/DocumentReference/$merge')
                    .send({ ...readBody, description: 'written by X' }).set(getHeaders()));
            } finally {
                concurrent.restore();
            }
            committed = concurrent.committed();
        } finally {
            process.env.BASE64_FIELD_CLOUD_STORAGE_ENABLED = '1';
            // also the last container built, so the next test starts with a live bucket
            on = createRequestWithFlag(true, clients);
        }

        expect(committed).toBe(true);
        expect(response.status).toBe(200);
        expect(response.body.issue).toBeUndefined();
        const read = (await on.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(['b:Bx81920', 'a:Ax81920']);
    });

    // a on GridFS (written before the DocumentReference flag), b in the live bucket: a PUT retried after a version
    // conflict must not leave a's GridFS file next to b's pointer
    test.each([
        { name: 'PUT of b only', sent: [['b', 'B']], expectedContent: ['b:Bx81920'] },
        { name: 'PUT swapping a and b', sent: [['b', 'B'], ['a', 'A']], expectedContent: ['b:Bx81920', 'a:Ax81920'] }
    ])('mixed document: a $name retried after a version conflict keeps the data of each attachment', async ({ sent, expectedContent }) => {
        const clients = createSharedMockClients();
        const id = `retry-mixed-${sequence}`;
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['a', 'A']])).set(getHeaders()));
        const on = createRequestWithFlag(true, clients);
        await send(on.post('/4_0_0/DocumentReference/$merge').send(documentWith(id, [['a', 'A'], ['b', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const concurrent = commitBeforeNextBulkWrite(id, {
            status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        let response;
        try {
            response = await send(on.put(`/4_0_0/DocumentReference/${id}`)
                .send({ ...documentWith(id, sent), description: 'written by X' }).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const read = (await on.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(expectedContent);
    });

    // e on GridFS (written before the DocumentReference flag), f in the live bucket; X gives e new data: the retry
    // after a version conflict must not keep e's old GridFS file next to it, or reads serve the old bytes
    test.each([
        { name: 'large data', key: 'D', expected: 'e:Dx81920' },
        { name: 'small data', key: 'S', expected: 'e:Ux40' }
    ])('mixed document: a $merge of new $name for an attachment on GridFS retried after a version conflict keeps the new data', async ({ key, expected }) => {
        const clients = createSharedMockClients();
        const id = `retry-gridfs-new-${sequence}`;
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['e', 'A']])).set(getHeaders()));
        const on = createRequestWithFlag(true, clients);
        await send(on.post('/4_0_0/DocumentReference/$merge').send(documentWith(id, [['e', 'A'], ['f', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const concurrent = commitBeforeNextBulkWrite(id, {
            status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        let response;
        try {
            response = await send(on.post('/4_0_0/DocumentReference/$merge')
                .send({ ...documentWith(id, [['e', key]]), description: 'written by X' }).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const read = (await on.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual([expected, 'f:Bx81920']);
    });

    // e on GridFS, x in the live bucket; with the DocumentReference flag off X writes new data for e to GridFS: the
    // retry after a version conflict must keep this request's new file, not e's old one
    test.each([
        { name: 'PUT', verb: 'put' },
        { name: '$merge', verb: 'merge' }
    ])('DocumentReference flag off, mixed document: a $name of new data for an attachment on GridFS retried after a version conflict keeps the new data', async ({ verb }) => {
        const clients = createSharedMockClients();
        const id = `retry-own-file-${sequence}`;
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['e', 'A']])).set(getHeaders()));
        await send(createRequestWithFlag(true, clients).post('/4_0_0/DocumentReference/$merge')
            .send(documentWith(id, [['e', 'A'], ['x', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        // x as a read with the flag off returns it: without data
        const body = { ...documentWith(id, [['e', 'D'], ['x', 'B']]), description: 'written by X' };
        delete body.content[1].attachment.data;
        const off = createRequestWithFlag(false, clients);
        const concurrent = commitBeforeNextBulkWrite(id, {
            status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        let response;
        try {
            response = verb === 'put'
                ? await send(off.put(`/4_0_0/DocumentReference/${id}`).send(body).set(getHeaders()))
                : await send(off.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const read = (await createRequestWithFlag(true, clients).get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(['e:Dx81920', 'x:Bx81920']);
    });

    // a and x in the live bucket; with the DocumentReference flag off X gives x new data, which goes to GridFS: the
    // retry after a version conflict must keep this request's new file, not x's old pointer
    test('DocumentReference flag off: a $merge of new data for an attachment in the live bucket retried after a version conflict keeps the new data', async () => {
        const clients = createSharedMockClients();
        const id = `retry-own-file-over-pointer-${sequence}`;
        await send(createRequestWithFlag(true, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['a', 'A'], ['x', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const off = createRequestWithFlag(false, clients);
        const concurrent = commitBeforeNextBulkWrite(id, {
            status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        let response;
        try {
            response = await send(off.post('/4_0_0/DocumentReference/$merge')
                .send({ ...documentWith(id, [['x', 'D']]), description: 'written by X' }).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const read = (await createRequestWithFlag(true, clients).get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(['a:Ax81920', 'x:Dx81920']);
        // as without a conflict, the old live object of x stays
        const liveObjects = Object.entries(clients.live.uploadedData).filter(([key]) => key.includes(`/${v1._uuid}/`));
        expect(liveObjects.map(([, bytes]) => labelOf(bytes)).sort()).toEqual(['Ax81920', 'Bx81920']);
    });

    // e only on GridFS, no pointer anywhere; X gives e new data that the flag keeps out of GridFS (small inline data),
    // or, with the flag off, e holds small inline data and X's new data goes to GridFS: the retry after a version
    // conflict must not keep the other side next to X's data, or reads serve both concatenated
    test.each([
        { name: 'small data by $merge', seedFlag: false, seed: 'A', flag: true, verb: 'merge', key: 'S', expected: 'e:Ux40' },
        { name: 'small data by PUT', seedFlag: false, seed: 'A', flag: true, verb: 'put', key: 'S', expected: 'e:Ux40' },
        { name: 'GridFS data by $merge over small inline data, DocumentReference flag off', seedFlag: true, seed: 'S', flag: false, verb: 'merge', key: 'D', expected: 'e:Dx81920' }
    ])('document without pointers: a $name retried after a version conflict keeps only the new data', async ({ seedFlag, seed, flag, verb, key, expected }) => {
        const clients = createSharedMockClients();
        const id = `retry-no-pointer-${sequence}`;
        await send(createRequestWithFlag(seedFlag, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['e', seed]])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const writer = createRequestWithFlag(flag, clients);
        const concurrent = commitBeforeNextBulkWrite(id, {
            status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        const body = { ...documentWith(id, [['e', key]]), description: 'written by X' };
        let response;
        try {
            response = verb === 'put'
                ? await send(writer.put(`/4_0_0/DocumentReference/${id}`).send(body).set(getHeaders()))
                : await send(writer.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const read = (await createRequestWithFlag(true, clients).get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual([expected]);
    });

    // e on GridFS, x in the live bucket; W1 and then W2 give e new data while X changes only the description, so X
    // retries twice: the second retry must keep W2's file, not W1's file that X took over in the first retry
    test('mixed document: a $merge retried twice after version conflicts keeps the file of the last writer', async () => {
        const clients = createSharedMockClients();
        const id = `retry-twice-${sequence}`;
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['e', 'A']])).set(getHeaders()));
        await send(createRequestWithFlag(true, clients).post('/4_0_0/DocumentReference/$merge')
            .send(documentWith(id, [['e', 'A'], ['x', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        // W1 and W2 run for real with the flag off, so e gets a new GridFS file each time; then v1 is written back
        await send(createRequestWithFlag(false, clients).post('/4_0_0/DocumentReference/$merge')
            .send(documentWith(id, [['e', 'C']])).set(getHeaders()));
        const byW1 = (await readDocumentReferenceFromMongo(id)).content;
        await send(createRequestWithFlag(false, clients).post('/4_0_0/DocumentReference/$merge')
            .send(documentWith(id, [['e', 'D']])).set(getHeaders()));
        const byW2 = (await readDocumentReferenceFromMongo(id)).content;
        expect([byW1, byW2].map((content) => !!content[0].attachment._file_id)).toEqual([true, true]);
        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        await db.collection('DocumentReference_4_0_0').replaceOne({ id }, v1);
        const commits = [
            { content: byW1, status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1) },
            { content: byW2, status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 2) }
        ];
        // W1 commits before X's bulk write, W2 before X's first versioned replace in the retry
        const spies = ['bulkWrite', 'replaceOne'].map((method) => {
            const original = Collection.prototype[method];
            return jest.spyOn(Collection.prototype, method).mockImplementation(async function (...args) {
                if (commits.length > 0 && this.collectionName === 'DocumentReference_4_0_0') {
                    await this.updateOne({ id }, { $set: commits.shift() });
                }
                return original.apply(this, args);
            });
        });
        const body = { ...documentWith(id, [['e', 'A']]), description: 'written by X' };
        delete body.content[0].attachment.data;
        const on = createRequestWithFlag(true, clients);
        let response;
        try {
            response = await send(on.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders()));
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }

        expect(commits).toEqual([]);
        expect(response.status).toBe(200);
        const read = (await on.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(['e:Dx81920', 'x:Bx81920']);
    });

    // a in the live bucket; a DELETE runs after X uploaded its new data for a and before X writes, so X writes the
    // document again: the DELETE must not remove X's new live object, or reads return a without data
    test.each([
        { name: '$merge', verb: 'merge' },
        { name: 'PUT', verb: 'put' }
    ])('a $name that writes the document again after a concurrent DELETE keeps its new data', async ({ verb }) => {
        const clients = createSharedMockClients();
        const id = `retry-after-delete-${sequence}`;
        const on = createRequestWithFlag(true, clients);
        await send(on.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, [['a', 'A']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const uploadAsync = clients.live.uploadAsync.bind(clients.live);
        let deleted = false;
        const upload = jest.spyOn(clients.live, 'uploadAsync').mockImplementation(async (args) => {
            const result = await uploadAsync(args);
            if (!deleted && args.filePath.includes(`/${v1._uuid}/`)) {
                deleted = true;
                // the DELETE is its own request: switch the request id for it, then give X its own back
                const get = httpContext.get.getMockImplementation();
                const set = httpContext.set.getMockImplementation();
                await new Promise((resolve) => setTimeout(resolve, 5));
                const requestId = mockHttpContext({ systemGeneratedRequestId: `version-conflict-retry-delete-${sequence}` });
                await on.delete(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(204);
                await drainPostRequest(requestId);
                httpContext.get.mockImplementation(get);
                httpContext.set.mockImplementation(set);
            }
            return result;
        });
        const body = { ...documentWith(id, [['a', 'D']]), description: 'written by X' };
        let response;
        try {
            response = verb === 'put'
                ? await send(on.put(`/4_0_0/DocumentReference/${id}`).send(body).set(getHeaders()))
                : await send(on.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders()));
        } finally {
            upload.mockRestore();
        }

        expect(deleted).toBe(true);
        expect([200, 201]).toContain(response.status);
        const read = (await on.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(['a:Dx81920']);
    });

    // content[0] has no id and is on GridFS, content[1] holds small inline data, no pointer anywhere; W gives
    // content[0] new data on GridFS while X changes only the description. X's retry keeps W's file; the element X
    // first read may stay as an extra element, but never with the bytes W replaced
    test('elements without id: a $merge retried after a version conflict does not bring back a replaced GridFS file', async () => {
        const clients = createSharedMockClients();
        const id = `retry-plain-file-${sequence}`;
        const collection = (await getTestContainer().mongoDatabaseManager.getClientDbAsync()).collection('DocumentReference_4_0_0');
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['e', 'A'], ['f', 'C']], undefined, true)).set(getHeaders()));
        const seeded = await readDocumentReferenceFromMongo(id);
        const inline = { ...seeded.content[1], attachment: { ...seeded.content[1].attachment, data: DATA.S } };
        delete inline.attachment._file_id;
        await collection.updateOne({ id }, { $set: { content: [seeded.content[0], inline] } });
        const v1 = await readDocumentReferenceFromMongo(id);
        // W runs for real with the flag off, so content[0] gets a new GridFS file; then v1 is written back
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['e', 'D'], ['f', 'S']], undefined, true)).set(getHeaders()));
        const byW = await readDocumentReferenceFromMongo(id);
        await collection.replaceOne({ id }, v1);
        const concurrent = commitBeforeNextBulkWrite(id, {
            content: [byW.content[0], v1.content[1]], 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        const body = { ...documentWith(id, [['f', 'S']], undefined, true), description: 'written by X' };
        const on = createRequestWithFlag(true, clients);
        let response;
        try {
            response = await send(on.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const read = (await createRequestWithFlag(true, clients).get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        const content = contentView(read);
        expect(content.slice(0, 2)).toEqual([':Dx81920', ':Ux40']);
        expect(content).not.toContain(':Ax81920');
    });

    // e and f have ids and are on GridFS, no pointer anywhere; W gives e small inline data, so its file goes, while X
    // changes only the description. X's retry keeps W's inline data and does not put the file X read next to it
    test('elements with id: a $merge retried after a version conflict does not put a replaced GridFS file next to new inline data', async () => {
        const clients = createSharedMockClients();
        const id = `retry-id-file-${sequence}`;
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['e', 'A'], ['f', 'C']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const attachment = { ...v1.content[0].attachment, data: DATA.S };
        delete attachment._file_id;
        const concurrent = commitBeforeNextBulkWrite(id, {
            content: [{ ...v1.content[0], attachment }, v1.content[1]], 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        const body = { ...documentWith(id, [['f', 'C']]), description: 'written by X' };
        let response;
        try {
            response = await send(createRequestWithFlag(true, clients).post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const read = (await createRequestWithFlag(true, clients).get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(['e:Ux40', 'f:Cx81920']);
        expect((await readDocumentReferenceFromMongo(id)).content[0].attachment._file_id).toBeUndefined();
    });

    // e on GridFS, f in the live bucket; Y moves e to the live bucket, X changes only the description: X's retry
    // must not put e's old GridFS file next to Y's pointer
    test.each([
        { name: 'DocumentReference flag on', enabled: true },
        { name: 'DocumentReference flag off', enabled: false }
    ])('mixed document, $name: a $merge of the description retried after a version conflict keeps the data another writer set', async ({ enabled }) => {
        const clients = createSharedMockClients();
        const id = `retry-moved-${sequence}`;
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['e', 'A']])).set(getHeaders()));
        const on = createRequestWithFlag(true, clients);
        await send(on.post('/4_0_0/DocumentReference/$merge').send(documentWith(id, [['e', 'A'], ['f', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        await send(on.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, [['e', 'D'], ['f', 'B']])).set(getHeaders()));
        const written = await readDocumentReferenceFromMongo(id);
        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        await db.collection('DocumentReference_4_0_0').replaceOne({ id }, v1);
        const x = createRequestWithFlag(enabled, clients);
        const concurrent = commitBeforeNextBulkWrite(id, {
            content: written.content, status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        let response;
        try {
            response = await send(x.post('/4_0_0/DocumentReference/$merge')
                .send({ ...documentWith(id, []), content: undefined, description: 'written by X' }).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const read = (await createRequestWithFlag(true, clients).get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(['e:Dx81920', 'f:Bx81920']);
    });

    // content[0] has no id and is on GridFS, content[1] in the live bucket; W gives content[0] new data (a GridFS
    // file or small inline data) while X sends the body it read with a new description, by PUT or by a $merge with
    // smartMerge=false. Both replace every element, so X's retry keeps the bytes X sent, as with the flag off
    test.each([
        { name: 'PUT, W gave a new GridFS file', verb: 'put', w: 'file' },
        { name: 'PUT, W gave small inline data', verb: 'put', w: 'inline' },
        { name: '$merge with smartMerge=false, W gave a new GridFS file', verb: 'merge', w: 'file' },
        { name: '$merge with smartMerge=false, W gave small inline data', verb: 'merge', w: 'inline' }
    ])('elements without id: a full replace retried after a version conflict keeps the data it sent: $name', async ({ verb, w }) => {
        const clients = createSharedMockClients();
        const id = `retry-plain-put-${sequence}`;
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['e', 'A']], undefined, true)).set(getHeaders()));
        const on = createRequestWithFlag(true, clients);
        await send(on.post('/4_0_0/DocumentReference/$merge')
            .send(documentWith(id, [['e', 'A'], ['x', 'B']], undefined, true)).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        expect(v1.content.map((c) => [!!c.attachment._file_id, !!c.attachment._blobMeta])).toEqual([[true, false], [false, true]]);
        let byW;
        if (w === 'file') {
            // W's file comes from another document written with the flag off
            await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}-w`)
                .send(documentWith(`${id}-w`, [['e', 'D']], undefined, true)).set(getHeaders()));
            byW = (await readDocumentReferenceFromMongo(`${id}-w`)).content[0];
        } else {
            byW = { ...v1.content[0], attachment: { ...v1.content[0].attachment, data: DATA.S } };
            delete byW.attachment._file_id;
        }
        const concurrent = commitBeforeNextBulkWrite(id, {
            content: [byW, v1.content[1]], status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });
        const body = { ...documentWith(id, [['e', 'A'], ['x', 'B']], undefined, true), description: 'written by X' };
        let response;
        try {
            response = verb === 'put'
                ? await send(on.put(`/4_0_0/DocumentReference/${id}`).send(body).set(getHeaders()))
                : await send(on.post('/4_0_0/DocumentReference/$merge?smartMerge=false').send(body).set(getHeaders()));
        } finally {
            concurrent.restore();
        }

        expect(concurrent.committed()).toBe(true);
        expect(response.status).toBe(200);
        const read = (await on.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual([':Ax81920', ':Bx81920']);
        expect((await readDocumentReferenceFromMongo(id)).content[0].attachment.data).toBeUndefined();
    });

    // e on GridFS, x in the live bucket; one streaming $merge writes the document in its first batch (new data C
    // for e, which goes to GridFS) and again in its second batch (the description only), and W gives e a new GridFS
    // file in between: the second write's retry keeps W's file, not the file of the first batch
    test('mixed document: a streaming $merge that writes the document in two batches keeps the file another writer set in between', async () => {
        const clients = createSharedMockClients();
        const id = `retry-two-batches-${sequence}`;
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}`)
            .send(documentWith(id, [['e', 'A']])).set(getHeaders()));
        await send(createRequestWithFlag(true, clients).post('/4_0_0/DocumentReference/$merge')
            .send(documentWith(id, [['e', 'A'], ['x', 'B']])).set(getHeaders()));
        // W's file comes from another document written with the flag off
        await send(createRequestWithFlag(false, clients).put(`/4_0_0/DocumentReference/${id}-w`)
            .send(documentWith(`${id}-w`, [['e', 'D']])).set(getHeaders()));
        const fileOfW = (await readDocumentReferenceFromMongo(`${id}-w`)).content[0].attachment._file_id;
        const first = documentWith(id, [['e', 'C']]);
        // 99 other resources fill the first batch of 100
        const { meta } = first;
        const fillers = Array.from({ length: 99 }, (_, i) => ({ resourceType: 'Patient', id: `${id}-p${i}`, meta }));
        const second = { ...documentWith(id, [['e', 'C']]), description: 'written by X' };
        delete second.content[0].attachment.data;
        const lines = [first, ...fillers, second].map((resource) => JSON.stringify(resource)).join('\n');
        // W commits right before the second batch's bulk write on the DocumentReference collection
        const original = Collection.prototype.bulkWrite;
        let calls = 0;
        let committed = false;
        const spy = jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (...args) {
            if (this.collectionName === 'DocumentReference_4_0_0') {
                calls += 1;
                if (calls === 2) {
                    const current = await this.findOne({ id });
                    const content = current.content.map((c) => ({ ...c, attachment: { ...c.attachment } }));
                    content[0].attachment._file_id = fileOfW;
                    delete content[0].attachment.data;
                    await this.updateOne({ id }, {
                        $set: { content, status: 'superseded', 'meta.versionId': String(Number(current.meta.versionId) + 1) }
                    });
                    committed = true;
                }
            }
            return original.apply(this, args);
        });
        let response;
        try {
            response = await send(createRequestWithFlag(false, clients).post('/4_0_0/DocumentReference/$merge').send(lines)
                .set({ ...getHeaders(), 'Content-Type': 'application/fhir+ndjson', Accept: 'application/fhir+ndjson' }));
        } finally {
            spy.mockRestore();
        }

        expect(committed).toBe(true);
        expect(response.status).toBe(200);
        const read = (await createRequestWithFlag(true, clients).get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(read.description).toBe('written by X');
        expect(contentView(read)).toEqual(['e:Dx81920', 'x:Bx81920']);
    });

    // Y is two real requests (their own request ids) that change a to B and then C before X's versioned bulk write,
    // so Y's second cleanup deletes the objects older than Y's first version, including the one X read.
    // lateCleanup: Y's second cleanup runs only when X's retry is about to write, after X's checks
    const descriptionOnly = (read, id) => {
        const { content, ...rest } = documentWith(id, []);
        return { ...rest, description: 'written by X' };
    };
    test.each([
        { name: '$merge of the description only', verb: 'merge', sent: descriptionOnly, expected: ['a:Cx81920'] },
        { name: '$merge of the description only, Y cleans up late', verb: 'merge', sent: descriptionOnly, lateCleanup: true, expected: ['a:Cx81920'] },
        { name: 'PUT of the read body', verb: 'put', sent: (read) => ({ ...read, description: 'written by X' }), expected: ['a:Ax81920'] },
        { name: 'PUT of the read body, Y cleans up late', verb: 'put', sent: (read) => ({ ...read, description: 'written by X' }), lateCleanup: true, expected: ['a:Ax81920'] },
        { name: 'PUT of new data, Y cleans up late', verb: 'put', sent: (read, id) => ({ ...documentWith(id, [['a', 'D']]), description: 'written by X' }), lateCleanup: true, expected: ['a:Dx81920'] },
        { name: '$merge of new data, Y cleans up late', verb: 'merge', sent: (read, id) => ({ ...documentWith(id, [['a', 'D']]), description: 'written by X' }), lateCleanup: true, expected: ['a:Dx81920'] }
    ])('real concurrent requests change the attachment twice before the retry: $name', async ({ verb, sent, lateCleanup, expected }) => {
        const clients = createSharedMockClients();
        const request = createRequestWithFlag(true, clients);
        const id = `retry-${sequence}`;
        await send(request.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, [['a', 'A']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const read = (await send(request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()))).body;
        const merge = (body) => request.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders());
        const manager = getTestContainer().base64DataManager;
        const statuses = [];
        let xRequestId;
        let yRequestId;
        let yPending;
        let gate;

        // the held cleanup of Y's second request
        const cleanup = manager.cleanupPreviousLiveObjectAsync.bind(manager);
        const cleanupSpy = jest.spyOn(manager, 'cleanupPreviousLiveObjectAsync').mockImplementation(async (resource, requestInfo) => {
            if (gate && !gate.reached.done && resource && resource._uuid === v1._uuid) {
                gate.reached.done = true;
                gate.reached.resolve();
                await gate.release;
            }
            return cleanup(resource, requestInfo);
        });
        const bulkWrite = Collection.prototype.bulkWrite;
        let yDone = false;
        const bulkSpy = jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (...args) {
            if (!yDone && this.collectionName === 'DocumentReference_4_0_0') {
                yDone = true;
                statuses.push((await send(merge(documentWith(id, [['a', 'B']])))).status);
                if (lateCleanup) {
                    let resolveReached;
                    let resolveRelease;
                    const reached = new Promise((resolve) => { resolveReached = resolve; });
                    gate = { reached: { resolve: resolveReached }, release: new Promise((resolve) => { resolveRelease = resolve; }), resolveRelease };
                    yRequestId = mockHttpContext({ systemGeneratedRequestId: `version-conflict-retry-y-${sequence}` });
                    yPending = merge(documentWith(id, [['a', 'C']])).then((yResponse) => yResponse);
                    await Promise.race([reached, yPending]);
                } else {
                    statuses.push((await send(merge(documentWith(id, [['a', 'C']])))).status);
                }
                mockHttpContext({ systemGeneratedRequestId: xRequestId });
            }
            return bulkWrite.apply(this, args);
        });
        const replaceOne = Collection.prototype.replaceOne;
        const replaceSpy = jest.spyOn(Collection.prototype, 'replaceOne').mockImplementation(async function (...args) {
            if (yPending && this.collectionName === 'DocumentReference_4_0_0') {
                // Y's second request finishes under its own request id right before X's retry writes
                mockHttpContext({ systemGeneratedRequestId: yRequestId });
                gate.resolveRelease();
                statuses.push((await yPending).status);
                yPending = undefined;
                await drainPostRequest(yRequestId);
                mockHttpContext({ systemGeneratedRequestId: xRequestId });
            }
            return replaceOne.apply(this, args);
        });

        let response;
        try {
            const body = sent(read, id);
            sequence += 1;
            xRequestId = mockHttpContext({ systemGeneratedRequestId: `version-conflict-retry-${sequence}` });
            response = verb === 'put'
                ? await request.put(`/4_0_0/DocumentReference/${id}`).send(body).set(getHeaders())
                : await merge(body);
            await drainPostRequest(xRequestId);
        } finally {
            bulkSpy.mockRestore();
            replaceSpy.mockRestore();
            cleanupSpy.mockRestore();
        }

        expect(statuses).toEqual([200, 200]);
        expect(Boolean(gate && gate.reached.done)).toBe(Boolean(lateCleanup));
        expect(response.status).toBe(200);
        const written = await readDocumentReferenceFromMongo(id);
        expect(written.meta.versionId).toBe('4');
        // no pointer to a missing object or to other bytes
        for (const { attachment } of written.content) {
            expect(attachment._blobMeta).toBeDefined();
            const key = `DocumentReference_4_0_0/${v1._uuid}/${attachment._blobMeta.hash}/${new Date(attachment._blobMeta.lastUpdated).getTime()}`;
            const bytes = clients.live.uploadedData[key];
            expect(bytes).toBeDefined();
            expect(await computeContentHashAsync(bytes)).toBe(attachment._blobMeta.hash);
        }
        const current = (await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(current.description).toBe('written by X');
        expect(contentView(current)).toEqual(expected);
        for (const [versionId, content] of [['1', ['a:Ax81920']], ['2', ['a:Bx81920']], ['3', ['a:Cx81920']], ['4', expected]]) {
            const version = (await request.get(`/4_0_0/DocumentReference/${id}/_history/${versionId}`).set(getHeaders()).expect(200)).body;
            expect(contentView(version)).toEqual(content);
        }
    });

    // a second conflict: Y removes a before X's bulk write, then adds it back with new data right before X's
    // retry writes, so X retries twice; a $merge that sent a again has its data win, as for inline data, and one
    // that did not send it keeps Y's new data
    test.each([
        { name: '$merge of the description only', sent: (read, id) => descriptionOnly(read, id), expected: ['a:Dx81920', 'b:Bx81920'] },
        { name: '$merge of the read body', sent: (read) => ({ ...read, description: 'written by X' }), expected: ['a:Ax81920', 'b:Bx81920'] },
        {
            name: '$merge changing the title of b',
            expected: ['a:Ax81920', 'b:Bx81920'],
            sent: (read) => ({
                ...read, description: 'written by X',
                content: read.content.map((c) => (c.id === 'b' ? { ...c, attachment: { ...c.attachment, title: 'b2' } } : c))
            })
        }
    ])('a second conflict after a removed attachment came back with new data: $name', async ({ sent, expected }) => {
        const clients = createSharedMockClients();
        const request = createRequestWithFlag(true, clients);
        const id = `retry-${sequence}`;
        const put = (items) => request.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, items)).set(getHeaders());
        await send(put([['a', 'A'], ['b', 'B']]));
        const v1 = await readDocumentReferenceFromMongo(id);
        const read = (await send(request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()))).body;
        const statuses = [];
        let xRequestId;
        let removed = false;
        let returned = false;
        const bulkWrite = Collection.prototype.bulkWrite;
        const bulkSpy = jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (...args) {
            if (!removed && this.collectionName === 'DocumentReference_4_0_0') {
                removed = true;
                statuses.push((await send(put([['b', 'B']]))).status);
                mockHttpContext({ systemGeneratedRequestId: xRequestId });
            }
            return bulkWrite.apply(this, args);
        });
        const replaceOne = Collection.prototype.replaceOne;
        const replaceSpy = jest.spyOn(Collection.prototype, 'replaceOne').mockImplementation(async function (...args) {
            if (removed && !returned && this.collectionName === 'DocumentReference_4_0_0') {
                returned = true;
                statuses.push((await send(put([['a', 'D'], ['b', 'B']]))).status);
                mockHttpContext({ systemGeneratedRequestId: xRequestId });
            }
            return replaceOne.apply(this, args);
        });

        let response;
        try {
            const body = sent(read, id);
            sequence += 1;
            xRequestId = mockHttpContext({ systemGeneratedRequestId: `version-conflict-retry-${sequence}` });
            response = await request.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders());
            await drainPostRequest(xRequestId);
        } finally {
            bulkSpy.mockRestore();
            replaceSpy.mockRestore();
        }

        expect(statuses).toEqual([200, 200]);
        expect(response.status).toBe(200);
        const written = await readDocumentReferenceFromMongo(id);
        expect(written.meta.versionId).toBe('4');
        for (const { attachment } of written.content) {
            expect(attachment._blobMeta).toBeDefined();
            const key = `DocumentReference_4_0_0/${v1._uuid}/${attachment._blobMeta.hash}/${new Date(attachment._blobMeta.lastUpdated).getTime()}`;
            const bytes = clients.live.uploadedData[key];
            expect(bytes).toBeDefined();
            expect(await computeContentHashAsync(bytes)).toBe(attachment._blobMeta.hash);
        }
        const current = (await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(current.description).toBe('written by X');
        expect(contentView(current)).toEqual(expected);
    });

    // X resends a unchanged, but Y changes a twice right before X checks a's live object, so Y's second cleanup
    // deletes it: X re-uploads the same bytes, its write then loses a version conflict and the retry keeps
    // the data X sent, as when the object still existed
    test.each([
        { name: '$merge of the read body', sent: (read) => ({ ...read, description: 'written by X' }) },
        {
            name: '$merge changing the title of b',
            sent: (read) => ({
                ...read, description: 'written by X',
                content: read.content.map((c) => (c.id === 'b' ? { ...c, attachment: { ...c.attachment, title: 'b2' } } : c))
            })
        }
    ])('a retry after re-uploading unchanged data whose object was deleted keeps the data X sent: $name', async ({ sent }) => {
        const clients = createSharedMockClients();
        const request = createRequestWithFlag(true, clients);
        const id = `retry-${sequence}`;
        await send(request.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, [['a', 'A'], ['b', 'B']])).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const read = (await send(request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()))).body;
        const merge = (body) => request.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders());
        const statuses = [];
        let xRequestId;
        let yDone = false;
        const existsAsync = clients.live.existsAsync.bind(clients.live);
        const exists = jest.spyOn(clients.live, 'existsAsync').mockImplementation(async (key) => {
            if (!yDone && key.includes(`/${v1._uuid}/`)) {
                yDone = true;
                statuses.push((await send(merge(documentWith(id, [['a', 'C']])))).status);
                statuses.push((await send(merge(documentWith(id, [['a', 'D']])))).status);
                mockHttpContext({ systemGeneratedRequestId: xRequestId });
            }
            return existsAsync(key);
        });

        let response;
        try {
            const body = sent(read);
            sequence += 1;
            xRequestId = mockHttpContext({ systemGeneratedRequestId: `version-conflict-retry-${sequence}` });
            response = await merge(body);
            await drainPostRequest(xRequestId);
        } finally {
            exists.mockRestore();
        }

        expect(statuses).toEqual([200, 200]);
        expect(response.status).toBe(200);
        const written = await readDocumentReferenceFromMongo(id);
        expect(written.meta.versionId).toBe('4');
        for (const { attachment } of written.content) {
            const key = `DocumentReference_4_0_0/${v1._uuid}/${attachment._blobMeta.hash}/${new Date(attachment._blobMeta.lastUpdated).getTime()}`;
            expect(await computeContentHashAsync(clients.live.uploadedData[key])).toBe(attachment._blobMeta.hash);
        }
        const current = (await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(current.description).toBe('written by X');
        expect(contentView(current)).toEqual(['a:Ax81920', 'b:Bx81920']);
    });

    // a's live object is missing and X resends a unchanged, so X uploads the same bytes again (self-heal); Y changes
    // only the description before X's bulk write, so X retries: the retry keeps X's upload, not the missing object
    test.each([
        { name: '$merge of the read body', sent: (read) => ({ ...read, description: 'written by X' }), expected: ['a:Ax81920', 'b:Bx81920'] },
        {
            name: '$merge changing the title of a',
            sent: (read) => ({
                ...read, description: 'written by X',
                content: read.content.map((c) => (c.id === 'a' ? { ...c, attachment: { ...c.attachment, title: 'a2' } } : c))
            }),
            expected: ['a:Ax81920', 'b:Bx81920']
        },
        {
            name: '$merge of the read body, items without ids', plain: true,
            sent: (read) => ({ ...read, description: 'written by X' }), expected: [':Ax81920', ':Bx81920']
        }
    ])('a retry after a self-heal keeps the re-uploaded object: $name', async ({ sent, plain, expected }) => {
        const clients = createSharedMockClients();
        const request = createRequestWithFlag(true, clients);
        const id = `retry-${sequence}`;
        await send(request.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, [['a', 'A'], ['b', 'B']], undefined, plain)).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const read = (await send(request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()))).body;
        const blobMetaOfA = v1.content[0].attachment._blobMeta;
        delete clients.live.uploadedData[`DocumentReference_4_0_0/${v1._uuid}/${blobMetaOfA.hash}/${new Date(blobMetaOfA.lastUpdated).getTime()}`];
        const merge = (body) => request.post('/4_0_0/DocumentReference/$merge').send(body).set(getHeaders());
        const statuses = [];
        let xRequestId;
        let yDone = false;
        const bulkWrite = Collection.prototype.bulkWrite;
        const bulkSpy = jest.spyOn(Collection.prototype, 'bulkWrite').mockImplementation(async function (...args) {
            if (!yDone && this.collectionName === 'DocumentReference_4_0_0') {
                yDone = true;
                const { content, ...withoutContent } = documentWith(id, []);
                statuses.push((await send(merge({ ...withoutContent, description: 'written by Y' }))).status);
                mockHttpContext({ systemGeneratedRequestId: xRequestId });
            }
            return bulkWrite.apply(this, args);
        });

        let response;
        try {
            const body = sent(read);
            sequence += 1;
            xRequestId = mockHttpContext({ systemGeneratedRequestId: `version-conflict-retry-${sequence}` });
            response = await merge(body);
            await drainPostRequest(xRequestId);
        } finally {
            bulkSpy.mockRestore();
        }

        expect(statuses).toEqual([200]);
        expect(response.status).toBe(200);
        const written = await readDocumentReferenceFromMongo(id);
        expect(written.meta.versionId).toBe('3');
        for (const { attachment } of written.content) {
            const key = `DocumentReference_4_0_0/${v1._uuid}/${attachment._blobMeta.hash}/${new Date(attachment._blobMeta.lastUpdated).getTime()}`;
            const bytes = clients.live.uploadedData[key];
            expect(bytes).toBeDefined();
            expect(await computeContentHashAsync(bytes)).toBe(attachment._blobMeta.hash);
        }
        // X's first upload is not left behind
        expect(Object.values(clients.live.uploadedData).filter((bytes) => bytes === DATA.A)).toHaveLength(1);
        const current = (await request.get(`/4_0_0/DocumentReference/${id}`).set(getHeaders()).expect(200)).body;
        expect(current.description).toBe('written by X');
        expect(contentView(current)).toEqual(expected);
    });
});
