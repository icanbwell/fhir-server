const { commonBeforeEach, commonAfterEach, getHeaders, createTestRequest, getTestContainer } = require('../../common');
const { describe, beforeEach, afterEach, test, expect } = require('@jest/globals');
const { getBulkImportTaskUuid } = require('../../../../operations/asyncJobs/bulkImport/bulkImportTaskUuid');

const parametersBody = (id) => ({
    resourceType: 'Parameters',
    id,
    parameter: [{ name: 'input', valueUri: 's3://allowed-bucket/Patient.ndjson' }]
});

describe('$import creates its Task on the write pipeline', () => {
    beforeEach(async () => {
        process.env.ENABLE_BULK_IMPORT = '1';
        process.env.BULK_IMPORT_ALLOWED_S3_BUCKETS = 'allowed-bucket';
        await commonBeforeEach();
    });

    afterEach(async () => {
        delete process.env.ENABLE_BULK_IMPORT;
        delete process.env.BULK_IMPORT_ALLOWED_S3_BUCKETS;
        await commonAfterEach();
    });

    const findStoredTask = async (collectionSuffix, id) => {
        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        const uuidField = collectionSuffix === '_History' ? 'resource._uuid' : '_uuid';
        return await db
            .collection(`Task_4_0_0${collectionSuffix}`)
            .find({ [uuidField]: getBulkImportTaskUuid(id) })
            .toArray();
    };

    test('stores the Task owned by the bwell tenant, answers with it and writes its first version to history', async () => {
        const request = await createTestRequest();

        const resp = await request.post('/4_0_0/$import').send(parametersBody('import-create-1')).set(getHeaders());

        expect(resp.status).toBe(202);
        expect(resp.body).toMatchObject({ resourceType: 'Task', id: 'import-create-1', status: 'requested' });
        expect(resp.body).not.toHaveProperty('_uuid');
        const [stored] = await findStoredTask('', 'import-create-1');
        expect(stored.meta.versionId).toBe('1');
        expect(stored.meta.security).toEqual(
            expect.arrayContaining([expect.objectContaining({ code: 'bwell' })])
        );
        const history = await findStoredTask('_History', 'import-create-1');
        expect(history).toHaveLength(1);
    });

    test('rejects a second request for the same Task id as a bad request and leaves the Task as it was', async () => {
        const request = await createTestRequest();
        await request.post('/4_0_0/$import').send(parametersBody('import-create-2')).set(getHeaders()).expect(202);

        const resp = await request.post('/4_0_0/$import').send(parametersBody('import-create-2')).set(getHeaders());

        expect(resp.status).toBe(400);
        expect(JSON.stringify(resp.body)).toContain('already exists');
        const stored = await findStoredTask('', 'import-create-2');
        expect(stored).toHaveLength(1);
        expect(stored[0].meta.versionId).toBe('1');
    });
});
