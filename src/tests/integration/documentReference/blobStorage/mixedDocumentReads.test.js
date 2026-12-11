const { describe, expect, test } = require('@jest/globals');
const {
    getFullAccessToken,
    getGraphQLHeaders,
    getHeaders,
    getTestContainer,
    mockHttpContext
} = require('../../common');
const { callMcpTool, bundleFromToolResult } = require('../../mcp/mcpTestHelpers');
const { MockK8sClient } = require('../../export/mocks/k8sClient');
const { MockS3Client } = require('../../export/mocks/s3Client');
const { BulkDataExportRunner } = require('../../../../operations/export/script/bulkDataExportRunner');
const { generateUUID } = require('../../../../utils/uid.util');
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

const ID = 'mixed-reads';
const PATIENT_ID = 'mixed-reads-patient';
const SECURITY = buildDocumentReference({ id: ID, datas: [] }).meta;

// Written with the flag off (GridFS), then added with the flag on: one large (live bucket) and one
// small (inline) attachment at each path.
const GRIDFS = { content: largeData('A'), extension: largeData('B'), modifierExtension: largeData('C') };
const LIVE = { content: largeData('D'), extension: largeData('E'), modifierExtension: largeData('F') };
const INLINE = { content: 'G'.repeat(1024), extension: 'H'.repeat(1024), modifierExtension: 'I'.repeat(1024) };
const PATHS = ['content', 'extension', 'modifierExtension'];
const EXPECTED = Object.fromEntries(PATHS.map((path) => [path, [GRIDFS, LIVE, INLINE].map((d) => labelOf(d[path]))]));

const attachmentOf = (data) => ({ contentType: 'application/pdf', data });
const addAt = (path, data) => (path === 'content'
    ? { op: 'add', path: '/content/-', value: { attachment: attachmentOf(data) } }
    : { op: 'add', path: `/${path}/-`, value: { url: `https://example.com/${path}`, valueAttachment: attachmentOf(data) } });

const ATTACHMENT_FIELDS = 'contentType data';
const graphQlQuery = (root, idArgument, extensionFields) => `query {
    ${root}(${idArgument}) { entry { resource {
        resourceType id
        content { attachment { ${ATTACHMENT_FIELDS} } }
        extension { url ${extensionFields} }
        modifierExtension { url ${extensionFields} }
    } } }
}`;

const documentReferenceIn = (resources) => resources.filter((r) => r && r.resourceType === 'DocumentReference');
const entriesOf = (body) => (body.entry || []).map((entry) => entry.resource);

