'use strict';

const { expect } = require('@jest/globals');
const supertest = require('supertest');
const { createTestApp, getHeaders, getTestContainer } = require('../../common');
const {
    BulkDataExportRunner
} = require('../../../../operations/export/script/bulkDataExportRunner');
const { MockK8sClient } = require('../../export/mocks/k8sClient');
const { MockS3Client } = require('../../export/mocks/s3Client');
const { generateUUID } = require('../../../../utils/uid.util');
const { registerMockClients, restoreEnv } = require('./blobStorageTestSupport');

/**
 * As createRequestAsync, plus the mock k8s client $export starts its job with: it has to be
 * registered before the app is built. With `carryOverS3` the live-bucket objects of the previous
 * container are copied into the new one.
 */
const createExportRequestAsync = async (env, { carryOverS3 = false } = {}) => {
    const carried = carryOverS3
        ? { ...getTestContainer()?.base64FieldCloudStorageClient?.uploadedData }
        : undefined;
    restoreEnv(env);
    return supertest(await createTestApp((container) => {
        registerMockClients(container, carried);
        container.register(
            'k8sClient', (c) => new MockK8sClient({ configManager: c.configManager })
        );
        return container;
    }));
};

/**
 * Turns bulk export on and drops a runner a previous test registered; returns a function that
 * puts ENABLE_BULK_EXPORT back.
 */
const enableBulkExport = () => {
    const saved = process.env.ENABLE_BULK_EXPORT;
    process.env.ENABLE_BULK_EXPORT = '1';
    const container = getTestContainer();
    if (container) {
        delete container.services.bulkDataExportRunner;
    }
    return () => {
        if (saved === undefined) {
            delete process.env.ENABLE_BULK_EXPORT;
        } else {
            process.env.ENABLE_BULK_EXPORT = saved;
        }
    };
};

/**
 * Starts a DocumentReference export, runs it with a runner that writes to its own mock bucket and
 * returns the exported resources of the ndjson file.
 */
const exportDocumentReferencesAsync = async (request, query) => {
    const started = await request
        .post(`/4_0_0/$export?_type=DocumentReference${query}`)
        .set(getHeaders())
        .expect(202);
    const exportStatusId = started.headers['content-location'].split('/').pop();
    const container = getTestContainer();
    const runRequestId = generateUUID();
    const exportS3Client = new MockS3Client({ bucketName: 'test', region: 'test' });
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
        requestId: runRequestId
    }));
    const { bulkDataExportRunner } = container;
    await bulkDataExportRunner.processAsync();
    await container.postRequestProcessor.executeAsync({ requestId: runRequestId });
    await container.postSaveProcessor.flushAsync();

    const status = await request
        .get(`/4_0_0/$export/${exportStatusId}`).set(getHeaders()).expect(200);
    expect(status.body.errors).toHaveLength(0);
    const ndjson = exportS3Client.uploadedData[
        `${bulkDataExportRunner.baseS3Folder}/DocumentReference.ndjson`
    ];
    expect(ndjson).toBeDefined();
    return ndjson.trim().split('\n').map((line) => JSON.parse(line));
};

module.exports = {
    createExportRequestAsync,
    enableBulkExport,
    exportDocumentReferencesAsync
};
