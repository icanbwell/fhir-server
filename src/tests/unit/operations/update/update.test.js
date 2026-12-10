/**
 * Unit tests for UpdateOperation: the request is handed to the write pipeline with the update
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

const { UpdateOperation } = require('../../../../operations/update/update');
const { UPDATE_WRITE_PROFILE } = require('../../../../operations/writePipeline/operations/update/profile');

describe('UpdateOperation', () => {
    let updateOperation;
    let mockWritePipeline;
    let mockUpdateResponder;
    let parsedArgs;

    beforeEach(() => {
        jest.clearAllMocks();
        mockWritePipeline = { runAsync: jest.fn().mockResolvedValue({ resourceType: 'Patient' }) };
        mockUpdateResponder = {};
        updateOperation = new UpdateOperation({
            writePipeline: mockWritePipeline,
            updateResponder: mockUpdateResponder
        });
        parsedArgs = { base_version: '4_0_0', getRawArgs: jest.fn().mockReturnValue({}) };
    });

    describe('updateAsync', () => {
        test('runs the request through the write pipeline with the update profile and responder', async () => {
            const requestInfo = { requestId: 'req-1', body: { resourceType: 'Patient', id: 'p1' } };
            const updated = { id: 'p1', created: false, resource_version: '2' };
            mockWritePipeline.runAsync.mockResolvedValue(updated);

            const result = await updateOperation.updateAsync({
                requestInfo,
                parsedArgs,
                resourceType: 'Patient'
            });

            expect(result).toBe(updated);
            expect(mockWritePipeline.runAsync).toHaveBeenCalledTimes(1);
            expect(mockWritePipeline.runAsync).toHaveBeenCalledWith({
                profile: UPDATE_WRITE_PROFILE,
                responder: mockUpdateResponder,
                requestInfo,
                parsedArgs,
                resourceType: 'Patient'
            });
        });

        test.each([
            ['requestInfo is undefined', { requestInfo: undefined, resourceType: 'Patient' }],
            ['resourceType is undefined', { requestInfo: { requestId: 'req-1' }, resourceType: undefined }]
        ])('throws when %s and does not run the pipeline', async (_name, args) => {
            await expect(updateOperation.updateAsync({ ...args, parsedArgs })).rejects.toThrow();

            expect(mockWritePipeline.runAsync).not.toHaveBeenCalled();
        });

        test('lets a pipeline failure reach the caller', async () => {
            mockWritePipeline.runAsync.mockRejectedValue(new Error('pipeline failed'));

            await expect(
                updateOperation.updateAsync({
                    requestInfo: { requestId: 'req-1' },
                    parsedArgs,
                    resourceType: 'Patient'
                })
            ).rejects.toThrow('pipeline failed');
        });
    });
});
