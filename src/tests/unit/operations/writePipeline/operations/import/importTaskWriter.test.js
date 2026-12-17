const { describe, test, expect, beforeEach, jest } = require('@jest/globals');
const { ImportTaskWriter } = require('../../../../../../operations/writePipeline/operations/import/importTaskWriter');
const {
    ImportTaskFlushRejectedError
} = require('../../../../../../operations/writePipeline/operations/import/importTaskFlushRejectedError');
const {
    IMPORT_WRITE_PROFILE,
    IMPORT_TASK_WRITE_PROFILE
} = require('../../../../../../operations/writePipeline/operations/import/profile');
const {
    ImportTaskAlreadyExistsError
} = require('../../../../../../operations/writePipeline/operations/import/importTaskAlreadyExistsError');
const { PreconditionFailedError } = require('../../../../../../utils/httpErrors');
const { ImportResponder } = require('../../../../../../operations/writePipeline/operations/import/responder');
const { WritePipeline } = require('../../../../../../operations/writePipeline/writePipeline');
const { WriteAuditor } = require('../../../../../../operations/writePipeline/writeAuditor');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../../../../../../operations/writePipeline/writeFailure');
const { PostRequestProcessor } = require('../../../../../../utils/postRequestProcessor');
const { RequestSpecificCache } = require('../../../../../../utils/requestSpecificCache');
const { FhirRequestInfo } = require('../../../../../../utils/fhirRequestInfo');

const buildRequestInfo = () =>
    new FhirRequestInfo({
        user: 'synthetic-user',
        scope: 'user/Task.write access/*.*',
        requestId: 'request-1',
        isUser: false,
        headers: {}
    });

const buildTask = () => ({
    resourceType: 'Task',
    id: 'task-1',
    status: 'in-progress',
    meta: { versionId: '4', source: 'synthetic' }
});

