const moment = require('moment-timezone');
const deepcopy = require('deepcopy');
const { FhirResourceWriteNormalizeSerializer } = require('../../fhir/fhirResourceWriteNormalizeSerializer');
const { AuditLogger } = require('../../utils/auditLogger');
const { BadRequestError, ForbiddenError } = require('../../utils/httpErrors');
const { ConfigManager } = require('../../utils/configManager');
const { KafkaClientV2 } = require('../../utils/kafkaClientV2');
const { DatabaseQueryFactory } = require('../../dataLayer/databaseQueryFactory');
const { FhirLoggingManager } = require('../common/fhirLoggingManager');
const { FhirRequestInfo } = require('../../utils/fhirRequestInfo');
const { PostRequestProcessor } = require('../../utils/postRequestProcessor');
const { ScopesManager } = require('../security/scopesManager');
const { ScopesValidator } = require('../security/scopesValidator');
const { SecurityTagManager } = require('../common/securityTagManager');
const { SecurityTagSystem } = require('../../utils/securityTagSystem');
const { BWELL_PERSON_SOURCE_ASSIGNING_AUTHORITY, CLOUD_EVENT, BULK_IMPORT_TASK } = require('../../constants');
const { ReadPreference } = require('mongodb');
const { assertIsValid, assertTypeEquals } = require('../../utils/assertType');
const { generateUUID } = require('../../utils/uid.util');
const { getBulkImportTaskUuid } = require('../asyncJobs/bulkImport/bulkImportTaskUuid');
const { getBulkImportTaskScope } = require('../asyncJobs/bulkImport/bulkImportTaskScope');
const { BulkImportTaskStateMachine } = require('../asyncJobs/bulkImport/bulkImportTaskStateMachine');
const { ImportTaskWriter } = require('../writePipeline/operations/import/importTaskWriter');
const {
    ImportTaskAlreadyExistsError
} = require('../writePipeline/operations/import/importTaskAlreadyExistsError');
const {
    ImportTaskFlushRejectedError
} = require('../writePipeline/operations/import/importTaskFlushRejectedError');
const { logInfo, logError } = require('../common/logging');
const { WRITE_FAILURE_STAGE } = require('../writePipeline/writeFailure');

const CLIENT_INPUT_FAILURE_STAGES = new Set([
    WRITE_FAILURE_STAGE.STRUCTURE,
    WRITE_FAILURE_STAGE.SIZE,
    WRITE_FAILURE_STAGE.IDENTITY,
    WRITE_FAILURE_STAGE.INCOMING_SCHEMA,
    WRITE_FAILURE_STAGE.INCOMING_META
]);

/**
 * Returns the reason a pipeline step rejected a Task: the diagnostics of its operation outcome
 * issues, or the message of its error.
 * @param {Object|null|undefined} failure
 * @returns {string}
 */
const describeFailure = (failure) => {
    const diagnostics = (failure?.operationOutcome?.issue ?? [])
        .map((issue) => issue.diagnostics ?? issue.details?.text)
        .filter(Boolean);
    return diagnostics.length > 0 ? diagnostics.join('; ') : String(failure?.error?.message ?? '');
};

