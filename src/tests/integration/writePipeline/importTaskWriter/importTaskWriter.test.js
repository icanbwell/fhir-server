const { commonBeforeEach, commonAfterEach, createTestRequest, getTestContainer, mockHttpContext } = require('../../common');
const { describe, beforeEach, afterEach, test, expect, jest } = require('@jest/globals');
const { FhirRequestInfo } = require('../../../../utils/fhirRequestInfo');
const { BULK_IMPORT_TASK } = require('../../../../constants');
const { WRITE_FAILURE_STAGE } = require('../../../../operations/writePipeline/writeFailure');
const {
    ImportTaskAlreadyExistsError
} = require('../../../../operations/writePipeline/operations/import/importTaskAlreadyExistsError');
const { getBulkImportTaskUuid } = require('../../../../operations/asyncJobs/bulkImport/bulkImportTaskUuid');
const { getBulkImportTaskScope } = require('../../../../operations/asyncJobs/bulkImport/bulkImportTaskScope');

const TASK_ID = 'synthetic-import-task';

/**
 * Builds a synthetic bulk-import Task with the given status.
 * @param {string} status
 * @returns {Object}
 */
const buildTask = (status, accessCode = 'bwell') => ({
    resourceType: 'Task',
    id: TASK_ID,
    status,
    intent: 'order',
    code: { coding: [{ system: BULK_IMPORT_TASK.TYPE_SYSTEM, code: BULK_IMPORT_TASK.TYPE_CODE }] },
    meta: {
        source: 'bwell',
        security: [
            { system: 'https://www.icanbwell.com/owner', code: 'bwell' },
            { system: 'https://www.icanbwell.com/access', code: accessCode },
            { system: 'https://www.icanbwell.com/sourceAssigningAuthority', code: 'bwell' }
        ]
    }
});

