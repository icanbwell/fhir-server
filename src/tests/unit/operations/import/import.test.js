const { ReadPreference } = require('mongodb');
const { generateUUIDv5 } = require('../../../../utils/uid.util');
const { describe, test, expect, beforeEach, jest } = require('@jest/globals');

jest.mock('../../../../operations/common/logging', () => {
    const { jest: j } = require('@jest/globals');
    return {
        logInfo: j.fn(),
        logError: j.fn(),
        logDebug: j.fn()
    };
});

const { logError } = require('../../../../operations/common/logging');
const { ImportOperation } = require('../../../../operations/import/import');
const { ScopesManager } = require('../../../../operations/security/scopesManager');
const { ScopesValidator } = require('../../../../operations/security/scopesValidator');
const { FhirLoggingManager } = require('../../../../operations/common/fhirLoggingManager');
const { PostRequestProcessor } = require('../../../../utils/postRequestProcessor');
const { AuditLogger } = require('../../../../utils/auditLogger');
const { ConfigManager } = require('../../../../utils/configManager');
const { SecurityTagManager } = require('../../../../operations/common/securityTagManager');
const { DatabaseQueryFactory } = require('../../../../dataLayer/databaseQueryFactory');
const { KafkaClientV2 } = require('../../../../utils/kafkaClientV2');
const { ImportTaskWriter } = require('../../../../operations/writePipeline/operations/import/importTaskWriter');
const {
    ImportTaskFlushRejectedError
} = require('../../../../operations/writePipeline/operations/import/importTaskFlushRejectedError');
const {
    ImportTaskAlreadyExistsError
} = require('../../../../operations/writePipeline/operations/import/importTaskAlreadyExistsError');
const { BadRequestError } = require('../../../../utils/httpErrors');
const { BulkImportTaskStateMachine } = require('../../../../operations/asyncJobs/bulkImport/bulkImportTaskStateMachine');
const { FhirRequestInfo } = require('../../../../utils/fhirRequestInfo');
const BaseSerializer = require('../../../../fhir/writeSerializers/4_0_0/customSerializers/baseSerializer');
const { SecurityTagSystem } = require('../../../../utils/securityTagSystem');
const { BULK_IMPORT_TASK } = require('../../../../constants');

BaseSerializer.setConfigManager({ preSaveCodingIdUpdateResources: ['Task'] });

function createMockInstance(ClassType) {
    return Object.create(ClassType.prototype);
}