class ImportOperation {
    /**
     * @typedef {Object} ConstructorParams
     * @property {ScopesManager} scopesManager
     * @property {FhirLoggingManager} fhirLoggingManager
     * @property {PostRequestProcessor} postRequestProcessor
     * @property {AuditLogger} auditLogger
     * @property {ConfigManager} configManager
     * @property {SecurityTagManager} securityTagManager
     * @property {DatabaseQueryFactory} databaseQueryFactory
     * @property {ImportTaskWriter} importTaskWriter
     * @property {BulkImportTaskStateMachine} bulkImportTaskStateMachine
     * @property {KafkaClientV2} kafkaClientV2
     *
     * @param {ConstructorParams}
     */
    constructor({
        scopesManager,
        scopesValidator,
        fhirLoggingManager,
        postRequestProcessor,
        auditLogger,
        configManager,
        securityTagManager,
        databaseQueryFactory,
        importTaskWriter,
        bulkImportTaskStateMachine,
        kafkaClientV2
    }) {
        this.scopesManager = scopesManager;
        assertTypeEquals(scopesManager, ScopesManager);

        this.scopesValidator = scopesValidator;
        assertTypeEquals(scopesValidator, ScopesValidator);

        this.fhirLoggingManager = fhirLoggingManager;
        assertTypeEquals(fhirLoggingManager, FhirLoggingManager);

        this.postRequestProcessor = postRequestProcessor;
        assertTypeEquals(postRequestProcessor, PostRequestProcessor);

        this.auditLogger = auditLogger;
        assertTypeEquals(auditLogger, AuditLogger);

        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        this.securityTagManager = securityTagManager;
        assertTypeEquals(securityTagManager, SecurityTagManager);

        this.databaseQueryFactory = databaseQueryFactory;
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);

        this.importTaskWriter = importTaskWriter;
        assertTypeEquals(importTaskWriter, ImportTaskWriter);

        this.bulkImportTaskStateMachine = bulkImportTaskStateMachine;
        assertTypeEquals(bulkImportTaskStateMachine, BulkImportTaskStateMachine);

