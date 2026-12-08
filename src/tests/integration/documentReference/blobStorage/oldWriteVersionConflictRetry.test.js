process.env.WRITE_PIPELINE_OPERATIONS = '';

const { describe, expect, jest, test } = require('@jest/globals');
const { Collection } = require('mongodb');
const { createTestRequest, getHeaders, getTestContainer, mockHttpContext } = require('../../common');
const { computeContentHashAsync } = require('../../../../utils/contentHash');
const {
    buildDocumentReference,
    drainPostRequest,
    labelOf,
    largeData,
    readDocumentReferenceFromMongo,
    registerMockClients,
    setUpDocumentReferenceBlobStorage
} = require('./documentReferenceBlobStorageSetup');

const DATA = { A: largeData('A'), B: largeData('B'), C: largeData('C'), D: largeData('D') };

/**
 * @param {string} id
 * @param {Array<[string, string]>} items - `[element id, DATA key]` per `content[]` item
 * @param {Array<string>} [extension] - DATA keys of root `extension[]`
 */
const documentWith = (id, items, extension) => {
    const resource = buildDocumentReference({
        id, datas: items.map(([, key]) => DATA[key]), extension: extension && extension.map((key) => DATA[key])
    });
    resource.content.forEach((content, i) => {
        content.id = items[i][0];
        content.attachment.title = items[i][0];
        content.attachment.creation = '2026-01-02T03:04:05.000Z';
    });
    return resource;
};

const labels = (elements, attachmentOf) => (elements || []).map(
    (element) => `${element.id || ''}:${labelOf(attachmentOf(element).data)}`
);
const contentView = (resource) => labels(resource.content, (c) => c.attachment);
const extensionView = (resource) => labels(resource.extension, (e) => e.valueAttachment);

// stored: v1 as `[element id, DATA key]`; concurrentWrite: Y as a `$set` built from v1; X sends `sent` by `verb`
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
        stored, storedExtension, concurrentWrite, verb, sent, sentExtension, expectedContent, expectedExtension = []
    }) => {
        const request = await createTestRequest(registerMockClients);
        const id = `retry-${sequence}`;
        await send(request.put(`/4_0_0/DocumentReference/${id}`).send(documentWith(id, stored, storedExtension)).set(getHeaders()));
        const v1 = await readDocumentReferenceFromMongo(id);
        const concurrent = commitBeforeNextBulkWrite(id, {
            ...concurrentWrite(v1), status: 'superseded', 'meta.versionId': String(Number(v1.meta.versionId) + 1)
        });

        const body = { ...documentWith(id, sent, sentExtension), description: 'written by X' };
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
});
