/**
 * This route handler implements the /stats endpoint which shows the collections in mongo and the number of records in each
 */
const httpContext = require('express-http-context');
const { AdminLogManager } = require('../admin/adminLogManager');
const { FhirResponseStreamer } = require('../utils/fhirResponseStreamer');
const { buildOperationOutcome } = require('../utils/operationOutcomeBuilder');
const { assertIsValid } = require('../utils/assertType');
const { generateUUID } = require('../utils/uid.util');
const { logInfo } = require('../operations/common/logging');
const { REQUEST_ID_HEADER, REGEX } = require('../constants');
const { AdminExportManager } = require('../admin/adminExportManager');
const { logError } = require('../operations/common/logging');
const { FhirRequestInfoBuilder } = require('../utils/fhirRequestInfoBuilder');
const { isTrue } = require('../utils/isTrue');
const { BadRequestError, ForbiddenError } = require('../utils/httpErrors');
const { convertErrorToOperationOutcome } = require('../utils/convertErrorToOperationOutcome');
const { sanitizeOutcomeDesc } = require('../utils/auditLogger');
const {
    ADMIN_OPERATIONS
} = require('../operations/writePipeline/operations/admin/adminOperations');

const DELETE_OPERATIONS_THAT_SEARCH = ['deletePerson', 'deletePatientDataGraph', 'deletePersonDataGraph'];

/**
 * Returns whether the admin POST operation is one of the admin writes in `ADMIN_OPERATIONS`. Only
 * these use the standard FHIR error format instead of the `exception` OperationOutcome the other
 * admin operations return.
 * @param {string} operation
 * @returns {boolean}
 */
function usesWritePipelineErrorFormat ({ operation }) {
    return Object.hasOwn(ADMIN_OPERATIONS, operation);
}

/**
 * Throws the 400 `invalid` BadRequestError for a missing parameter of an admin link write. The
 * error's message is the response's message. Its issue, which the standard error format returns,
 * names only the missing parameters, without the values the request sent.
 * @param {string} message the response's message
 * @param {Object<string, *>} parameters the required parameters with the values the request sent
 * @returns {never} always throws a BadRequestError
 */
function throwMissingParameter ({ message, parameters }) {
    const missing = Object.keys(parameters).filter((name) => !parameters[`${name}`]);
    throw new BadRequestError(new Error(message), {
        issue: [
            {
                severity: 'error',
                code: 'invalid',
                details: { text: `Missing required parameter(s): ${missing.join(', ')}` }
            }
        ]
    });
}

/**
 * Returns the resource type an admin write's error audit event names: the target's fixed type
 * (Person for the link writes), or for `updatePatientReference` the request's `resourceType` when
 * it is a string; else null.
 * @param {string} operation one of the names in `ADMIN_OPERATIONS`
 * @param {Object|undefined} body
 * @returns {string|null}
 */
function adminWriteResourceType ({ operation, body }) {
    const { resourceType, resourceTypeParameter } = ADMIN_OPERATIONS[`${operation}`].target;
    const value = resourceType ?? body?.[`${resourceTypeParameter}`];
    return typeof value === 'string' ? value : null;
}

/**
 * Logs an error audit event for a failed admin write, as the FHIR error handler does for a FHIR
 * request: nothing when access audit events are off; else an entry with the status, the
 * sanitized message (the status text, or the forbidden message for a 403) and, for a 403, the
 * caller's scope. It never throws and never waits for the entry to be queued: a failure to build
 * or queue the entry is logged and the response goes on.
 * @param {SimpleContainer} container
 * @param {import('http').IncomingMessage} req
 * @param {string} operation one of the names in `ADMIN_OPERATIONS`
 * @param {number} status
 * @param {Error} error
 * @returns {void}
 */
