const { describe, expect, test } = require('@jest/globals');
const { getHeaders, mockHttpContext } = require('../../common');
const setup = require('../../documentReference/blobStorage/documentReferenceBlobStorageSetup');
const S = require('./gridFsMigrationSetup');

const BIG = { content: setup.largeData('A'), extension: setup.largeData('B'), modifierExtension: setup.largeData('C') };
const SMALL = { content: 'S'.repeat(1024), extension: 'T'.repeat(1024), modifierExtension: 'U'.repeat(1024) };
const EXPECTED = Object.fromEntries(S.GROUPS.map((g) => [g, [setup.labelOf(BIG[g]), setup.labelOf(SMALL[g])]]));
const ID = 'gridfs-migration-e2e';

describe('DocumentReference data read after the migration runner', () => {
    setup.setUpDocumentReferenceBlobStorage();
    let sequence = 0;
    let requestId;
    const newRequestId = () => {
        sequence += 1;
        requestId = mockHttpContext({ systemGeneratedRequestId: `gridfs-migration-e2e-${sequence}` });
    };

    // written with the flag off (GridFS): version 1, then version 2 changing only the description
    const seed = async (clients) => {
        const off = setup.createRequestWithFlag(false, clients);
        for (const description of [undefined, 'second']) {
            newRequestId();
            await off.put(`/4_0_0/DocumentReference/${ID}`)
                .send({
                    ...setup.buildDocumentReference({
                        id: ID,
                        datas: [BIG.content, SMALL.content],
                        extension: [BIG.extension, SMALL.extension],
                        modifierExtension: [BIG.modifierExtension, SMALL.modifierExtension]
                    }),
                    ...(description ? { description } : {})
                })
                .set(getHeaders())
                .expect(description ? 200 : 201);
            await setup.drainPostRequest(requestId);
        }
    };

    test('read, vread and _history return the data that was in GridFS, and a write afterwards keeps it', async () => {
        const clients = setup.createSharedMockClients();
        await seed(clients);
        const runner = S.buildRunner(clients, { thresholdKB: 64 });

        const restoreFlags = S.enableDocumentReferenceFlags();
        try {
            await runner.processAsync();
        } finally {
            restoreFlags();
        }

        expect(runner.documentsFailed).toBe(0);
        expect(runner.documentsMigrated).toBe(3);
        const live = (await S.mainDb()).collection(S.LIVE);
        expect(await live.countDocuments({ 'content.attachment._file_id': { $exists: true } })).toBe(0);

        const on = setup.createRequestWithFlag(true, clients);
        newRequestId();
        const read = (await on.get(`/4_0_0/DocumentReference/${ID}`).set(getHeaders()).expect(200)).body;
        expect(setup.attachmentLabels(read)).toEqual(EXPECTED);
        for (const version of [1, 2]) {
            newRequestId();
            const vread = (await on.get(`/4_0_0/DocumentReference/${ID}/_history/${version}`).set(getHeaders()).expect(200)).body;
            expect(setup.attachmentLabels(vread)).toEqual(EXPECTED);
        }
        newRequestId();
        const history = (await on.get(`/4_0_0/DocumentReference/${ID}/_history`).set(getHeaders()).expect(200)).body;
        expect(history.entry.map((e) => setup.attachmentLabels(e.resource))).toEqual([EXPECTED, EXPECTED]);

        newRequestId();
        await on.post('/4_0_0/DocumentReference/$merge').send({ ...read, description: 'third' }).set(getHeaders()).expect(200);
        await setup.drainPostRequest(requestId);
        newRequestId();
        const afterWrite = (await on.get(`/4_0_0/DocumentReference/${ID}`).set(getHeaders()).expect(200)).body;
        expect(afterWrite.description).toBe('third');
        expect(setup.attachmentLabels(afterWrite)).toEqual(EXPECTED);
    });
});