        this.kafkaClientV2 = kafkaClientV2;
        assertTypeEquals(kafkaClientV2, KafkaClientV2);
    }

    /**
     * Parses and validates FHIR Parameters resource for $import
     * @param {Object} body
     * @returns {{ id: string, inputs: Array<{ url: string }> }}
     */
    parseParametersResource(body) {
        if (!body || body.resourceType !== 'Parameters' || !Array.isArray(body.parameter)) {
            throw new BadRequestError(new Error(
                'Request body must be a FHIR Parameters resource with a parameter array'
            ));
        }

        if (!body.id || !body.id.trim()) {
            throw new BadRequestError(new Error(
                'Parameters.id is required and must be a non-empty string'
            ));
        }

        if (body.id.includes('|')) {
            throw new BadRequestError(new Error('Parameters.id must not contain "|"'));
        }

        const inputParams = body.parameter.filter((p) => p.name === 'input');
        if (!inputParams.length) {
            throw new BadRequestError(new Error('At least one input parameter is required'));
        }

        const maxFiles = this.configManager.bulkImportMaxFilesPerRequest;
        if (inputParams.length > maxFiles) {
            throw new BadRequestError(new Error(
                `Too many input files: ${inputParams.length} exceeds maximum of ${maxFiles}`
            ));
        }

        const inputs = inputParams.map((inputParam, index) => {
            if (!inputParam.valueUri) {
                throw new BadRequestError(new Error(
                    `input parameter at index ${index} must have a valueUri`
                ));
            }

            return {
                url: inputParam.valueUri
            };
        });

        return {
            id: body.id.trim(),
            inputs
        };
    }

    /**
     * Validates S3 URIs and bucket allow-list. Fail-closed: an empty allow-list
     * rejects all requests so that a forgotten BULK_IMPORT_ALLOWED_S3_BUCKETS env
     * var cannot silently downgrade to "any bucket accepted."
     * @param {Array<{ type?: string, url: string }>} inputs
     */
    validateS3Inputs(inputs) {
        const allowedBuckets = this.configManager.bulkImportAllowedS3Buckets;

        if (allowedBuckets.length === 0) {
            throw new BadRequestError(new Error(
                'Bulk import S3 bucket allow-list is not configured. Set BULK_IMPORT_ALLOWED_S3_BUCKETS.'
            ));
        }

        for (const input of inputs) {
            const s3Match = input.url.match(/^s3:\/\/([^/]+)\/(.+)$/);
            if (!s3Match) {
                throw new BadRequestError(new Error(
                    `Invalid S3 URI: "${input.url}". Must match s3://bucket/key`
                ));
            }

            const bucket = s3Match[1];
            if (!allowedBuckets.includes(bucket)) {
                throw new BadRequestError(new Error(
                    `S3 bucket "${bucket}" is not in the allowed bucket list`
                ));
            }
        }
    }

    /**
     * @param {{ id: string, inputs: Array<{ url: string }>, requestInfo: Object }} params
     * @returns {Promise<Object>}
     */
    async createTaskAsync({ id, inputs, requestInfo }) {
        const { user, scope, requestId } = requestInfo;

        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: 'Task',
            base_version: '4_0_0'
        });

        const uuid = getBulkImportTaskUuid(id);
        const existing = await databaseQueryManager.fastFindOneAsync({
            query: { _uuid: uuid }
        });

        if (existing) {
            throw new BadRequestError(new Error(
                `An import Task with id "${id}" already exists`
            ));
        }

        const taskResource = {
            resourceType: 'Task',
            id,
            status: 'requested',
            intent: 'order',
            code: {
                coding: [
                    {
                        system: BULK_IMPORT_TASK.TYPE_SYSTEM,
                        code: BULK_IMPORT_TASK.TYPE_CODE
                    }
                ]
            },
            authoredOn: new Date(moment.utc().format('YYYY-MM-DDTHH:mm:ss.SSSZ')),
            input: inputs.map((i) => ({
                type: { text: 'url' },
                valueUri: i.url
            })),
            meta: {
                security: [
                    {
                        system: SecurityTagSystem.owner,
                        code: BWELL_PERSON_SOURCE_ASSIGNING_AUTHORITY
                    },
                    {
                        system: SecurityTagSystem.sourceAssigningAuthority,
                        code: BWELL_PERSON_SOURCE_ASSIGNING_AUTHORITY
                    }
                ],
                source: BWELL_PERSON_SOURCE_ASSIGNING_AUTHORITY
            }
        };

        const accessCodesFromScopes = this.securityTagManager.getSecurityTagsFromScope({
            user,
            scope,
            accessRequested: 'u'
        });

        accessCodesFromScopes.forEach((code) => {
            taskResource.meta.security.push({
                system: SecurityTagSystem.access,
                code: code
            });
        });

        try {
            const result = await this.importTaskWriter.writeWithStoredAsync({
                requestInfo: new FhirRequestInfo({
                    ...requestInfo,
                    requestId: generateUUID(),
                    scope: getBulkImportTaskScope(taskResource)
                }),
                task: taskResource,
                stored: null
            });
            if (!result.written) {
                const stage = result.failure?.stage;
                if (CLIENT_INPUT_FAILURE_STAGES.has(stage)) {
                    throw new BadRequestError(new Error(
                        `The import Task was rejected at the ${stage} stage: ${describeFailure(result.failure)}`
                    ));
                }
                throw new Error(`The import Task was rejected by the write pipeline at the ${stage} stage`);
            }
            return result.savedTask ?? taskResource;
        } catch (e) {
            if (
                e instanceof ImportTaskAlreadyExistsError ||
                (e instanceof ImportTaskFlushRejectedError && e.isDuplicateKey)
            ) {
                throw new BadRequestError(new Error(
                    `An import Task with id "${id}" already exists`
                ));
            }
            throw e;
        }
    }

    /**
     * @param {string} taskId
     * @param {string} reason
     * @returns {Promise<void>}
     */
    async markTaskFailedAsync(taskId, reason) {
        const databaseQueryManager = this.databaseQueryFactory.createQuery({
            resourceType: 'Task',
            base_version: '4_0_0'
        });
        const task = await databaseQueryManager.fastFindOneAsync({
            query: { _uuid: getBulkImportTaskUuid(taskId) },
            // the Task was inserted moments ago; a secondary may not have it yet
            options: { readPreference: ReadPreference.PRIMARY }
        });
        if (!task) {
            return;
        }
        const updated = deepcopy(task);
        updated.status = 'failed';
        updated.meta.lastUpdated = new Date(moment.utc().format('YYYY-MM-DDTHH:mm:ss.SSSZ'));
        updated.statusReason = { text: reason };
        const result = await this.importTaskWriter.writeWithStoredAsync({
            requestInfo: this.bulkImportTaskStateMachine.buildOrchestratorRequestInfo(task),
            task: updated,
            stored: task
        });
        if (!result.written) {
            logError('The failed status of the import Task was rejected by the write pipeline', {
                taskId,
                stage: result.failure?.stage,
                error: describeFailure(result.failure)
            });
        }
    }

    /**
     * @typedef {Object} ImportAsyncParams
     * @property {import('../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @property {Object} args
     *
     * @param {ImportAsyncParams}
     * @returns {Promise<Object>}
     */
    async importAsync({ requestInfo, args }) {
        assertIsValid(requestInfo !== undefined);
        const currentOperationName = 'import';
        const startTime = Date.now();
        const {
            requestId,
            scope
        } = requestInfo;

        const { base_version, resource } = args;

        assertIsValid(requestId, 'requestId is null');

        try {
            if (this.scopesManager.hasPatientScope({ scope })) {
                throw new ForbiddenError('Bulk import cannot be triggered with patient scopes');
            }

            const scopeError = await this.scopesValidator.isScopesValidAsync({
                requestInfo,
                resourceType: 'Task',
                accessRequested: 'u',
                action: currentOperationName,
                base_version
            });
            if (scopeError) {
                throw scopeError;
            }

            const { id: importJobId, inputs } = this.parseParametersResource(resource);
            this.validateS3Inputs(inputs);

            const taskResource = await this.createTaskAsync({
                id: importJobId,
                inputs,
                requestInfo
            });

            if (this.configManager.kafkaV2EnableEvents) {
                const taskCreatedEvent = {
                    specversion: '1.0',
                    id: generateUUID(),
                    source: CLOUD_EVENT.SOURCE,
                    type: 'TaskCreated',
                    datacontenttype: 'application/json',
                    data: {
                        taskId: importJobId,
                        inputs,
                        requestId,
                        scope,
                        user: requestInfo.user,
                        alternateUserId: requestInfo.alternateUserId,
                        isUser: requestInfo.isUser,
                        remoteIpAddress: requestInfo.remoteIpAddress
                    }
                };

                try {
                    await this.kafkaClientV2.sendCloudEventMessageAsync({
                        topic: this.configManager.kafkaBulkImportTaskCreatedTopic,
                        messages: [{
                            key: importJobId,
                            value: JSON.stringify(taskCreatedEvent)
                        }]
                    });
                } catch (kafkaError) {
                    logError('Kafka publish failed after Task was committed; marking Task as failed', {
                        importJobId, requestId, error: kafkaError.message
                    });
                    await this.markTaskFailedAsync(importJobId, kafkaError.message);
                    throw kafkaError;
                }
            }

            // Task is committed — logging and audit are best-effort so a
            // failure here does not mask the successfully created Task.
            try {
                logInfo(
                    `$import request accepted with ${inputs.length} input file(s)`,
                    {
                        requestId,
                        importJobId,
                        inputCount: inputs.length,
                        urls: inputs.map((i) => i.url)
                    }
                );

                await this.fhirLoggingManager.logOperationSuccessAsync({
                    requestInfo,
                    args,
                    startTime,
                    action: currentOperationName
                });

                this.postRequestProcessor.add({
                    requestId,
                    fnTask: async () => {
                        await this.auditLogger.logAuditEntryAsync({
                            requestInfo,
                            base_version,
                            resourceType: 'Task',
                            operation: currentOperationName,
                            args,
                            ids: [importJobId]
                        });
                    }
                });
            } catch (loggingError) {
                logError(
                    `Post-insert logging failed for import ${importJobId}`,
                    { error: loggingError.message, requestId }
                );
            }

            return FhirResourceWriteNormalizeSerializer.serialize({ obj: deepcopy(taskResource) });
        } catch (e) {
            await this.fhirLoggingManager.logOperationFailureAsync({
                requestInfo,
                args,
                startTime,
                action: currentOperationName,
                error: e
            });
            throw e;
        }
    }
}

module.exports = { ImportOperation };