function logAdminWriteErrorAuditEvent ({ container, req, operation, status, error }) {
    try {
        if (!container.configManager.enableAccessAuditEvent) {
            return;
        }
        const extraParams = status === 403 && req.authInfo?.scope
            ? [{ type: 'scope', valueString: req.authInfo.scope }]
            : undefined;
        container.auditLogger.logErrorAuditEntryAsync({
            requestInfo: FhirRequestInfoBuilder.fromRequest(req),
            resourceType: adminWriteResourceType({ operation, body: req.body }),
            errorCode: status,
            errorMessage: sanitizeOutcomeDesc({ error, statusCode: status }),
            extraParams
        }).catch((e) => {
            logError('Error logging admin error audit event', { error: e.message });
        });
    } catch (e) {
        logError('Error building admin error audit event', { error: e.message });
    }
}

/**
 * Every admin operation, read or write, calls this with its own required action. Throws (rather
 * than directly writing a response) so the enclosing handler's own catch block - which every
 * handler below already has, formatting any thrown error into the standard 403 OperationOutcome
 * response via error.statusCode
 * @param {ScopesManager} scopesManager
 * @param {string} scope
 * @param {string} accessRequested the CRUDS letter the route needs
 */
function assertAdminScope ({ scopesManager, scope, accessRequested }) {
    if (!scopesManager.hasAdminScopeForAction({ scope, accessRequested })) {
        logInfo('Admin scope check failed', { scope, accessRequested });
        throw new ForbiddenError('user does not have access to this admin route');
    }
}

/**
 * Asserts the caller also holds a valid FHIR resource-type scope for the given resource type and
 * action, on top of the blanket admin/*.write check above. Uses the real
 * ScopesValidator.hasValidScopesAsync rather than a raw scopeChecker call over the unfiltered
 * scope string, so the patient-scope write restriction, the access/ tenant requirement, and the
 * delegated-actor consent gate all apply here exactly as they do on every FHIR route - closing
 * the divergence where e.g. a patient/*.* token, or (once SMART v2 system/ scope support is
 * enabled) an unscoped system/*.* token, could satisfy this gate on its own. See
 * docs/plans/smart-v2-system-scope.md §4.1.
 * @param {SimpleContainer} container
 * @param {import('http').IncomingMessage} req
 * @param {string} resourceType
 * @param {string} accessRequested
 */
async function assertResourceWriteScopeAsync ({ container, req, resourceType, accessRequested }) {
    const requestInfo = FhirRequestInfoBuilder.fromRequest(req);
    const success = await container.scopesValidator.hasValidScopesAsync({
        requestInfo,
        parsedArgs: null,
        resourceType,
        startTime: null,
        action: 'admin',
        accessRequested
    });
    if (!success) {
        logInfo('Admin resource scope check failed', {
            user: requestInfo.user, scope: requestInfo.scope, resourceType, accessRequested
        });
        throw new ForbiddenError(
            'user ' + requestInfo.user + ' does not have access to [' + resourceType + ']'
        );
    }
}

/**
 * shows indexes
 * @param {import('http').IncomingMessage} req
 * @param {SimpleContainer} container
 * @param {import('express').Response} res
 * @param {boolean|undefined} [filterToProblems]
 * @returns {Promise<*>}
 */
async function showIndexesAsync ({
    req,
    res,
    container,
    filterToProblems
}) {
    logInfo('showIndexesAsync', { 'req.query': req.query });
    const audit = req.query.audit;
    /**
     * @type {IndexManager}
     */
    const indexManager = container.indexManager;
    const json = await indexManager.compareCurrentIndexesWithConfigurationInAllCollectionsAsync(
        {
            audit: !!audit,
            filterToProblems
        }
    );
    return res.json(json);
}

/**
 * synchronizes indexes
 * @param {import('express').Request} req
 * @param {SimpleContainer} container
 * @param {import('express').Response} res
 * @returns {Promise<void>}
 */
