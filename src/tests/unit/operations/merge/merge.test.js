/**
 * Unit tests for MergeOperation: the buffered request is handed to the write pipeline, and the
 * streaming request's batch commit pushes results, placeholders and audits through its stream handler.
 */
const { describe, test, expect, beforeEach, jest } = require('@jest/globals');

// Mock infrastructure
jest.mock('../../../../config', () => ({}));
jest.mock('../../../../utils/mongoDatabaseManager', () => ({}));
jest.mock('@sentry/node', () => ({ init: jest.fn(), captureException: jest.fn() }));
jest.mock('express-http-context', () => ({
    get: jest.fn().mockReturnValue(null),
    set: jest.fn()
}));
jest.mock('../../../../operations/common/logging', () => ({
    logInfo: jest.fn(),
    logDebug: jest.fn(),
    logError: jest.fn(),
    logWarn: jest.fn()
}));
jest.mock('../../../../utils/assertType', () => ({
    assertTypeEquals: jest.fn(),
    assertIsValid: jest.fn()
}));
jest.mock('../../../../utils/metrics', () => ({
    recordMergeOutcomes: jest.fn(),
    recordInboundBundleSize: jest.fn(),
    OPERATION: { MERGE: 'merge', NDJSON: 'ndjson' }
}));

const httpContext = require('express-http-context');
const { MERGE_WRITE_PROFILE } = require('../../../../operations/writePipeline/operations/merge/profile');

