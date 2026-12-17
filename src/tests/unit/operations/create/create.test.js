/**
 * Unit tests for CreateOperation: the request is handed to the write pipeline with the create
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

const { CreateOperation } = require('../../../../operations/create/create');
const { CREATE_WRITE_PROFILE } = require('../../../../operations/writePipeline/operations/create/profile');

describe('CreateOperation', () => {
    let createOperation;
    let mockWritePipeline;
    let mockCreateResponder;
    let parsedArgs;

    beforeEach(() => {
        jest.clearAllMocks();
        mockWritePipeline = { runAsync: jest.fn().mockResolvedValue({ resourceType: 'Patient' }) };
        mockCreateResponder = {};
        createOperation = new CreateOperation({
            writePipeline: mockWritePipeline,
            createResponder: mockCreateResponder
        });
        parsedArgs = { base_version: '4_0_0', getRawArgs: jest.fn().mockReturnValue({}) };
    });

    describe('createAsync', () => {
        test('runs the request through the write pipeline with the create profile and responder', async () => {
            const requestInfo = { requestId: 'req-1', body: { resourceType: 'Patient' } };
            const created = { resourceType: 'Patient', id: 'p1' };
            mockWritePipeline.runAsync.mockResolvedValue(created);

            const result = await createOperation.createAsync({
                requestInfo,
                parsedArgs,
                path: '/Patient',
                resourceType: 'Patient'
            });

            expect(result).toBe(created);
            expect(mockWritePipeline.runAsync).toHaveBeenCalledTimes(1);
            expect(mockWritePipeline.runAsync).toHaveBeenCalledWith({
                profile: CREATE_WRITE_PROFILE,
                responder: mockCreateResponder,
                requestInfo,
                parsedArgs,
                resourceType: 'Patient'
            });
        });

        test.each([
            ['requestInfo is undefined', { requestInfo: undefined, resourceType: 'Patient' }],
            ['resourceType is undefined', { requestInfo: { requestId: 'req-1' }, resourceType: undefined }]
        ])('throws when %s and does not run the pipeline', async (_name, args) => {
            await expect(
                createOperation.createAsync({ ...args, parsedArgs, path: '/Patient' })
            ).rejects.toThrow();

            expect(mockWritePipeline.runAsync).not.toHaveBeenCalled();
        });

        test('lets a pipeline failure reach the caller', async () => {
            mockWritePipeline.runAsync.mockRejectedValue(new Error('pipeline failed'));

            await expect(
                createOperation.createAsync({
                    requestInfo: { requestId: 'req-1' },
                    parsedArgs,
                    path: '/Patient',
                    resourceType: 'Patient'
                })
            ).rejects.toThrow('pipeline failed');
        });
    });
});