async function synchronizeIndexesAsync ({
    req,
    container,
    res
}) {
    logInfo('synchronizeIndexesAsync', { 'req.query': req.query });
    const audit = req.query.audit;
    /**
     * @type {IndexManager}
     */
    const indexManager = container.indexManager;

    res.json({ message: 'Synchronization process triggered' });
    await indexManager.synchronizeIndexesWithConfigAsync({
        audit
    });
}

/**
 * Handles admin GET routes
 * @param {function (): SimpleContainer} fnGetContainer
 * @param {import('http').IncomingMessage} req
 * @param {import('express').Response} res
 */
async function handleAdminGet (
    fnGetContainer,
    req,
    res
) {
    try {
        req.id = req.id || req.header(`${REQUEST_ID_HEADER}`) || generateUUID();
        httpContext.set('requestId', req.id);
        const operation = req.params.op;
        logInfo(`op=${operation}`, {});

        // set up all the standard services in the container
        /**
         * @type {SimpleContainer}
         */
        const container = fnGetContainer();
        /**
         * @type {ScopesManager}
         */
        const scopesManager = container.scopesManager;
        /**
         * @type {AdminExportManager}
         */
        const adminExportManager = container.adminExportManager;
        /**
        /**
         * @type {string|undefined}
         */
        const scope = scopesManager.getScopeFromRequest({ req });
        /**
         * @type {string[]}
         */
        const adminScopes = scopesManager.getAdminScopes({ scope });

        if (adminScopes.length > 0) {
            switch (operation) {
                case 'searchLogResults': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 's' });
                    logInfo('', { 'req.query': req.query });
                    const id = req.query.id;
                    if (id) {
                        // Validate that id is a string, not an object
                        if (typeof id !== 'string' || REGEX.ID_FIELD.test(id) === false) {
                            return res.status(400).json({
                                message: 'Invalid id parameter'
                            });
                        }
                        if (container.configManager.enableAccessLogsClickHouse) {
                            const json = await container.adminAccessLogClickHouseManager.getLogAsync(id);
                            return res.json(json);
                        }
                        const adminLogManager = new AdminLogManager({ mongoDatabaseManager: container.mongoDatabaseManager });
                        const json = await adminLogManager.getLogAsync(id);
                        return res.json(json);
                    }
                    return res.json({
                        message: 'No id passed'
                    });
                }

                case 'showPersonToPersonLink': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'rs' });
                    logInfo('', { 'req.query': req.query });
                    const bwellPersonId = req.query.bwellPersonId;
                    if (bwellPersonId) {
                        /**
                         * @type {AdminPersonPatientLinkManager}
                         */
                        const adminPersonPatientLinkManager = container.adminPersonPatientLinkManager;
                        const json = await adminPersonPatientLinkManager.showPersonToPersonLinkAsync({
                            bwellPersonId
                        });
                        return res.json(json);
                    }
                    return res.json({
                        message: `No bwellPersonId: ${bwellPersonId} passed`
                    });
                }

                case 'indexes': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 's' });
                    return await showIndexesAsync(
                        {
                            req,
                            container,
                            res,
                            filterToProblems: false
                        }
                    );
                }

                case 'indexProblems': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 's' });
                    return await showIndexesAsync(
                        {
                            req,
                            container,
                            res,
                            filterToProblems: true
                        }
                    );
                }

                case 'synchronizeIndexes': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'u' });
                    return await synchronizeIndexesAsync(
                        {
                            req,
                            container,
                            res
                        }
                    );
                }

                case 'runPersonMatch': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'r' });
                    logInfo('', { 'req.query': req.query });
                    const sourceId = req.query.sourceId;
                    const sourceType = req.query.sourceType;
                    const targetId = req.query.targetId;
                    const targetType = req.query.targetType;
                    const personMatchManager = container.personMatchManager;
                    assertIsValid(personMatchManager);
                    const requestInfo = FhirRequestInfoBuilder.fromRequest(req);
                    const includeMatchRequest = isTrue(req.query.includeMatchRequest);
                    const json = await personMatchManager.personMatchAsync({
                        sourceType,
                        sourceId,
                        targetType,
                        targetId,
                        requestInfo,
                        includeMatchRequest
                    });
                    return res.json(json);
                }

                case 'ExportStatus': {
                    assertAdminScope({ scopesManager, scope, accessRequested: req.params.id ? 'r' : 's' });
                    logInfo('', { 'req.query': req.query, 'req.params.id': req.params.id });
                    return res.json(await adminExportManager.getExportStatus({ req, res }))
                }

                case 'getCacheKeys': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'r' });
                    const resourceType = req.query.resourceType;
                    const resourceId = req.query.resourceId;
                    if (resourceType && resourceId) {
                        const fhirCacheKeyManager = container.fhirCacheKeyManager;
                        try {
                            const result = await fhirCacheKeyManager.getAllKeysForResource({
                                resourceType,
                                resourceId
                            });
                            return res.json(result);
                        } catch (error) {
                            logError(`Error retrieving cache for ${resourceType}/${resourceId}`, error);
                            const statusCode = error.statusCode || 500;
                            const operationOutcome = buildOperationOutcome({
                                severity: 'error',
                                code: 'exception',
                                diagnostics: statusCode >= 500 ? 'Internal Server Error' : error.message
                            });
                            return res.status(statusCode).json(operationOutcome);
                        }
                    }
                    return res.json({
                        message: `No resourceId: ${resourceId} or resourceType: ${resourceType} passed`
                    });
                }

                case 'runPersonOneToNMatch': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'rs' });
                    logInfo('', { 'req.query': req.query });
                    const id = req.query.id;
                    const resourceType = req.query.resourceType;
                    const matchResourceType = req.query.matchResourceType;
                    if (!id) {
                        return res.status(400).json({
                            message: 'id query parameter is required'
                        });
                    }
                    const personMatchManager = container.personMatchManager;
                    assertIsValid(personMatchManager);
                    const includeMatchRequest = isTrue(req.query.includeMatchRequest);
                    const requestInfo = FhirRequestInfoBuilder.fromRequest(req);
                    const json = await personMatchManager.personOneToNMatchAsync({
                        id,
                        resourceType,
                        matchResourceType,
                        requestInfo,
                        includeMatchRequest
                    });
                    return res.json(json);
                }

                default: {
                    return res.json({ message: 'Invalid Path' });
                }
            }
        } else {
            logInfo('Admin scope check failed', { scope, accessRequested: 'read' });
            return res.status(403).json({
                message: 'user does not have access to this admin route'
            });
        }
    } catch (error) {
        logError(`Error in handleAdminGet`, {
            message: error.message,
            stack: error.stack,
            source: 'handleAdminGet'
        });
        const statusCode = error.statusCode || 500;
        const operationOutcome = buildOperationOutcome({
            severity: 'error',
            code: 'exception',
            diagnostics: statusCode >= 500 ? 'Internal Server Error' : error.message
        });
        return res.status(statusCode).json(operationOutcome);
    }
}