describe('ImportOperation - null safety and error handling', () => {
    let importOp;
    let mocks;

    beforeEach(() => {
        mocks = {
            scopesManager: createMockInstance(ScopesManager),
            scopesValidator: createMockInstance(ScopesValidator),
            fhirLoggingManager: createMockInstance(FhirLoggingManager),
            postRequestProcessor: createMockInstance(PostRequestProcessor),
            auditLogger: createMockInstance(AuditLogger),
            configManager: createMockInstance(ConfigManager),
            securityTagManager: createMockInstance(SecurityTagManager),
            databaseQueryFactory: createMockInstance(DatabaseQueryFactory),
            importTaskWriter: createMockInstance(ImportTaskWriter),
            bulkImportTaskStateMachine: createMockInstance(BulkImportTaskStateMachine),
            kafkaClientV2: createMockInstance(KafkaClientV2)
        };

        // ConfigManager uses getters
        Object.defineProperty(mocks.configManager, 'bulkImportMaxFilesPerRequest', {
            get: () => 100,
            configurable: true
        });
        Object.defineProperty(mocks.configManager, 'bulkImportAllowedS3Buckets', {
            get: () => ['my-bucket'],
            configurable: true
        });
        Object.defineProperty(mocks.configManager, 'kafkaV2EnableEvents', {
            get: () => false,
            configurable: true
        });
        Object.defineProperty(mocks.configManager, 'kafkaBulkImportTaskCreatedTopic', {
            get: () => 'test-topic',
            configurable: true
        });

        mocks.scopesManager.hasPatientScope = jest.fn().mockReturnValue(false);
        mocks.scopesValidator.isScopesValidAsync = jest.fn().mockResolvedValue(undefined);
        mocks.fhirLoggingManager.logOperationSuccessAsync = jest.fn().mockResolvedValue(undefined);
        mocks.fhirLoggingManager.logOperationFailureAsync = jest.fn().mockResolvedValue(undefined);
        mocks.postRequestProcessor.add = jest.fn();
        mocks.securityTagManager.getSecurityTagsFromScope = jest.fn().mockReturnValue(['bwell']);
        mocks.importTaskWriter.writeWithStoredAsync = jest.fn(async ({ task }) => ({
            written: true,
            failure: null,
            savedTask: { ...task, _uuid: 'uuid-1', _id: 'mongo-object-id', meta: { ...task.meta, versionId: '1' } }
        }));
        mocks.bulkImportTaskStateMachine.buildOrchestratorRequestInfo = jest.fn().mockReturnValue({
            requestId: 'orchestrator-request',
            scope: 'user/Task.write access/*.*'
        });

        importOp = new ImportOperation(mocks);
    });

    // ========== parseParametersResource ==========
    describe('parseParametersResource - null/invalid body', () => {
        test('throws BadRequestError when body is null', () => {
            expect(() => importOp.parseParametersResource(null)).toThrow(/must be a FHIR Parameters resource/);
        });

        test('throws BadRequestError when body is undefined', () => {
            expect(() => importOp.parseParametersResource(undefined)).toThrow(/must be a FHIR Parameters resource/);
        });

        test('throws BadRequestError when resourceType is not Parameters', () => {
            expect(() => importOp.parseParametersResource({
                resourceType: 'Patient',
                parameter: []
            })).toThrow(/must be a FHIR Parameters resource/);
        });

        test('throws BadRequestError when parameter is not an array', () => {
            expect(() => importOp.parseParametersResource({
                resourceType: 'Parameters',
                parameter: 'not-an-array'
            })).toThrow(/must be a FHIR Parameters resource/);
        });

        test('throws BadRequestError when id is empty string', () => {
            expect(() => importOp.parseParametersResource({
                resourceType: 'Parameters',
                id: '   ',
                parameter: [{ name: 'input', valueUri: 's3://bucket/key' }]
            })).toThrow(/Parameters.id is required/);
        });

        test('throws BadRequestError when id is null', () => {
            expect(() => importOp.parseParametersResource({
                resourceType: 'Parameters',
                id: null,
                parameter: [{ name: 'input', valueUri: 's3://bucket/key' }]
            })).toThrow(/Parameters.id is required/);
        });

        test('throws BadRequestError when no input parameters exist', () => {
            expect(() => importOp.parseParametersResource({
                resourceType: 'Parameters',
                id: 'job-1',
                parameter: [{ name: 'other', valueUri: 's3://bucket/key' }]
            })).toThrow(/At least one input parameter/);
        });

        test('throws BadRequestError when input parameter has no valueUri', () => {
            expect(() => importOp.parseParametersResource({
                resourceType: 'Parameters',
                id: 'job-1',
                parameter: [{ name: 'input' }] // no valueUri
            })).toThrow(/must have a valueUri/);
        });

        test('throws BadRequestError when too many input files', () => {
            Object.defineProperty(mocks.configManager, 'bulkImportMaxFilesPerRequest', {
                get: () => 2,
                configurable: true
            });
            // Re-create importOp to pick up the new getter
            importOp = new ImportOperation(mocks);

            const params = {
                resourceType: 'Parameters',
                id: 'job-1',
                parameter: [
                    { name: 'input', valueUri: 's3://my-bucket/file1.ndjson' },
                    { name: 'input', valueUri: 's3://my-bucket/file2.ndjson' },
                    { name: 'input', valueUri: 's3://my-bucket/file3.ndjson' }
                ]
            };
            expect(() => importOp.parseParametersResource(params)).toThrow(/Too many input files/);
        });

        test('successfully parses valid Parameters resource', () => {
            const result = importOp.parseParametersResource({
                resourceType: 'Parameters',
                id: 'job-1',
                parameter: [
                    { name: 'input', valueUri: 's3://my-bucket/file1.ndjson' }
                ]
            });
            expect(result.id).toBe('job-1');
            expect(result.inputs).toHaveLength(1);
            expect(result.inputs[0].url).toBe('s3://my-bucket/file1.ndjson');
        });
    });

    // ========== validateS3Inputs ==========
    describe('validateS3Inputs - bucket allow-list and URI validation', () => {
        test('throws when allowedBuckets is empty (fail-closed)', () => {
            Object.defineProperty(mocks.configManager, 'bulkImportAllowedS3Buckets', {
                get: () => [],
                configurable: true
            });
            importOp = new ImportOperation(mocks);

            expect(() => importOp.validateS3Inputs([
                { url: 's3://any-bucket/file.ndjson' }
            ])).toThrow(/bucket allow-list is not configured/);
        });

        test('throws for invalid S3 URI format', () => {
            expect(() => importOp.validateS3Inputs([
                { url: 'https://my-bucket.s3.amazonaws.com/file.ndjson' }
            ])).toThrow(/Invalid S3 URI/);
        });

        test('throws for s3 URI without key', () => {
            expect(() => importOp.validateS3Inputs([
                { url: 's3://my-bucket/' }
            ])).toThrow(/Invalid S3 URI/);
        });

        test('throws for bucket not in allow-list', () => {
            expect(() => importOp.validateS3Inputs([
                { url: 's3://unauthorized-bucket/file.ndjson' }
            ])).toThrow(/not in the allowed bucket list/);
        });

        test('passes for valid bucket in allow-list', () => {
            expect(() => importOp.validateS3Inputs([
                { url: 's3://my-bucket/path/to/file.ndjson' }
            ])).not.toThrow();
        });
    });

    // ========== importAsync - scope validation ==========
    describe('importAsync - patient scope rejection', () => {
        test('throws ForbiddenError when patient scope is present', async () => {
            mocks.scopesManager.hasPatientScope.mockReturnValue(true);

            const requestInfo = {
                requestId: 'req-1',
                scope: 'patient/Patient.read',
                user: 'patient-user'
            };

            await expect(
                importOp.importAsync({
                    requestInfo,
                    args: {
                        base_version: '4_0_0',
                        resource: {
                            resourceType: 'Parameters',
                            id: 'job-1',
                            parameter: [{ name: 'input', valueUri: 's3://my-bucket/file.ndjson' }]
                        }
                    }
                })
            ).rejects.toThrow(/patient scopes/);

            expect(mocks.fhirLoggingManager.logOperationFailureAsync).toHaveBeenCalled();
        });
    });

    // ========== importAsync - null requestInfo ==========
    describe('importAsync - missing requestInfo fields', () => {
        test('throws assertion error when requestId is null', async () => {
            const requestInfo = {
                requestId: null,
                scope: 'user/*.*',
                user: 'admin'
            };

            await expect(
                importOp.importAsync({
                    requestInfo,
                    args: {
                        base_version: '4_0_0',
                        resource: {
                            resourceType: 'Parameters',
                            id: 'job-1',
                            parameter: [{ name: 'input', valueUri: 's3://my-bucket/file.ndjson' }]
                        }
                    }
                })
            ).rejects.toThrow(/requestId is null/);
        });
    });

    describe('parseParametersResource - id the Task cannot carry', () => {
        test('rejects an id that contains a pipe with a 400 before any Task is built', () => {
            const body = {
                resourceType: 'Parameters',
                id: 'job|1',
                parameter: [{ name: 'input', valueUri: 's3://my-bucket/a.ndjson' }]
            };

            expect(() => importOp.parseParametersResource(body)).toThrow(
                expect.objectContaining({ statusCode: 400, message: 'Parameters.id must not contain "|"' })
            );
        });
    });

    // ========== markTaskFailedAsync ==========
    describe('markTaskFailedAsync', () => {
        test('returns gracefully when the Task does not exist and writes nothing', async () => {
            const fastFindOneAsync = jest.fn().mockResolvedValue(null);
            mocks.databaseQueryFactory.createQuery = jest.fn().mockReturnValue({ fastFindOneAsync });

            await expect(importOp.markTaskFailedAsync('nonexistent', 'reason')).resolves.toBeUndefined();

            expect(mocks.importTaskWriter.writeWithStoredAsync).not.toHaveBeenCalled();
        });

        test('reads the Task by uuid from the primary, and writes it as failed against the Task it read', async () => {
            const before = new Date('2020-01-01T00:00:00.000Z');
            const loaded = {
                resourceType: 'Task',
                id: 'job-1',
                status: 'requested',
                meta: { lastUpdated: before },
                _uuid: 'uuid-1'
            };
            const fastFindOneAsync = jest.fn().mockResolvedValue(loaded);
            mocks.databaseQueryFactory.createQuery = jest.fn().mockReturnValue({ fastFindOneAsync });

            await importOp.markTaskFailedAsync('job-1', 'kafka down');

            expect(fastFindOneAsync).toHaveBeenCalledTimes(1);
            expect(fastFindOneAsync).toHaveBeenCalledWith({
                query: { _uuid: generateUUIDv5('job-1|bwell') },
                options: { readPreference: ReadPreference.PRIMARY }
            });
            expect(mocks.importTaskWriter.writeWithStoredAsync).toHaveBeenCalledTimes(1);
            const { task, stored } = mocks.importTaskWriter.writeWithStoredAsync.mock.calls[0][0];
            expect(task).toMatchObject({
                id: 'job-1',
                status: 'failed',
                statusReason: { text: 'kafka down' },
                _uuid: 'uuid-1'
            });
            expect(task.meta.lastUpdated.getTime()).toBeGreaterThan(before.getTime());
            expect(stored).toBe(loaded);
            expect(loaded.status).toBe('requested');
            expect(loaded.statusReason).toBeUndefined();
            expect(loaded.meta.lastUpdated).toBe(before);
        });

        test('logs the stage and the reason when the pipeline rejects the failed-status write, and does not throw', async () => {
            const loaded = { resourceType: 'Task', id: 'job-1', status: 'requested', meta: {}, _uuid: 'uuid-1' };
            mocks.databaseQueryFactory.createQuery = jest.fn().mockReturnValue({
                fastFindOneAsync: jest.fn().mockResolvedValue(loaded)
            });
            mocks.importTaskWriter.writeWithStoredAsync.mockResolvedValue({
                written: false,
                failure: { stage: 'access', operationOutcome: { issue: [{ diagnostics: 'synthetic access refusal' }] } },
                savedTask: null
            });

            await expect(importOp.markTaskFailedAsync('job-1', 'kafka down')).resolves.toBeUndefined();

            expect(logError).toHaveBeenCalledWith(
                'The failed status of the import Task was rejected by the write pipeline',
                { taskId: 'job-1', stage: 'access', error: 'synthetic access refusal' }
            );
        });

        test('writes with the scope built from the Task it read', async () => {
            const loaded = { resourceType: 'Task', id: 'job-1', status: 'requested', meta: {}, _uuid: 'uuid-1' };
            mocks.databaseQueryFactory.createQuery = jest.fn().mockReturnValue({
                fastFindOneAsync: jest.fn().mockResolvedValue(loaded)
            });

            await importOp.markTaskFailedAsync('job-1', 'kafka down');

            expect(mocks.bulkImportTaskStateMachine.buildOrchestratorRequestInfo).toHaveBeenCalledWith(loaded);
            expect(mocks.importTaskWriter.writeWithStoredAsync.mock.calls[0][0].requestInfo).toEqual({
                requestId: 'orchestrator-request',
                scope: 'user/Task.write access/*.*'
            });
        });
    });

    // ========== importAsync - the Task handed to the Task writer ==========
    describe('importAsync - Task handed to the Task writer', () => {
        const requestInfo = {
            requestId: 'req-1',
            scope: 'user/*.*',
            user: 'admin',
            alternateUserId: 'admin-alt-id',
            isUser: true,
            headers: {}
        };
        const args = {
            base_version: '4_0_0',
            resource: {
                resourceType: 'Parameters',
                id: 'job-doc',
                parameter: [
                    { name: 'input', valueUri: 's3://my-bucket/a.ndjson' },
                    { name: 'input', valueUri: 's3://my-bucket/b.ndjson' }
                ]
            }
        };

        beforeEach(() => {
            mocks.databaseQueryFactory.createQuery = jest.fn().mockReturnValue({
                fastFindOneAsync: jest.fn().mockResolvedValue(null)
            });
        });

        test('hands the writer a plain Task owned by the bwell tenant with the bulk-import code and inputs', async () => {
            await importOp.importAsync({ requestInfo, args });

            expect(mocks.importTaskWriter.writeWithStoredAsync).toHaveBeenCalledTimes(1);
            const { task, stored } = mocks.importTaskWriter.writeWithStoredAsync.mock.calls[0][0];
            expect(stored).toBeNull();
            expect(Object.getPrototypeOf(task)).toBe(Object.prototype);
            expect(task).toMatchObject({
                resourceType: 'Task',
                id: 'job-doc',
                status: 'requested',
                intent: 'order',
                input: [
                    { type: { text: 'url' }, valueUri: 's3://my-bucket/a.ndjson' },
                    { type: { text: 'url' }, valueUri: 's3://my-bucket/b.ndjson' }
                ]
            });
            expect(task.code.coding).toEqual([
                expect.objectContaining({
                    system: BULK_IMPORT_TASK.TYPE_SYSTEM,
                    code: BULK_IMPORT_TASK.TYPE_CODE
                })
            ]);
            expect(task.meta.security.map((c) => [c.system, c.code])).toEqual([
                [SecurityTagSystem.owner, 'bwell'],
                [SecurityTagSystem.sourceAssigningAuthority, 'bwell'],
                [SecurityTagSystem.access, 'bwell']
            ]);
            expect(task.meta.source).toBe('bwell');
            expect(task.authoredOn).toBeInstanceOf(Date);
        });

        test('writes as the caller, with a request id of its own and a scope built from the Task\'s tags', async () => {
            await importOp.importAsync({ requestInfo, args });

            const { requestInfo: writeRequestInfo } = mocks.importTaskWriter.writeWithStoredAsync.mock.calls[0][0];
            expect(writeRequestInfo).toBeInstanceOf(FhirRequestInfo);
            expect(writeRequestInfo.requestId).not.toBe('req-1');
            expect(writeRequestInfo.user).toBe('admin');
            expect(writeRequestInfo.alternateUserId).toBe('admin-alt-id');
            expect(writeRequestInfo.isUser).toBe(true);
            expect(writeRequestInfo.scope).toBe('user/Task.write access/bwell.*');
        });

        test('the scope of the write never comes from the caller\'s own scope', async () => {
            await importOp.importAsync({
                requestInfo: { ...requestInfo, scope: 'user/*.* access/*.*' },
                args
            });

            const { requestInfo: writeRequestInfo } = mocks.importTaskWriter.writeWithStoredAsync.mock.calls[0][0];
            expect(writeRequestInfo.scope).not.toContain('*.*');
        });

        test('responds with the saved Task without internal fields and serializes dates as ISO strings', async () => {
            const response = await importOp.importAsync({ requestInfo, args });

            expect(response).toMatchObject({
                resourceType: 'Task',
                id: 'job-doc',
                status: 'requested',
                meta: expect.objectContaining({ versionId: '1', source: 'bwell' })
            });
            expect(response).not.toHaveProperty('_id');
            expect(response).not.toHaveProperty('_uuid');
            const wire = JSON.parse(JSON.stringify(response));
            expect(wire.authoredOn).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
        });

        test('rejects a duplicate id raised by the unique _uuid index as a BadRequest', async () => {
            mocks.importTaskWriter.writeWithStoredAsync.mockRejectedValue(
                new ImportTaskFlushRejectedError({
                    taskId: 'job-doc',
                    issue: { code: 'exception', diagnostics: JSON.stringify([{ code: 11000 }]) }
                })
            );

            await expect(importOp.importAsync({ requestInfo, args })).rejects.toThrow(
                'An import Task with id "job-doc" already exists'
            );
        });

        test('rejects an id that already has a Task as a BadRequest without writing', async () => {
            mocks.databaseQueryFactory.createQuery = jest.fn().mockReturnValue({
                fastFindOneAsync: jest.fn().mockResolvedValue({ _uuid: 'uuid-1' })
            });

            await expect(importOp.importAsync({ requestInfo, args })).rejects.toThrow(
                'An import Task with id "job-doc" already exists'
            );
            expect(mocks.importTaskWriter.writeWithStoredAsync).not.toHaveBeenCalled();
        });

        test('does not report another flush failure as a duplicate id', async () => {
            const failure = new ImportTaskFlushRejectedError({
                taskId: 'job-doc',
                issue: { code: 'exception', diagnostics: JSON.stringify([{ code: 121 }]) }
            });
            mocks.importTaskWriter.writeWithStoredAsync.mockRejectedValue(failure);

            await expect(importOp.importAsync({ requestInfo, args })).rejects.toBe(failure);
        });

        test('fails the request, naming the stage only, when a pipeline step rejects the Task', async () => {
            mocks.importTaskWriter.writeWithStoredAsync.mockResolvedValue({
                written: false,
                failure: { stage: 'access', error: new Error('contains details') },
                savedTask: null
            });

            await expect(importOp.importAsync({ requestInfo, args })).rejects.toThrow(
                'The import Task was rejected by the write pipeline at the access stage'
            );
        });

        test.each([
            {
                name: 'an identity failure carrying an error',
                failure: { stage: 'identity', error: new Error('Pipe | is not allowed in id field') },
                message: 'Pipe | is not allowed in id field'
            },
            {
                name: 'a schema failure carrying an operation outcome',
                failure: {
                    stage: 'incomingSchema',
                    operationOutcome: { issue: [{ diagnostics: 'Task.input[0].valueUri must not contain whitespace' }] }
                },
                message: 'Task.input[0].valueUri must not contain whitespace'
            }
        ])('answers 400 with the reason when a pipeline step rejects the request input: $name', async ({ failure, message }) => {
            mocks.importTaskWriter.writeWithStoredAsync.mockResolvedValue({ written: false, failure, savedTask: null });

            await expect(importOp.importAsync({ requestInfo, args })).rejects.toMatchObject({
                statusCode: 400,
                message: expect.stringContaining(message)
            });
        });

        test('answers 400 when the Task already exists, whichever way the database refused the duplicate', async () => {
            mocks.importTaskWriter.writeWithStoredAsync.mockRejectedValue(
                new ImportTaskAlreadyExistsError({ taskId: 'job-doc' })
            );

            await expect(importOp.importAsync({ requestInfo, args })).rejects.toMatchObject({
                statusCode: 400,
                message: 'An import Task with id "job-doc" already exists'
            });
        });
    });

    // ========== importAsync - Kafka failure after Task creation ==========
    describe('importAsync - Kafka publish failure after Task commit', () => {
        test('marks the Task as failed when the Kafka publish throws', async () => {
            Object.defineProperty(mocks.configManager, 'kafkaV2EnableEvents', {
                get: () => true,
                configurable: true
            });
            importOp = new ImportOperation(mocks);
            const loaded = { resourceType: 'Task', id: 'job-kafka-fail', status: 'requested', meta: {} };
            const fastFindOneAsync = jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(loaded);
            mocks.databaseQueryFactory.createQuery = jest.fn().mockReturnValue({ fastFindOneAsync });
            mocks.kafkaClientV2.sendCloudEventMessageAsync = jest.fn().mockRejectedValue(
                new Error('Kafka connection timeout')
            );

            await expect(
                importOp.importAsync({
                    requestInfo: { requestId: 'req-1', scope: 'user/*.*', user: 'admin', headers: {} },
                    args: {
                        base_version: '4_0_0',
                        resource: {
                            resourceType: 'Parameters',
                            id: 'job-kafka-fail',
                            parameter: [{ name: 'input', valueUri: 's3://my-bucket/file.ndjson' }]
                        }
                    }
                })
            ).rejects.toThrow('Kafka connection timeout');

            const failedWrite = mocks.importTaskWriter.writeWithStoredAsync.mock.calls[1][0];
            expect(failedWrite.task).toMatchObject({
                id: 'job-kafka-fail',
                status: 'failed',
                statusReason: { text: 'Kafka connection timeout' }
            });
            expect(failedWrite.stored).toBe(loaded);
        });
    });

    // ========== importAsync - TaskCreated event carries requester identity ==========
    describe('importAsync - TaskCreated event identity fields', () => {
        test('publishes alternateUserId/isUser/remoteIpAddress from requestInfo on the TaskCreated event', async () => {
            Object.defineProperty(mocks.configManager, 'kafkaV2EnableEvents', {
                get: () => true,
                configurable: true
            });
            importOp = new ImportOperation(mocks);
            mocks.databaseQueryFactory.createQuery = jest.fn().mockReturnValue({
                fastFindOneAsync: jest.fn().mockResolvedValue(null)
            });
            mocks.kafkaClientV2.sendCloudEventMessageAsync = jest.fn().mockResolvedValue(undefined);

            const requestInfo = {
                requestId: 'req-1',
                scope: 'user/*.*',
                user: 'admin',
                alternateUserId: 'admin-alt-id',
                isUser: true,
                remoteIpAddress: '203.0.113.5',
                headers: {}
            };

            await importOp.importAsync({
                requestInfo,
                args: {
                    base_version: '4_0_0',
                    resource: {
                        resourceType: 'Parameters',
                        id: 'job-identity',
                        parameter: [{ name: 'input', valueUri: 's3://my-bucket/file.ndjson' }]
                    }
                }
            });

            expect(mocks.kafkaClientV2.sendCloudEventMessageAsync).toHaveBeenCalledTimes(1);
            const publishedMessage = mocks.kafkaClientV2.sendCloudEventMessageAsync.mock.calls[0][0].messages[0];
            const publishedEvent = JSON.parse(publishedMessage.value);
            expect(publishedEvent.data.alternateUserId).toBe('admin-alt-id');
            expect(publishedEvent.data.isUser).toBe(true);
            expect(publishedEvent.data.remoteIpAddress).toBe('203.0.113.5');
        });
    });
});
