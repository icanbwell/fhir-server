const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const {
    commonBeforeEach,
    commonAfterEach,
    createTestRequest,
    getHeaders,
    getTestContainer
} = require('../../common');
const { MockK8sClient } = require('../../export/mocks/k8sClient');
const { AuditLogger } = require('../../../../utils/auditLogger');
const { tag, codesOf, insertStoredAsync, readStoredAsync, sendAndWaitAsync } = require('./rootStepTestHelpers');

const TENANT = 'client';
const EXPORT_ID = '6f0a1c52-3b0e-4d3e-9f4e-0c1d2e3f4a5b';
const EXPORT_BODY = {
    status: 'accepted',
    request: 'http://localhost:3000/4_0_0/Patient/$export?_type=Patient',
    requiresAccessToken: false,
    scope: 'user/*.* access/client.*',
    user: 'synthetic-user',
    transactionTime: '2020-01-01T00:00:00.000Z',
    extension: [{ id: 'uploadPartSize', url: 'https://icanbwell.com/codes/uploadPartSize', valueString: '100' }],
    output: [{ type: 'Patient', url: 's3://synthetic/Patient.ndjson' }],
    errors: [{ type: 'OperationOutcome', url: 's3://synthetic/errors.ndjson' }]
};

/**
 * Builds the application with the real audit logger and without a Kubernetes cluster.
 * @returns {Promise<import('supertest').SuperTest>}
 */
const createRequestAsync = () =>
    createTestRequest((container) => {
        container.register('k8sClient', (c) => new MockK8sClient({ configManager: c.configManager }));
        container.register(
            'auditLogger',
            (c) =>
                new AuditLogger({
                    postRequestProcessor: c.postRequestProcessor,
                    databaseBulkInserter: c.fastDatabaseBulkInserter,
                    configManager: c.configManager
                })
        );
        return container;
    });

/**
 * Writes the queued audit events and returns every stored AuditEvent.
 * @returns {Promise<Object[]>}
 */
const flushAuditEventsAsync = async () => {
    const { auditLogger, mongoDatabaseManager } = getTestContainer();
    await auditLogger.flushAsync();
    const db = await mongoDatabaseManager.getAuditDbAsync();
    return await db.collection('AuditEvent_4_0_0').find({}).toArray();
};

describe('Writers outside the write pipeline', () => {
    beforeEach(async () => {
        process.env.ENABLE_BULK_EXPORT = '1';
        await commonBeforeEach();
    });

    afterEach(async () => {
        process.env.ENABLE_BULK_EXPORT = '0';
        await getTestContainer().auditLogger.flushAsync();
        await commonAfterEach();
    });

    test('$export stores an ExportStatus with its internal columns and every field', async () => {
        const request = await createRequestAsync();

        const response = await sendAndWaitAsync(
            request
                .post('/4_0_0/Patient/$export?_type=Patient&uploadPartSize=100')
                .set({ ...getHeaders('user/*.* access/client.*'), useExternalStorage: 'true' })
        );

        expect(response.status).toBe(202);
        expect(response.body).toEqual({});
        const id = response.headers['content-location'].split('/').pop();
        const stored = await readStoredAsync('ExportStatus', id);
        expect(stored._sourceId).toBe(id);
        expect(codesOf(stored, 'access')).toEqual([TENANT]);
        expect(stored._access).toEqual({ [TENANT]: 1 });
        expect(codesOf(stored, 'owner')).toEqual(['bwell']);
        expect(codesOf(stored, 'sourceAssigningAuthority')).toEqual(['bwell']);
        expect(stored._sourceAssigningAuthority).toBe('bwell');
        expect(stored.meta.versionId).toBe('1');
        expect(stored.meta.lastUpdated).toBeInstanceOf(Date);
        expect(stored).toMatchObject({
            status: 'accepted',
            request: 'http://localhost:3000/4_0_0/Patient/$export?_type=Patient&uploadPartSize=100',
            requiresAccessToken: false,
            scope: 'user/*.* access/client.*',
            transactionTime: expect.any(String),
            output: [],
            errors: []
        });
        expect(stored.user).toEqual(expect.any(String));
        expect(stored.extension.map(({ id: name, valueString }) => [name, valueString])).toEqual([
            ['uploadPartSize', '100'],
            ['useExternalStorage', 'true']
        ]);
    });

    test('a status update without a request gives an older ExportStatus its missing tags and columns', async () => {
        await createRequestAsync();
        const { databaseExportManager } = getTestContainer();
        await insertStoredAsync({
            resourceType: 'ExportStatus',
            id: EXPORT_ID,
            meta: {
                versionId: '1',
                lastUpdated: new Date('2020-01-01T00:00:00.000Z'),
                source: 'https://www.icanbwell.com/fhir-server',
                security: [tag('access', TENANT)]
            },
            ...EXPORT_BODY,
            _uuid: EXPORT_ID
        });

        const exportStatusResource = await databaseExportManager.getExportStatusResourceWithId({
            exportStatusId: EXPORT_ID
        });
        exportStatusResource.status = 'in-progress';
        await databaseExportManager.updateExportStatusAsync({ exportStatusResource });

        const stored = await readStoredAsync('ExportStatus', EXPORT_ID);
        expect(stored).toMatchObject({
            ...EXPORT_BODY,
            status: 'in-progress',
            _uuid: EXPORT_ID,
            _sourceId: EXPORT_ID,
            _access: { [TENANT]: 1 },
            _sourceAssigningAuthority: TENANT
        });
        expect(codesOf(stored, 'owner')).toEqual([TENANT]);
        expect(codesOf(stored, 'sourceAssigningAuthority')).toEqual([TENANT]);
        expect(stored.meta.versionId).toBe('2');
        expect(stored.meta.lastUpdated).toBeInstanceOf(Date);
    });

    test.each([
        [
            'a read',
            async (request) => {
                await insertStoredAsync({
                    resourceType: 'Practitioner',
                    id: EXPORT_ID,
                    meta: {
                        versionId: '1',
                        lastUpdated: new Date('2020-01-01T00:00:00.000Z'),
                        security: [tag('owner', TENANT), tag('access', TENANT)]
                    },
                    _uuid: EXPORT_ID,
                    _sourceId: EXPORT_ID,
                    _access: { [TENANT]: 1 },
                    _sourceAssigningAuthority: TENANT
                });
                return await sendAndWaitAsync(request.get(`/4_0_0/Practitioner/${EXPORT_ID}`).set(getHeaders()));
            },
            200
        ],
        [
            'a refused request',
            async (request) =>
                await sendAndWaitAsync(
                    request.get('/4_0_0/Practitioner').set(getHeaders('user/Patient.read access/client.*'))
                ),
            403
        ]
    ])('the AuditEvent of %s is stored with its internal columns and dates', async (_name, sendAsync, status) => {
        const request = await createRequestAsync();

        const response = await sendAsync(request);

        expect(response.status).toBe(status);
        const events = await flushAuditEventsAsync();
        expect(events).toHaveLength(1);
        const [event] = events;
        expect(event._uuid).toBe(event.id);
        expect(event._sourceId).toBe(event.id);
        expect(event._access).toEqual({ bwell: 1 });
        expect(event._sourceAssigningAuthority).toBe('bwell');
        expect(codesOf(event, 'sourceAssigningAuthority')).toEqual(['bwell']);
        expect(event.recorded).toBeInstanceOf(Date);
        expect(event.meta.lastUpdated).toBeInstanceOf(Date);
        expect(event.source.observer._sourceAssigningAuthority).toBe('bwell');
        expect(event.source.observer._uuid).toMatch(/^Organization\//);
    });
});