/**
 * Handles admin POST routes
 * @param {function (): SimpleContainer} fnGetContainer
 * @param {import('http').IncomingMessage} req
 * @param {import('express').Response} res
 */
async function handleAdminPost (
    fnGetContainer,
    req,
    res
) {
    let useWritePipelineErrors = false;
    /**
     * @type {SimpleContainer|undefined}
     */
    let container;
    const operation = req.params.op;
    try {
        req.id = req.id || req.header(`${REQUEST_ID_HEADER}`) || generateUUID();
        httpContext.set('requestId', req.id);
        logInfo(`op=${operation}`, {});

        // set up all the standard services in the container
        container = fnGetContainer();
        useWritePipelineErrors = usesWritePipelineErrorFormat({ operation });
        /**
         * @type {ScopesManager}
         */
        const scopesManager = container.scopesManager;
        /**
         * @type {AdminExportManager}
         */
        const adminExportManager = container.adminExportManager;
        /**
         * @type {string|undefined}
         */
        const scope = scopesManager.getScopeFromRequest({ req });
        /**
         * @type {string[]}
         */
        const adminScopes = scopesManager.getAdminScopes({ scope });

        if (adminScopes.length > 0) {
            switch (operation) {
                case 'createPersonToPersonLink': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'u' });
                    logInfo('', { 'req.body': req.body });
                    const bwellPersonId = req.body.bwellPersonId;
                    const externalPersonId = req.body.externalPersonId;
                    if (bwellPersonId && externalPersonId) {
                        /**
                         * @type {AdminPersonPatientLinkManager}
                         */
                        const adminPersonPatientLinkManager = container.adminPersonPatientLinkManager;
                        const json = await adminPersonPatientLinkManager.createPersonToPersonLinkAsync({
                            req,
                            bwellPersonId,
                            externalPersonId
                        });
                        return res.json(json);
                    }
                    return throwMissingParameter({
                        message: `No bwellPersonId: ${bwellPersonId} or externalPersonId: ${externalPersonId} passed`,
                        parameters: { bwellPersonId, externalPersonId }
                    });
                }

                case 'removePersonToPersonLink': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'u' });
                    logInfo('', { 'req.body': req.body });
                    const bwellPersonId = req.body.bwellPersonId;
                    const externalPersonId = req.body.externalPersonId;
                    if (bwellPersonId && externalPersonId) {
                        /**
                         * @type {AdminPersonPatientLinkManager}
                         */
                        const adminPersonPatientLinkManager = container.adminPersonPatientLinkManager;
                        const json = await adminPersonPatientLinkManager.removePersonToPersonLinkAsync({
                            req,
                            bwellPersonId,
                            externalPersonId
                        });
                        return res.json(json);
                    }
                    return throwMissingParameter({
                        message: `No bwellPersonId: ${bwellPersonId} or externalPersonId: ${externalPersonId} passed`,
                        parameters: { bwellPersonId, externalPersonId }
                    });
                }

                case 'createPersonToPatientLink': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'cu' });
                    logInfo('', { 'req.body': req.body });
                    const externalPersonId = req.body.externalPersonId;
                    const patientId = req.body.patientId;
                    if (patientId) {
                        /**
                         * @type {AdminPersonPatientLinkManager}
                         */
                        const adminPersonPatientLinkManager = container.adminPersonPatientLinkManager;
                        const json = await adminPersonPatientLinkManager.createPersonToPatientLinkAsync({
                            req,
                            externalPersonId,
                            patientId
                        });
                        return res.json(json);
                    }
                    return throwMissingParameter({
                        message: `No patientId: ${patientId} passed`,
                        parameters: { patientId }
                    });
                }

                case 'removePersonToPatientLink': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'u' });
                    logInfo('', { 'req.body': req.body });
                    const personId = req.body.personId;
                    const patientId = req.body.patientId;
                    if (personId && patientId) {
                        /**
                         * @type {import('../admin/adminPersonPatientLinkManager').AdminPersonPatientLinkManager}
                         */
                        const adminPersonPatientLinkManager = container.adminPersonPatientLinkManager;
                        const json = await adminPersonPatientLinkManager.removePersonToPatientLinkAsync({
                            req,
                            personId,
                            patientId
                        });
                        return res.json(json);
                    }
                    return throwMissingParameter({
                        message: `No personId: ${personId} or patientId: ${patientId} passed`,
                        parameters: { personId, patientId }
                    });
                }

                case 'updatePatientReference': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'u' });
                    logInfo('', { 'req.body': req.body });
                    const patientId = req.body.patientId;
                    const resourceType = req.body.resourceType;
                    const resourceId = req.body.resourceId;
                    if (resourceId && resourceType && patientId) {
                        /**
                         * @type {import('../admin/adminPersonPatientLinkManager').AdminPersonPatientLinkManager}
                         */
                        const adminPersonPatientLinkManager = container.adminPersonPatientLinkManager;
                        const json = await adminPersonPatientLinkManager.updatePatientLinkAsync({
                            req,
                            resourceType,
                            resourceId,
                            patientId
                        });
                        return res.json(json);
                    }
                    return throwMissingParameter({
                        message: `No resourceId: ${resourceId} or resourceType: ${resourceType} or patientId: ${patientId} passed`,
                        parameters: { resourceId, resourceType, patientId }
                    });
                }
                case 'triggerExport': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'u' });
                    if (req.params.id) {
                        return res.json(await adminExportManager.triggerExportJob({ req, res }));
                    }
                    else {
                        return res.status(400).json({ message: 'ExportStatusId was not passed' });
                    }
                }
                case 'invalidateCache': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 'd' });
                    const resourceType = req.body.resourceType;
                    const resourceId = req.body.resourceId;
                    const cacheKeys = req.body.cacheKeys;
                    const fhirCacheKeyManager = container.fhirCacheKeyManager;
                    try {
                        if (resourceType && resourceId) {
                            await fhirCacheKeyManager.invalidateCacheKeysForResource({
                                resourceType,
                                resourceId
                            });
                            return res.json({ message: `Cache invalidated for ${resourceType}/${resourceId}` });
                        }
                        else if (cacheKeys && Array.isArray(cacheKeys) && cacheKeys.length > 0) {
                            await fhirCacheKeyManager.invalidateCacheKeys({ cacheKeys });
                            return res.json({ message: `Cache invalidated successfully` });
                        }
                        else {
                            return res.status(400).json({
                                message: `Either cacheKeys or resourceType and resourceId must be provided`
                            });
                        }
                    } catch (error) {
                        logError(`Error invalidating cache`, error);
                        const statusCode = error.statusCode || 500;
                        const operationOutcome = buildOperationOutcome({
                            severity: 'error',
                            code: 'exception',
                            diagnostics: statusCode >= 500 ? 'Internal Server Error' : error.message
                        });
                        return res.status(statusCode).json(operationOutcome);
                    }
                }

                case 'runMatchWithPayload': {
                    assertAdminScope({ scopesManager, scope, accessRequested: 's' });
                    logInfo('', { operation: 'runMatchWithPayload' });
                    const parameters = req.body;
                    const personMatchManager = container.personMatchManager;
                    assertIsValid(personMatchManager);
                    const json = await personMatchManager.runMatchWithPayloadAsync({
                        parameters
                    });
                    return res.json(json);
                }
                default: {
                    return res.json({ message: 'Invalid Path' });
                }
            }
        } else {
            logInfo('Admin scope check failed', { scope, accessRequested: 'read' });
            if (useWritePipelineErrors) {
                const error = new ForbiddenError('user does not have access to this admin route');
                logAdminWriteErrorAuditEvent({ container, req, operation, status: 403, error });
                return res.status(403).json(
                    convertErrorToOperationOutcome({ error, internalError: false })
                );
            }
            return res.status(403).json({
                message: 'user does not have access to this admin route'
            });
        }
    } catch (error) {
        const statusCode = error.statusCode || 500;
        if (statusCode < 500) {
            logInfo(`Error in handleAdminPost`, {
                message: error.message,
                statusCode,
                source: 'handleAdminPost'
            });
        } else {
            logError(`Error in handleAdminPost`, {
                message: error.message,
                stack: error.stack,
                source: 'handleAdminPost'
            });
        }
        if (useWritePipelineErrors) {
            if (statusCode >= 400) {
                logAdminWriteErrorAuditEvent({
                    container,
                    req,
                    operation,
                    status: statusCode,
                    error
                });
            }
            return res.status(statusCode).json(
                convertErrorToOperationOutcome({ error, internalError: statusCode >= 500 })
            );
        }
        const operationOutcome = buildOperationOutcome({
            severity: 'error',
            code: 'exception',
            diagnostics: statusCode >= 500 ? 'Internal Server Error' : error.message
        });
        return res.status(statusCode).json(operationOutcome);
    }
}