describe('DocumentReference with GridFS, live-bucket and inline attachments on every read path', () => {
    setUpDocumentReferenceBlobStorage();
    let sequence = 0;
    let requestId;

    const newRequestId = () => {
        sequence += 1;
        requestId = mockHttpContext({ systemGeneratedRequestId: `mixed-reads-${sequence}` });
    };

    const seed = async (fnUpdateContainer) => {
        const clients = createSharedMockClients();
        const off = createRequestWithFlag(false, clients);
        newRequestId();
        await off
            .put(`/4_0_0/DocumentReference/${ID}`)
            .send({
                ...buildDocumentReference({
                    id: ID,
                    datas: [GRIDFS.content],
                    extension: [GRIDFS.extension],
                    modifierExtension: [GRIDFS.modifierExtension]
                }),
                subject: { reference: `Patient/${PATIENT_ID}` }
            })
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(requestId);

        const on = createRequestWithFlag(true, clients, fnUpdateContainer);
        newRequestId();
        await on
            .put(`/4_0_0/Patient/${PATIENT_ID}`)
            .send({ resourceType: 'Patient', id: PATIENT_ID, meta: SECURITY })
            .set(getHeaders())
            .expect(201);
        await drainPostRequest(requestId);
        newRequestId();
        await on
            .patch(`/4_0_0/DocumentReference/${ID}`)
            .send(PATHS.flatMap((path) => [addAt(path, LIVE[path]), addAt(path, INLINE[path])]))
            .set({ ...getHeaders(), 'Content-Type': 'application/json-patch+json' })
            .expect(200);
        await drainPostRequest(requestId);
        const stored = await readDocumentReferenceFromMongo(ID);
        expect(storedForms(stored)).toEqual(Object.fromEntries(PATHS.map((p) => [p, ['gridfs', 'live', 'inline']])));
        return on;
    };

    const graph = (start, link) => ({ resourceType: 'GraphDefinition', id: 'g', name: 'g', status: 'active', start, link });

    /** Each reader returns the DocumentReference resources of its response. */
    const READERS = {
        'read by id': async (on) => [(await on.get(`/4_0_0/DocumentReference/${ID}`).set(getHeaders()).expect(200)).body],
        search: async (on) => (await on.get(`/4_0_0/DocumentReference?_id=${ID}`).set(getHeaders()).expect(200)).body,
        'search _bundle=1': async (on) => entriesOf(
            (await on.get(`/4_0_0/DocumentReference?_id=${ID}&_bundle=1`).set(getHeaders()).expect(200)).body
        ),
        '_history by id (version 2)': async (on) => entriesOf(
            (await on.get(`/4_0_0/DocumentReference/${ID}/_history`).set(getHeaders()).expect(200)).body
        ).filter((r) => r.meta.versionId === '2'),
        '_history by type (version 2)': async (on) => entriesOf(
            (await on.get(`/4_0_0/DocumentReference/_history?id=${ID}`).set(getHeaders()).expect(200)).body
        ).filter((r) => r.meta.versionId === '2'),
        'vread (version 2)': async (on) => [
            (await on.get(`/4_0_0/DocumentReference/${ID}/_history/2`).set(getHeaders()).expect(200)).body
        ],
        '$graph start': async (on) => documentReferenceIn(entriesOf((await on
            .post(`/4_0_0/DocumentReference/${ID}/$graph`)
            .send(graph('DocumentReference', [{ path: 'subject', target: [{ type: 'Patient' }] }]))
            .set(getHeaders())
            .expect(200)).body)),
        '$graph forward link': async (on) => {
            newRequestId();
            await on
                .put('/4_0_0/DocumentReference/mixed-reads-appendix')
                .send({
                    ...buildDocumentReference({ id: 'mixed-reads-appendix', datas: [] }),
                    content: [{ attachment: { contentType: 'application/pdf', url: 'https://example.com/appendix' } }],
                    relatesTo: [{ code: 'appends', target: { reference: `DocumentReference/${ID}` } }]
                })
                .set(getHeaders())
                .expect(201);
            await drainPostRequest(requestId);
            newRequestId();
            const resp = await on
                .post('/4_0_0/DocumentReference/mixed-reads-appendix/$graph')
                .send(graph('DocumentReference', [{ path: 'relatesTo.target', target: [{ type: 'DocumentReference' }] }]))
                .set(getHeaders())
                .expect(200);
            return documentReferenceIn(entriesOf(resp.body)).filter((r) => r.id === ID);
        },
        '$graph reverse link': async (on) => documentReferenceIn(entriesOf((await on
            .post(`/4_0_0/Patient/${PATIENT_ID}/$graph`)
            .send(graph('Patient', [{ target: [{ type: 'DocumentReference', params: 'subject={ref}' }] }]))
            .set(getHeaders())
            .expect(200)).body)),
        'Patient $everything': async (on) => documentReferenceIn(entriesOf(
            (await on.get(`/4_0_0/Patient/${PATIENT_ID}/$everything`).set(getHeaders()).expect(200)).body
        )),
        'GraphQL v1': async (on) => {
            const resp = await on
                .post('/$graphql')
                .send({
                    operationName: null,
                    variables: {},
                    query: graphQlQuery('documentReference', `id: ["${ID}"]`, `valueAttachment { ${ATTACHMENT_FIELDS} }`)
                })
                .set(getGraphQLHeaders())
                .expect(200);
            expect(resp.body.errors).toBeUndefined();
            return entriesOf(resp.body.data.documentReference);
        },
        'GraphQL v2': async (on) => {
            const resp = await on
                .post('/4_0_0/$graphqlv2')
                .send({
                    operationName: null,
                    variables: {},
                    query: graphQlQuery('documentReferences', `id: { value: "${ID}" }`, `valueAttachment { ${ATTACHMENT_FIELDS} }`)
                })
                .set(getGraphQLHeaders())
                .expect(200);
            expect(resp.body.errors).toBeUndefined();
            return entriesOf(resp.body.data.documentReferences);
        },
        'MCP search_document_reference': async (on) => {
            const { rpc } = await callMcpTool(on, getFullAccessToken(), 'search_document_reference', { _id: ID });
            expect(rpc.result.isError).toBeUndefined();
            return entriesOf(bundleFromToolResult(rpc));
        }
    };

    test.each(Object.keys(READERS))('%s returns the data of every attachment', async (name) => {
        const on = await seed();

        newRequestId();
        const resources = await READERS[name](on);

        expect(resources).toHaveLength(1);
        expect(attachmentLabels(resources[0])).toEqual(EXPECTED);
    });

    test('$export returns the data of every attachment', async () => {
        process.env.ENABLE_BULK_EXPORT = '1';
        try {
            const on = await seed((c) => c.register(
                'k8sClient', (cc) => new MockK8sClient({ configManager: cc.configManager })
            ));
            const container = getTestContainer();
            newRequestId();
            const resp = await on.post('/4_0_0/$export?_type=DocumentReference').set(getHeaders()).expect(202);
            const exportStatusId = resp.headers['content-location'].split('/').pop();
            const exportS3Client = new MockS3Client({ bucketName: 'test', region: 'test' });
            const exportRequestId = generateUUID();
            container.register('bulkDataExportRunner', (c) => new BulkDataExportRunner({
                scopesManager: c.scopesManager,
                databaseQueryFactory: c.databaseQueryFactory,
                databaseExportManager: c.databaseExportManager,
                patientFilterManager: c.patientFilterManager,
                databaseAttachmentManager: c.databaseAttachmentManager,
                base64DataManager: c.base64DataManager,
                r4SearchQueryCreator: c.r4SearchQueryCreator,
                patientQueryCreator: c.patientQueryCreator,
                enrichmentManager: c.enrichmentManager,
                resourceLocatorFactory: c.resourceLocatorFactory,
                r4ArgsParser: c.r4ArgsParser,
                searchManager: c.searchManager,
                postSaveProcessor: c.postSaveProcessor,
                bulkExportEventProducer: c.bulkExportEventProducer,
                storageProviderFactory: c.storageProviderFactory,
                mongoGroupMemberRepository: c.mongoGroupMemberRepository,
                groupMemberQueryRewriter: c.groupMemberQueryRewriter,
                exportStatusId,
                patientReferenceBatchSize: 1000,
                uploadPartSize: 1024 * 1024,
                s3Client: exportS3Client,
                requestId: exportRequestId
            }));

            const runner = container.bulkDataExportRunner;
            await runner.processAsync();
            await container.postRequestProcessor.executeAsync({ requestId: exportRequestId });
            await container.postSaveProcessor.flushAsync();

            const ndjson = exportS3Client.uploadedData[`${runner.baseS3Folder}/DocumentReference.ndjson`];
            const exported = ndjson.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
            expect(exported).toHaveLength(1);
            expect(attachmentLabels(exported[0])).toEqual(EXPECTED);
        } finally {
            process.env.ENABLE_BULK_EXPORT = '0';
        }
    });
});
