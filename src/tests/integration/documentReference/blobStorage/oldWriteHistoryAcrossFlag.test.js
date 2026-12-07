process.env.WRITE_PIPELINE_OPERATIONS = '';

const { describe, expect, test } = require('@jest/globals');
const { getHeaders, mockHttpContext } = require('../../common');
const {
    attachmentLabels,
    buildDocumentReference,
    createRequestWithFlag,
    createSharedMockClients,
    drainPostRequest,
    labelOf,
    largeData,
    readDocumentReferenceFromMongo,
    setUpDocumentReferenceBlobStorage,
    storedForms
} = require('./documentReferenceBlobStorageSetup');

const SMALL_DATA = 'S'.repeat(1024);
const VERSIONS = [
    { flag: false, datas: [largeData('A')], extension: [largeData('X')], stored: ['gridfs'] },
    { flag: true, datas: [largeData('B')], extension: [largeData('X')], stored: ['live'] },
    { flag: true, datas: [largeData('C'), SMALL_DATA], extension: [largeData('Y')], stored: ['live', 'inline'] }
];

const labelsOf = ({ datas, extension }) => ({
    content: datas.map(labelOf),
    extension: extension.map(labelOf),
    modifierExtension: []
});

describe('DocumentReference history of versions written before and after enabling the flag', () => {
    setUpDocumentReferenceBlobStorage();
    let sequence = 0;
    let requestId;

    const newRequestId = () => {
        sequence += 1;
        requestId = mockHttpContext({ systemGeneratedRequestId: `history-across-flag-${sequence}` });
    };

    const writeVersions = async (clients, id) => {
        for (const version of VERSIONS) {
            const request = createRequestWithFlag(version.flag, clients);
            newRequestId();
            const resp = await request
                .put(`/4_0_0/DocumentReference/${id}`)
                .send(buildDocumentReference({ id, datas: version.datas, extension: version.extension }))
                .set(getHeaders());
            await drainPostRequest(requestId);
            expect(resp.body.issue).toBeUndefined();
            expect(resp.status).toBeLessThan(300);
            expect(storedForms(await readDocumentReferenceFromMongo(id)).content).toEqual(version.stored);
        }
        return createRequestWithFlag(true, clients);
    };

    test('_history by id returns the data of every version', async () => {
        const clients = createSharedMockClients();
        const id = 'history-across-flag-list';
        const on = await writeVersions(clients, id);

        newRequestId();
        const resp = await on.get(`/4_0_0/DocumentReference/${id}/_history`).set(getHeaders()).expect(200);

        const byVersion = Object.fromEntries(resp.body.entry.map((entry) => [
            entry.resource.meta.versionId,
            attachmentLabels(entry.resource)
        ]));
        expect(byVersion).toEqual({ 1: labelsOf(VERSIONS[0]), 2: labelsOf(VERSIONS[1]), 3: labelsOf(VERSIONS[2]) });
    });

    test('_history by type returns the data of every version', async () => {
        const clients = createSharedMockClients();
        const id = 'history-across-flag-type';
        const on = await writeVersions(clients, id);

        newRequestId();
        const resp = await on.get(`/4_0_0/DocumentReference/_history?id=${id}`).set(getHeaders()).expect(200);

        const byVersion = Object.fromEntries(resp.body.entry.map((entry) => [
            entry.resource.meta.versionId,
            attachmentLabels(entry.resource)
        ]));
        expect(byVersion).toEqual({ 1: labelsOf(VERSIONS[0]), 2: labelsOf(VERSIONS[1]), 3: labelsOf(VERSIONS[2]) });
    });

    test.each([1, 2, 3])('vread of version %s returns its data', async (versionId) => {
        const clients = createSharedMockClients();
        const id = `history-across-flag-vread-${versionId}`;
        const on = await writeVersions(clients, id);

        newRequestId();
        const resp = await on
            .get(`/4_0_0/DocumentReference/${id}/_history/${versionId}`)
            .set(getHeaders())
            .expect(200);

        expect(resp.body.meta.versionId).toBe(String(versionId));
        expect(attachmentLabels(resp.body)).toEqual(labelsOf(VERSIONS[versionId - 1]));
    });
});