/**
 * Handles admin put routes
 * @param {function (): SimpleContainer} fnGetContainer
 * @param {import('http').IncomingMessage} req
 * @param {import('express').Response} res
 */
async function handleAdminPut(
    fnGetContainer,
    req,
    res
) {
    try {
        req.id = req.id || req.header(`${REQUEST_ID_HEADER}`) || generateUUID();
        httpContext.set('requestId', req.id);
        const operation = req.params.op;
        logInfo(`op=${operation}`, {});
        // set up all the standard services in the container
        /**
         * @type {SimpleContainer}
         */
        const container = fnGetContainer();
        /**
         * @type {AdminExportManager}
         */
        const adminExportManager = container.adminExportManager;
        /**
         * @type {ScopesManager}
         */
        const scopesManager = container.scopesManager;
        /**
         * @type {string|undefined}
         */
        const scope = scopesManager.getScopeFromRequest({ req });
        assertAdminScope({ scopesManager, scope, accessRequested: 'u' });

        switch (operation) {
            case 'ExportStatus': {
                logInfo('', { 'req.query': req.query, 'req.param.id': req.params.id });
                if (req.params.id) {
                    return res.json(await adminExportManager.updateExportStatus({ req, res }));
                }
                else {
                    return res.status(400).json({ message: 'ExportStatusId was not passed' })
                }
            }
            default: {
                return res.json({ message: 'Invalid Path' });
            }
        }
    }
    catch (error) {
        logError(`Error in handleAdminPut`, {
            message: error.message,
            stack: error.stack,
            source: 'handleAdminPut'
        });
        const statusCode = error.statusCode || 500;
        const operationOutcome = buildOperationOutcome({
            severity: 'error',
            code: 'exception',
            diagnostics: statusCode >= 500 ? 'Internal Server Error' : error.message
        });
        return res.status(statusCode).json(operationOutcome);
    }
}