describe('ImportTaskWriter', () => {
    let writePipeline;
    let importResponder;
    let writeAuditor;
    let postRequestProcessor;
    let requestSpecificCache;
    let writer;
    let processedItems;

    beforeEach(() => {
        processedItems = [];
        writePipeline = Object.create(WritePipeline.prototype);
        writePipeline.processAsync = jest.fn(async ({ items }) => {
            processedItems.push(...items);
        });
        writePipeline.executeAsync = jest.fn(async () => []);
        importResponder = Object.create(ImportResponder.prototype);
        importResponder.results = jest.fn(() => [{ resourceType: 'Task', created: false, updated: true }]);
        writeAuditor = Object.create(WriteAuditor.prototype);
        writeAuditor.auditAsync = jest.fn(async () => {});
        postRequestProcessor = Object.create(PostRequestProcessor.prototype);
        postRequestProcessor.executeAsync = jest.fn(async () => {});
        requestSpecificCache = Object.create(RequestSpecificCache.prototype);
        requestSpecificCache.clearAsync = jest.fn(async () => {});
        writer = new ImportTaskWriter({
            writePipeline,
            importResponder,
            writeAuditor,
            postRequestProcessor,
            requestSpecificCache
        });
    });

    test('looks the stored Task up with the import profile, on a copy of the Task without its version id, then flushes', async () => {
        const task = buildTask();

        const result = await writer.writeAsync({ requestInfo: buildRequestInfo(), task });

        expect(result).toEqual({ written: true, failure: null, savedTask: null });
        expect(writePipeline.processAsync).toHaveBeenCalledWith(
            expect.objectContaining({ profile: IMPORT_WRITE_PROFILE })
        );
        expect(processedItems[0].incoming.meta).toEqual({ source: 'synthetic' });
        expect(task.meta.versionId).toBe('4');
        expect(writePipeline.executeAsync).toHaveBeenCalledTimes(1);
    });

    test('audits the result, runs the post-request tasks of the request and clears its cache', async () => {
        await writer.writeAsync({ requestInfo: buildRequestInfo(), task: buildTask() });

        expect(writeAuditor.auditAsync).toHaveBeenCalledWith(
            expect.objectContaining({ results: [{ resourceType: 'Task', created: false, updated: true }] })
        );
        expect(postRequestProcessor.executeAsync).toHaveBeenCalledWith({ requestId: 'request-1' });
        expect(requestSpecificCache.clearAsync).toHaveBeenCalledWith({ requestId: 'request-1' });
    });

    test('a Task a pipeline step rejected is not flushed, is audited, and is reported with its failure', async () => {
        const failure = new WriteFailure({
            stage: WRITE_FAILURE_STAGE.SCOPE,
            subject: { resourceType: 'Task', id: 'task-1' },
            error: new Error('forbidden')
        });
        writePipeline.processAsync.mockImplementation(async ({ items }) => {
            items[0].fail({ failure });
        });

        const result = await writer.writeAsync({ requestInfo: buildRequestInfo(), task: buildTask() });

        expect(result).toEqual({ written: false, failure, savedTask: null });
        expect(writePipeline.executeAsync).not.toHaveBeenCalled();
        expect(writeAuditor.auditAsync).toHaveBeenCalledTimes(1);
        expect(requestSpecificCache.clearAsync).toHaveBeenCalledTimes(1);
    });

    test('a write the flush rejected throws after it is audited, and the request cache is still cleared', async () => {
        writePipeline.executeAsync.mockResolvedValue([
            { resourceType: 'Task', issue: { code: 'exception', diagnostics: 'duplicate key' } }
        ]);

        await expect(
            writer.writeAsync({ requestInfo: buildRequestInfo(), task: buildTask() })
        ).rejects.toThrow('Task task-1 write was rejected during flush: duplicate key');

        expect(writeAuditor.auditAsync).toHaveBeenCalledTimes(1);
        expect(requestSpecificCache.clearAsync).toHaveBeenCalledTimes(1);
    });

    test('returns the Task the pipeline built so the caller can answer with the saved Task', async () => {
        const built = { resourceType: 'Task', id: 'task-1', meta: { versionId: '1' } };
        writePipeline.processAsync.mockImplementation(async ({ items }) => {
            items[0].candidate = built;
        });

        const result = await writer.writeAsync({ requestInfo: buildRequestInfo(), task: buildTask() });

        expect(result.savedTask).toBe(built);
    });

    test.each([
        {
            name: 'a duplicate key on the unique uuid index',
            diagnostics: JSON.stringify([{ code: 11000, errmsg: 'E11000 duplicate key error' }]),
            isDuplicateKey: true
        },
        {
            name: 'any other write error',
            diagnostics: JSON.stringify([{ code: 121, errmsg: 'Document failed validation' }]),
            isDuplicateKey: false
        },
        { name: 'diagnostics that are not JSON', diagnostics: 'boom', isDuplicateKey: false }
    ])('a flush rejection for $name is a typed error that says whether it is a duplicate key', async ({
        diagnostics,
        isDuplicateKey
    }) => {
        writePipeline.executeAsync.mockResolvedValue([
            { resourceType: 'Task', issue: { code: 'exception', diagnostics } }
        ]);

        const error = await writer
            .writeAsync({ requestInfo: buildRequestInfo(), task: buildTask() })
            .catch((e) => e);

        expect(error).toBeInstanceOf(ImportTaskFlushRejectedError);
        expect(error.message).toContain('rejected during flush');
        expect(error.isDuplicateKey).toBe(isDuplicateKey);
    });

    test.each([
        { name: 'an undefined flush result', flushResult: undefined },
        { name: 'an empty flush result', flushResult: [] }
    ])('treats $name as written', async ({ flushResult }) => {
        writePipeline.executeAsync.mockResolvedValue(flushResult);

        const result = await writer.writeAsync({ requestInfo: buildRequestInfo(), task: buildTask() });

        expect(result.written).toBe(true);
    });

    test('clears the request cache when the pipeline throws', async () => {
        writePipeline.processAsync.mockRejectedValue(new Error('pipeline down'));

        await expect(
            writer.writeAsync({ requestInfo: buildRequestInfo(), task: buildTask() })
        ).rejects.toThrow('pipeline down');

        expect(requestSpecificCache.clearAsync).toHaveBeenCalledWith({ requestId: 'request-1' });
    });

    describe('writeWithStoredAsync', () => {
        test('runs the importTask profile with the supplied stored Task and no lookup of its own', async () => {
            const stored = { resourceType: 'Task', id: 'task-1', status: 'requested' };

            const result = await writer.writeWithStoredAsync({
                requestInfo: buildRequestInfo(),
                task: buildTask(),
                stored
            });

            expect(result).toEqual({ written: true, failure: null, savedTask: null });
            expect(writePipeline.processAsync).toHaveBeenCalledWith(
                expect.objectContaining({ profile: IMPORT_TASK_WRITE_PROFILE })
            );
            expect(processedItems[0].stored).toBe(stored);
            expect(writePipeline.executeAsync).toHaveBeenCalledTimes(1);
        });

        test('plans an insert when the supplied stored Task is null', async () => {
            await writer.writeWithStoredAsync({ requestInfo: buildRequestInfo(), task: buildTask(), stored: null });

            expect(processedItems[0].stored).toBeNull();
        });

        test('audits, runs the post-request tasks and clears the request cache like writeAsync', async () => {
            await writer.writeWithStoredAsync({ requestInfo: buildRequestInfo(), task: buildTask(), stored: null });

            expect(writeAuditor.auditAsync).toHaveBeenCalledTimes(1);
            expect(postRequestProcessor.executeAsync).toHaveBeenCalledWith({ requestId: 'request-1' });
            expect(requestSpecificCache.clearAsync).toHaveBeenCalledWith({ requestId: 'request-1' });
        });

        test('throws ImportTaskAlreadyExistsError when the insert is refused because the Task exists, and still clears the request cache', async () => {
            writePipeline.executeAsync.mockRejectedValue(
                new PreconditionFailedError('Version conflict: If-None-Match: * was provided but resource already exists.')
            );

            await expect(
                writer.writeWithStoredAsync({ requestInfo: buildRequestInfo(), task: buildTask(), stored: null })
            ).rejects.toBeInstanceOf(ImportTaskAlreadyExistsError);
            expect(requestSpecificCache.clearAsync).toHaveBeenCalledWith({ requestId: 'request-1' });
        });

        test('rethrows any other error of the flush as it is', async () => {
            const failure = new Error('synthetic flush failure');
            writePipeline.executeAsync.mockRejectedValue(failure);

            await expect(
                writer.writeWithStoredAsync({ requestInfo: buildRequestInfo(), task: buildTask(), stored: null })
            ).rejects.toBe(failure);
        });

        test('throws when the flush rejected the write', async () => {
            writePipeline.executeAsync.mockResolvedValue([
                { resourceType: 'Task', issue: { code: 'exception', diagnostics: 'duplicate key' } }
            ]);

            await expect(
                writer.writeWithStoredAsync({ requestInfo: buildRequestInfo(), task: buildTask(), stored: null })
            ).rejects.toBeInstanceOf(ImportTaskFlushRejectedError);
        });
    });
});