describe('MergeOperation', () => {
    let mergeOperation;
    let mockWritePipeline;
    let mockMergeResponder;
    let streamHandler;

    beforeEach(() => {
        jest.clearAllMocks();

        mockWritePipeline = {
            runAsync: jest.fn().mockResolvedValue([])
        };
        mockMergeResponder = {};
        streamHandler = {
            executeAsync: jest.fn().mockResolvedValue([]),
            auditAsync: jest.fn().mockResolvedValue(undefined)
        };

        const { MergeOperation } = require('../../../../operations/merge/merge');
        mergeOperation = Object.create(MergeOperation.prototype);
        mergeOperation.writePipeline = mockWritePipeline;
        mergeOperation.mergeResponder = mockMergeResponder;
    });

    describe('mergeAsync', () => {
        test('runs the request through the write pipeline with the $merge profile and responder', async () => {
            const { ParsedArgs } = require('../../../../operations/query/parsedArgs');
            const parsedArgs = Object.create(ParsedArgs.prototype);
            const requestInfo = { requestId: 'req-1' };
            const expectedResults = [{ id: 'p1', created: true }];
            mockWritePipeline.runAsync.mockResolvedValue(expectedResults);

            const result = await mergeOperation.mergeAsync({ requestInfo, parsedArgs, resourceType: 'Patient' });

            expect(result).toBe(expectedResults);
            expect(mockWritePipeline.runAsync).toHaveBeenCalledTimes(1);
            expect(mockWritePipeline.runAsync).toHaveBeenCalledWith({
                profile: MERGE_WRITE_PROFILE,
                responder: mockMergeResponder,
                requestInfo,
                parsedArgs,
                resourceType: 'Patient'
            });
        });

        test('lets a pipeline failure reach the caller', async () => {
            const { ParsedArgs } = require('../../../../operations/query/parsedArgs');
            const parsedArgs = Object.create(ParsedArgs.prototype);
            mockWritePipeline.runAsync.mockRejectedValue(new Error('pipeline failed'));

            await expect(
                mergeOperation.mergeAsync({ requestInfo: { requestId: 'req-1' }, parsedArgs, resourceType: 'Patient' })
            ).rejects.toThrow('pipeline failed');
        });
    });

    describe('insertAndLog', () => {
        test('pushes inserted results and unchanged placeholders to stream', async () => {
            const finalMergeResults = [];
            const resourcesToMerge = [
                { id: 'p1', _uuid: 'uuid-p1', _sourceAssigningAuthority: 'src', resourceType: 'Patient' },
                { id: 'p2', _uuid: 'uuid-p2', _sourceAssigningAuthority: 'src', resourceType: 'Patient' }
            ];
            const stream = { push: jest.fn() };
            streamHandler.executeAsync.mockResolvedValue([
                { _uuid: 'uuid-p1', resourceType: 'Patient', created: true, updated: false, id: 'p1' }
            ]);

            await mergeOperation.insertAndLog({
                finalMergeResults,
                resourcesToMerge,
                streamHandler,
                auditState: { auditedCount: 0 },
                stream
            });

            expect(stream.push).toHaveBeenCalledTimes(2);
            expect(finalMergeResults).toHaveLength(2);
            expect(resourcesToMerge).toHaveLength(0);
        });

        test('pushes only a placeholder when nothing was inserted', async () => {
            const finalMergeResults = [];
            const resourcesToMerge = [
                { id: 'p1', _uuid: 'uuid-p1', _sourceAssigningAuthority: 'src', resourceType: 'Patient' }
            ];
            const stream = { push: jest.fn() };

            await mergeOperation.insertAndLog({
                finalMergeResults,
                resourcesToMerge,
                streamHandler,
                auditState: { auditedCount: 0 },
                stream
            });

            expect(stream.push).toHaveBeenCalledTimes(1);
            expect(finalMergeResults).toHaveLength(1);
            expect(finalMergeResults[0].created).toBe(false);
            expect(finalMergeResults[0].updated).toBe(false);
        });

        test('sets httpContext ACCESS_LOGS_ENTRY_DATA', async () => {
            await mergeOperation.insertAndLog({
                finalMergeResults: [],
                resourcesToMerge: [],
                streamHandler,
                auditState: { auditedCount: 0 },
                stream: { push: jest.fn() }
            });

            expect(httpContext.set).toHaveBeenCalledWith(
                'access-logs-entry-data',
                expect.objectContaining({ streamingMerge: true })
            );
        });

        test('creates the access log context when the request has none yet', async () => {
            httpContext.get.mockReturnValue(null);

            await mergeOperation.insertAndLog({
                finalMergeResults: [],
                resourcesToMerge: [],
                streamHandler,
                auditState: { auditedCount: 0 },
                stream: { push: jest.fn() }
            });

            expect(httpContext.set).toHaveBeenCalledWith(
                'access-logs-entry-data',
                expect.objectContaining({ operationResult: [], streamingMerge: true })
            );
        });

        test('pushes one placeholder for resources that share a uuid', async () => {
            const finalMergeResults = [];
            const resourcesToMerge = [
                { id: 'p1', _uuid: 'uuid-same', _sourceAssigningAuthority: 'src', resourceType: 'Patient' },
                { id: 'p1', _uuid: 'uuid-same', _sourceAssigningAuthority: 'src', resourceType: 'Patient' }
            ];
            const stream = { push: jest.fn() };

            await mergeOperation.insertAndLog({
                finalMergeResults,
                resourcesToMerge,
                streamHandler,
                auditState: { auditedCount: 0 },
                stream
            });

            expect(stream.push).toHaveBeenCalledTimes(1);
            expect(finalMergeResults).toHaveLength(1);
        });
    });

    describe('auditNewResultsAsync', () => {
        test.each([
            ['no result has been audited', 0, 3, 3],
            ['some results were audited already', 2, 3, 1]
        ])('audits only the results streamed since the last audit when %s', async (_name, auditedCount, total, expectedAudited) => {
            const finalMergeResults = Array.from({ length: total }, (_, i) => ({ _uuid: `uuid-${i}` }));
            const auditState = { auditedCount };

            await mergeOperation.auditNewResultsAsync({ streamHandler, finalMergeResults, auditState });

            expect(streamHandler.auditAsync).toHaveBeenCalledTimes(1);
            expect(streamHandler.auditAsync.mock.calls[0][0].results).toHaveLength(expectedAudited);
            expect(auditState.auditedCount).toBe(total);
        });

        test('does not audit when every result was audited already', async () => {
            const finalMergeResults = [{ _uuid: 'uuid-0' }];
            const auditState = { auditedCount: 1 };

            await mergeOperation.auditNewResultsAsync({ streamHandler, finalMergeResults, auditState });

            expect(streamHandler.auditAsync).not.toHaveBeenCalled();
        });
    });
});