/**
 * Handles admin delete routes
 * @param {function (): SimpleContainer} fnGetContainer
 * @param {import('http').IncomingMessage} req
 * @param {import('express').Response} res
 */
async function handleAdminDelete (
    fnGetContainer,
    req,
    res
) {
    try {
        req.id = req.id || req.header(`${REQUEST_ID_HEADER}`) || generateUUID();
        httpContext.set('requestId', req.id);
        const operation = req.params.op;
        logInfo(`op=${operation}`, {});

        // set up all the standard services in the container
        /**
         * @type {SimpleContainer}
         */
        const container = fnGetContainer();
        /**
         * @type {ScopesManager}
         */
        const scopesManager = container.scopesManager;
        /**
         * @type {string|undefined}
         */
        const scope = scopesManager.getScopeFromRequest({ req });
        assertAdminScope({
            scopesManager,
            scope,
            accessRequested: DELETE_OPERATIONS_THAT_SEARCH.includes(operation) ? 'ds' : 'd'
        });

        switch (operation) {
            case 'deletePerson': {
                logInfo('', { 'req.query': req.query });
                const personId = req.query.personId;
                if (personId) {
                    if (typeof personId !== 'string') {
                        throw new BadRequestError(new Error('Invalid personId parameter'));
                    }
                    await assertResourceWriteScopeAsync({
                        container, req, resourceType: 'Person', accessRequested: 'd'
                    });
                    const cleanPersonId = personId.replace('Person/', '');
                    const personToCheck = await container.databaseQueryFactory.createQuery({
                        resourceType: 'Person', base_version: '4_0_0'
                    }).findOneAsync({ query: { $or: [{ id: cleanPersonId }, { _uuid: cleanPersonId }] } });
                    if (personToCheck) {
                        // the caller's access/ tenant scopes must cover the Person being deleted
                        container.scopesValidator.isAccessToResourceAllowedByAccessScopes({
                            requestInfo: FhirRequestInfoBuilder.fromRequest(req),
                            resource: personToCheck,
                            accessRequested: 'write'
                        });
                    }
                    /**
                     * @type {AdminPersonPatientLinkManager}
                     */
                    const adminPersonPatientLinkManager = container.adminPersonPatientLinkManager;
                    const json = await adminPersonPatientLinkManager.deletePersonAsync({
                        req,
                        requestId: req.id,
                        personId
                    });
                    return res.json(json);
                }
                return res.json({
                    message: `No personId: ${personId} passed`
                });
            }

            case 'deletePatientDataGraph': {
                logInfo('', { 'req.query': req.query });
                const patientId = req.query.id;
                const sync = req.query.sync;
                if (patientId) {
                    await assertResourceWriteScopeAsync({
                        container, req, resourceType: 'Patient', accessRequested: 'd'
                    });

                    /**
                     * @type {AdminPersonPatientDataManager}
                     */
                    const adminPersonPatientLinkManager = container.adminPersonPatientDataManager;
                    if (sync) {
                        const json = await adminPersonPatientLinkManager.deletePatientDataGraphAsync({
                            req,
                            res,
                            patientId,
                            responseStreamer: null
                        });
                        return res.json(json);
                    } else {
                        /**
                         * @type {FhirResponseStreamer}
                         */
                        const responseStreamer = new FhirResponseStreamer({
                            response: res,
                            requestId: req.id,
                            bundleType: 'batch-response'
                        });
                        await responseStreamer.startAsync();
                        await adminPersonPatientLinkManager.deletePatientDataGraphAsync({
                            req,
                            res,
                            patientId,
                            responseStreamer
                        });
                        await responseStreamer.writeAsync({
                            content: '<div>Finished</div>\n'
                        });
                        await responseStreamer.endAsync();
                        return;
                    }
                }
                return res.json({
                    message: `No id: ${patientId} passed`
                });
            }

            case 'deletePersonDataGraph': {
                logInfo('', { 'req.query': req.query });
                const personId = req.query.id;
                if (personId) {
                    await assertResourceWriteScopeAsync({
                        container, req, resourceType: 'Patient', accessRequested: 'd'
                    });

                    /**
                     * @type {AdminPersonPatientDataManager}
                     */
                    const adminPersonPatientLinkManager = container.adminPersonPatientDataManager;
                    /**
                     * @type {FhirResponseStreamer}
                     */
                    const responseStreamer = new FhirResponseStreamer({
                        response: res,
                        requestId: req.id,
                        bundleType: 'batch-response'
                    });

                    await responseStreamer.startAsync();
                    await adminPersonPatientLinkManager.deletePersonDataGraphAsync({
                        req,
                        res,
                        personId,
                        responseStreamer
                    });
                    await responseStreamer.endAsync();
                    return;
                }
                return res.json({
                    message: `No id: ${personId} passed`
                });
            }

            default: {
                return res.json({ message: 'Invalid Path' });
            }
        }
    } catch (error) {
        logError(`Error in handleAdminDelete`, {
            message: error.message,
            stack: error.stack,
            source: 'handleAdminDelete'
        });
        const statusCode = error.statusCode || 500;
        const operationOutcome = buildOperationOutcome({
            severity: 'error',
            code: 'exception',
            diagnostics: statusCode >= 500 ? 'Internal Server Error' : error.message
        });
        return res.status(statusCode).json(operationOutcome);
    }
}

module.exports = {
    handleAdminGet,
    handleAdminPost,
    handleAdminDelete,
    handleAdminPut
};
