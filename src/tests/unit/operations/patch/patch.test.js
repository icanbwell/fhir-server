/**
 * Unit tests for PatchOperation: the request is handed to the write pipeline with the patch
 * profile and responder.
 */
const { describe, test, expect, beforeEach, jest } = require('@jest/globals');

jest.mock('../../../../config', () => ({}));
jest.mock('../../../../utils/mongoDatabaseManager', () => ({}));
jest.mock('@sentry/node', () => ({ init: jest.fn(), captureException: jest.fn() }));
jest.mock('../../../../utils/assertType', () => ({
    assertTypeEquals: jest.fn(),
    assertIsValid: jest.fn((condition) => {
        if (!condition) {
            throw new Error('assertIsValid failed');
        }
    })
}));

const { PatchOperation } = require('../../../../operations/patch/patch');
const { PATCH_WRITE_PROFILE } = require('../../../../operations/writePipeline/operations/patch/profile');

describe('PatchOperation', () => {
    let patchOperation;
    let mockWritePipeline;
    let mockPatchResponder;
    let parsedArgs;

    beforeEach(() => {
        jest.clearAllMocks();
        mockWritePipeline = { runAsync: jest.fn().mockResolvedValue({ resourceType: 'Patient' }) };
        mockPatchResponder = {};
        patchOperation = new PatchOperation({
            writePipeline: mockWritePipeline,
            patchResponder: mockPatchResponder
        });
        parsedArgs = { base_version: '4_0_0', getRawArgs: jest.fn().mockReturnValue({}) };
    });

    describe('patchAsync', () => {
        test('runs the request through the write pipeline with the patch profile and responder', async () => {
            const requestInfo = { requestId: 'req-1', body: { resourceType: 'Patient', id: 'p1' } };
            const patched = { id: 'p1', created: false, resource_version: '2' };
            mockWritePipeline.runAsync.mockResolvedValue(patched);

            const result = await patchOperation.patchAsync({
                requestInfo,
                parsedArgs,
                resourceType: 'Patient'
            });

            expect(result).toBe(patched);
            expect(mockWritePipeline.runAsync).toHaveBeenCalledTimes(1);
            expect(mockWritePipeline.runAsync).toHaveBeenCalledWith({
                profile: PATCH_WRITE_PROFILE,
                responder: mockPatchResponder,
                requestInfo,
                parsedArgs,
                resourceType: 'Patient'
            });
        });

        test.each([
            ['requestInfo is undefined', { requestInfo: undefined, resourceType: 'Patient' }],
            ['resourceType is undefined', { requestInfo: { requestId: 'req-1' }, resourceType: undefined }]
        ])('throws when %s and does not run the pipeline', async (_name, args) => {
            await expect(patchOperation.patchAsync({ ...args, parsedArgs })).rejects.toThrow();

            expect(mockWritePipeline.runAsync).not.toHaveBeenCalled();
        });

        test('lets a pipeline failure reach the caller', async () => {
            mockWritePipeline.runAsync.mockRejectedValue(new Error('pipeline failed'));

            await expect(
                patchOperation.patchAsync({
                    requestInfo: { requestId: 'req-1' },
                    parsedArgs,
                    resourceType: 'Patient'
                })
            ).rejects.toThrow('pipeline failed');
        });
    });
});