describe('ImportTaskWriter', () => {
    let requestId;
    beforeEach(async () => {
        await commonBeforeEach();
        requestId = mockHttpContext();
    });

    afterEach(async () => {
        await commonAfterEach();
    });

    const requestInfoWithScope = (scope) => {
        const requestInfo = getTestContainer().bulkImportTaskStateMachine.buildOrchestratorRequestInfo();
        return new FhirRequestInfo({ ...requestInfo, scope });
    };

    const storedStatus = async () => {
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId, timeoutInSeconds: 20 });
        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        const stored = await db.collection('Task_4_0_0').findOne({ _uuid: getBulkImportTaskUuid(TASK_ID) });
        return stored?.status;
    };

    test('writes a new Task and then an update of it when the scope allows writing Tasks', async () => {
        await createTestRequest();
        const writer = getTestContainer().importTaskWriter;
        const requestInfo = requestInfoWithScope('user/Task.write access/*.*');

        const created = await writer.writeAsync({ requestInfo, task: buildTask('requested') });
        expect(created).toMatchObject({ written: true, failure: null });
        expect(created.savedTask).toMatchObject({
            id: TASK_ID,
            status: 'requested',
            _uuid: getBulkImportTaskUuid(TASK_ID),
            meta: expect.objectContaining({ versionId: '1' })
        });
        expect(await storedStatus()).toBe('requested');

        const updated = await writer.writeAsync({ requestInfo, task: buildTask('in-progress') });
        expect(updated).toMatchObject({ written: true, failure: null });
        expect(updated.savedTask.meta.versionId).toBe('2');
        expect(await storedStatus()).toBe('in-progress');
    });

    const countTaskLookupsAsync = async (callback) => {
        const db = await getTestContainer().mongoDatabaseManager.getClientDbAsync();
        const collectionPrototype = Object.getPrototypeOf(db.collection('Task_4_0_0'));
        const originalFind = collectionPrototype.find;
        const originalFindOne = collectionPrototype.findOne;
        let lookups = 0;
        const findSpy = jest.spyOn(collectionPrototype, 'find').mockImplementation(function (...args) {
            lookups += this.collectionName === 'Task_4_0_0' ? 1 : 0;
            return originalFind.apply(this, args);
        });
        const findOneSpy = jest.spyOn(collectionPrototype, 'findOne').mockImplementation(function (...args) {
            lookups += this.collectionName === 'Task_4_0_0' ? 1 : 0;
            return originalFindOne.apply(this, args);
        });
        try {
            await callback();
        } finally {
            findSpy.mockRestore();
            findOneSpy.mockRestore();
        }
        return lookups;
    };

    test('writeAsync looks the stored Task up in the database', async () => {
        await createTestRequest();
        const writer = getTestContainer().importTaskWriter;
        const requestInfo = requestInfoWithScope('user/Task.write access/*.*');
        await writer.writeAsync({ requestInfo, task: buildTask('requested') });
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId, timeoutInSeconds: 20 });

        let updated;
        const lookups = await countTaskLookupsAsync(async () => {
            updated = await writer.writeAsync({ requestInfo, task: buildTask('in-progress') });
        });

        expect(lookups).toBeGreaterThan(0);
        expect(updated.savedTask.meta.versionId).toBe('2');
    });

    test('writeWithStoredAsync inserts a new Task and updates a supplied stored Task without looking either up', async () => {
        await createTestRequest();
        const writer = getTestContainer().importTaskWriter;
        const requestInfo = requestInfoWithScope('user/Task.write access/*.*');

        let created;
        const insertLookups = await countTaskLookupsAsync(async () => {
            created = await writer.writeWithStoredAsync({
                requestInfo,
                task: buildTask('requested'),
                stored: null
            });
        });
        expect(created).toMatchObject({ written: true, failure: null });
        expect(created.savedTask.meta.versionId).toBe('1');
        expect(await storedStatus()).toBe('requested');

        const stored = await getTestContainer().databaseQueryFactory
            .createQuery({ resourceType: 'Task', base_version: '4_0_0' })
            .fastFindOneAsync({ query: { _uuid: getBulkImportTaskUuid(TASK_ID) } });
        let updated;
        const updateLookups = await countTaskLookupsAsync(async () => {
            updated = await writer.writeWithStoredAsync({
                requestInfo,
                task: buildTask('failed'),
                stored
            });
        });

        expect(insertLookups).toBe(0);
        expect(updateLookups).toBe(0);
        expect(updated).toMatchObject({ written: true, failure: null });
        expect(updated.savedTask.meta.versionId).toBe('2');
        expect(await storedStatus()).toBe('failed');
    });

    test('writeWithStoredAsync with a null stored Task rejects a Task that already exists and leaves the stored one unchanged', async () => {
        await createTestRequest();
        const writer = getTestContainer().importTaskWriter;
        const requestInfo = requestInfoWithScope('user/Task.write access/*.*');
        await writer.writeWithStoredAsync({ requestInfo, task: buildTask('requested'), stored: null });
        await getTestContainer().postRequestProcessor.waitTillDoneAsync({ requestId, timeoutInSeconds: 20 });

        await expect(
            writer.writeWithStoredAsync({ requestInfo, task: buildTask('in-progress'), stored: null })
        ).rejects.toBeInstanceOf(ImportTaskAlreadyExistsError);

        expect(await storedStatus()).toBe('requested');
    });

    test.each([
        { name: 'a scope for another resource type', scope: 'user/Patient.write access/*.*' },
        { name: 'a scope with no access tag grant', scope: 'user/Task.write' },
        { name: 'no scope', scope: null }
    ])('rejects the write at the scope check for $name', async ({ scope }) => {
        await createTestRequest();
        const writer = getTestContainer().importTaskWriter;

        const result = await writer.writeAsync({
            requestInfo: requestInfoWithScope(scope),
            task: buildTask('requested')
        });

        expect(result.written).toBe(false);
        expect(result.failure.stage).toBe(WRITE_FAILURE_STAGE.SCOPE);
        expect(await storedStatus()).toBeUndefined();
    });

    describe('the scope built from the Task', () => {
        test('writes a Task tagged for a tenant, and its update, with the scope built from its own tags', async () => {
            await createTestRequest();
            const writer = getTestContainer().importTaskWriter;
            const requested = buildTask('requested', 'clientx');
            const requestInfo = requestInfoWithScope(getBulkImportTaskScope(requested));

            const created = await writer.writeAsync({ requestInfo, task: requested });
            const updated = await writer.writeAsync({ requestInfo, task: buildTask('in-progress', 'clientx') });

            expect(created.written).toBe(true);
            expect(updated.written).toBe(true);
            expect(await storedStatus()).toBe('in-progress');
        });

        test('rejects the write of a Task tagged for one tenant with the scope built from another tenant\'s Task', async () => {
            await createTestRequest();
            const writer = getTestContainer().importTaskWriter;
            const requestInfo = requestInfoWithScope(getBulkImportTaskScope(buildTask('requested', 'clienty')));

            const result = await writer.writeAsync({ requestInfo, task: buildTask('requested', 'clientx') });

            expect(result.written).toBe(false);
            expect(result.failure.stage).toBe(WRITE_FAILURE_STAGE.ACCESS);
            expect(await storedStatus()).toBeUndefined();
        });
    });

    describe('audit, history and cleanup', () => {
        afterEach(() => {
            jest.restoreAllMocks();
        });

        test('audits the create and the update of the Task and writes its history', async () => {
            await createTestRequest();
            const container = getTestContainer();
            const auditSpy = jest.spyOn(container.auditLogger, 'logAuditEntryAsync');
            const requestInfo = requestInfoWithScope('user/Task.write access/*.*');

            await container.importTaskWriter.writeAsync({ requestInfo, task: buildTask('requested') });
            await container.importTaskWriter.writeAsync({ requestInfo, task: buildTask('in-progress') });

            const taskUuid = getBulkImportTaskUuid(TASK_ID);
            expect(auditSpy.mock.calls.map(([args]) => [args.resourceType, args.operation, args.ids])).toEqual([
                ['Task', 'create', [taskUuid]],
                ['Task', 'update', [taskUuid]]
            ]);
            const db = await container.mongoDatabaseManager.getClientDbAsync();
            const history = await db.collection('Task_4_0_0_History').find({ 'resource._uuid': taskUuid }).toArray();
            expect(history.map((h) => h.resource.status).sort()).toEqual(['in-progress', 'requested']);
        });

        test('audits a write the pipeline rejected as an error entry and writes nothing', async () => {
            await createTestRequest();
            const container = getTestContainer();
            const auditSpy = jest.spyOn(container.auditLogger, 'logAuditEntryAsync');
            const errorAuditSpy = jest.spyOn(container.auditLogger, 'logErrorAuditEntryAsync');

            const result = await container.importTaskWriter.writeAsync({
                requestInfo: requestInfoWithScope('user/Patient.write access/*.*'),
                task: buildTask('requested')
            });

            expect(result.written).toBe(false);
            expect(auditSpy).not.toHaveBeenCalled();
            expect(errorAuditSpy).toHaveBeenCalledTimes(1);
            expect(errorAuditSpy.mock.calls[0][0].resourceType).toBe('Task');
        });

        test('clears the request cache and leaves no post-request tasks queued for the write', async () => {
            await createTestRequest();
            const container = getTestContainer();
            const requestInfo = requestInfoWithScope('user/Task.write access/*.*');
            const clearSpy = jest.spyOn(container.requestSpecificCache, 'clearAsync');

            await container.importTaskWriter.writeAsync({ requestInfo, task: buildTask('requested') });

            expect(clearSpy).toHaveBeenCalledTimes(1);
            const { requestId } = clearSpy.mock.calls[0][0];
            expect(container.postRequestProcessor.getQueue({ requestId })).toHaveLength(0);
        });
    });
});

