const httpContext = require('express-http-context');
const { assertTypeEquals } = require('../utils/assertType');
const { PostRequestProcessor } = require('../utils/postRequestProcessor');
const { RequestSpecificCache } = require('../utils/requestSpecificCache');
const { FhirOperationsManager } = require('../operations/fhirOperationsManager');
const { REQUEST_ID_TYPE, REQUEST_ID_HEADER } = require('../constants');
const { generateUUID } = require('../utils/uid.util');
const { VERSIONS } = require('../middleware/fhir/utils/constants');
const { ResourceMerger } = require('../operations/common/resourceMerger');
const { DatabaseExportManager } = require('../dataLayer/databaseExportManager');
const { ConfigManager } = require('../utils/configManager');
const { K8sClient } = require('../utils/k8sClient');
const { get_all_args } = require('../../src/operations/common/get_all_args');
const { ExportManager } = require('../operations/export/exportManager');
const { ScopesValidator } = require('../operations/security/scopesValidator');
const { NotFoundError, NotValidatedError } = require('../utils/httpErrors');
const { ResourceValidator } = require('../operations/common/resourceValidator');
const { WRITE } = require('../constants').OPERATIONS;
const { logError } = require('../operations/common/logging');
const { PostSaveProcessor } = require('../dataLayer/postSaveProcessor');
const { BulkExportEventProducer } = require('../utils/bulkExportEventProducer');
const { FhirResourceSerializer } = require('../fhir/fhirResourceSerializer');
const { FhirResourceWriteSerializer } = require('../fhir/fhirResourceWriteSerializer');
const { FhirResourceWriteNormalizeSerializer } = require('../fhir/fhirResourceWriteNormalizeSerializer');
const { WRITE_ENRICHMENT, ALL_WRITE_ENRICHMENTS } = require('../fhir/writeEnrichments');
const { SensitivityLabelOptions } = require('../fhir/rootStep/sensitivityLabels');
const { STORED_DOCUMENT_DATES_SERIALIZE_CONTEXT } = require('../fhir/dates/dateSerializeContexts');
const deepcopy = require('deepcopy');

class AdminExportManager {
    /**
     * @property {PostRequestProcessor} postRequestProcessor
     * @property {RequestSpecificCache} requestSpecificCache
     * @property {FhirOperationsManager} fhirOperationsManager
     * @property {DatabaseExportManager} databaseExportManager
     * @property {ResourceMerger} resourceMerger
     * @property {K8sClient} k8sClient
     * @property {configManager} configManager
     * @property {ExportManager} exportManager
     * @property {ScopesValidator} scopesValidator
     * @property {PostSaveProcessor} postSaveProcessor
     * @property {BulkExportEventProducer} bulkExportEventProducer
     * @property {ResourceValidator} resourceValidator
     */
    constructor({
        postRequestProcessor,
        requestSpecificCache,
        fhirOperationsManager,
        databaseExportManager,
        resourceMerger,
        k8sClient,
        configManager,
        exportManager,
        scopesValidator,
        postSaveProcessor,
        bulkExportEventProducer,
        resourceValidator
    }) {
        /**
        *  @type {PostRequestProcessor}
        */
        this.postRequestProcessor = postRequestProcessor;
        assertTypeEquals(postRequestProcessor, PostRequestProcessor);
        /**
         * @type {RequestSpecificCache}
         */
        this.requestSpecificCache = requestSpecificCache;
        assertTypeEquals(requestSpecificCache, RequestSpecificCache);
        /**
         * @type {FhirOperationsManager}
         */
        this.fhirOperationsManager = fhirOperationsManager;
        assertTypeEquals(fhirOperationsManager, FhirOperationsManager);
        /**
         * @type {DatabaseExportManager}
         */
        this.databaseExportManager = databaseExportManager;
        assertTypeEquals(databaseExportManager, DatabaseExportManager);
        /**
         * @type {ResourceMerger}
         */
        this.resourceMerger = resourceMerger;
        assertTypeEquals(resourceMerger, ResourceMerger);
        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
        /**
         * @type {K8sClient}
         */
        this.k8sClient = k8sClient;
        assertTypeEquals(k8sClient, K8sClient);
        /**
         * @type {ExportManager}
         */
        this.exportManager = exportManager;
        assertTypeEquals(exportManager, ExportManager);
        /**
         * @type {ScopesValidator}
         */
        this.scopesValidator = scopesValidator;
        assertTypeEquals(scopesValidator, ScopesValidator);

        /**
         * @type {PostSaveProcessor}
         */
        this.postSaveProcessor = postSaveProcessor;
        assertTypeEquals(postSaveProcessor, PostSaveProcessor);

        /**
         * @type {BulkExportEventProducer}
         */
        this.bulkExportEventProducer = bulkExportEventProducer;
        assertTypeEquals(bulkExportEventProducer, BulkExportEventProducer);

        /**
         * @type {ResourceValidator}
         */
        this.resourceValidator = resourceValidator;
        assertTypeEquals(resourceValidator, ResourceValidator);
    }

    /**
     * Get Export Status
     * @param {import('http').IncomingMessage} req - Express request object
     * @param {import('express').Response} res - Express response object
     */
    async getExportStatus({ req, res }) {
        req.id = req.id || req.header(`${REQUEST_ID_HEADER}`) || generateUUID();
        httpContext.set('requestId', req.id);

        try {
            let args = {
                base_version: VERSIONS['4_0_0']
            }

            if (req.params.id) {
                args['id'] = req.params.id;
                const exportStatusResource = await this.fhirOperationsManager.searchById(
                    args,
                    {
                        req,
                        res
                    },
                    'ExportStatus');
                FhirResourceSerializer.serialize(exportStatusResource)
                return exportStatusResource;
            }
            else {
                const bundle = await this.fhirOperationsManager.search(
                    args,
                    {
                        req,
                        res
                    },
                    'ExportStatus');
                FhirResourceSerializer.serialize(bundle)
                return bundle;
            }
        }
        catch (error) {
            logError(`Error in getExportStatus`, {
                message: error.message,
                stack: error.stack,
                source: 'AdminExportManager getExportStatus'
            });
            throw error;
        }
        finally {
            const requestId = httpContext.get(REQUEST_ID_TYPE.SYSTEM_GENERATED_REQUEST_ID);
            await this.postRequestProcessor.executeAsync({ requestId });
            await this.requestSpecificCache.clearAsync({ requestId });
        }
    }

    /**
     * Update Export Status
     * @param {import('http').IncomingMessage} req - Express request object
     * @param {import('express').Response} res - Express response object
     */
    async updateExportStatus({ req, res }) {
        req.id = req.id || req.header(`${REQUEST_ID_HEADER}`) || generateUUID();
        httpContext.set('requestId', req.id);

        const exportStatusId = req.params.id;
        const resourceType = 'ExportStatus'
        const requestInfo = this.fhirOperationsManager.getRequestInfo(req)
        const args = {
            base_version: VERSIONS['4_0_0']
        };

        const combined_args = get_all_args(req, args);

        const parsedArgs = await this.fhirOperationsManager.getParsedArgsAsync({
            args: combined_args, resourceType: resourceType, headers: req.headers, operation: WRITE, requestInfo
        });

        try {
            await this.scopesValidator.verifyHasValidScopesAsync({
                requestInfo: requestInfo,
                parsedArgs: parsedArgs,
                resourceType: resourceType,
                startTime: Date.now(),
                action: 'updateExportStatus',
                accessRequested: 'u'
            });

            const exportStatusResource = await this.databaseExportManager.getExportStatusResourceWithId({
                exportStatusId: exportStatusId
            });

            if (!exportStatusResource) {
                throw new NotFoundError(`ExportStatus resoure with id ${exportStatusId} doesn't exists`);
            }

            // Verify the caller's access/ tenant scopes cover THIS specific resource, not just the
            // ExportStatus resource type, to prevent cross-tenant read/modify (IDOR).
            this.scopesValidator.isAccessToResourceAllowedByAccessScopes({
                requestInfo, resource: exportStatusResource, accessRequested: 'write'
            });

            const exportResource = FhirResourceWriteSerializer.serialize({
                obj: {
                    ...req.body,
                    resourceType,
                    request: exportStatusResource.request,
                    ...(req.body?.meta && {
                        meta: { ...req.body.meta, source: req.body.meta.source ?? exportStatusResource.meta?.source }
                    })
                },
                context: { enrich: [WRITE_ENRICHMENT.CODING_IDS, WRITE_ENRICHMENT.DATES] }
            });

            const validationOperationOutcome = this.resourceValidator.validateResourceMetaSync(exportResource);
            if (validationOperationOutcome) {
                throw new NotValidatedError(validationOperationOutcome);
            }

            let { updatedResource } = await this.resourceMerger.fastMergeResourceAsync({
                requestInfo: requestInfo,
                currentResource: FhirResourceWriteSerializer.serialize({
                    obj: exportStatusResource,
                    context: STORED_DOCUMENT_DATES_SERIALIZE_CONTEXT
                }),
                resourceToMerge: FhirResourceWriteSerializer.serialize({
                    obj: exportResource,
                    context: {
                        enrich: ALL_WRITE_ENRICHMENTS,
                        sensitivityLabelOptions: SensitivityLabelOptions.fromRequestInfo(requestInfo)
                    }
                }),
                smartMerge: false,
                incrementVersion: false
            });

            if (updatedResource) {
                // Prevent the merged body from re-tagging the resource into tenants the caller
                // is not itself authorized for.
                this.scopesValidator.isAccessTagChangeAllowedByAccessScopes({
                    requestInfo, currentResource: exportStatusResource, updatedResource
                });
                await this.databaseExportManager.updateExportStatusAsync({
                    exportStatusResource: updatedResource
                });
                this.postRequestProcessor.add({
                    requestId: requestInfo.requestId,
                    fnTask: async () => await this.postSaveProcessor.afterSaveAsync({
                        requestId: req.id,
                        eventType: 'U',
                        resourceType: 'ExportStatus',
                        doc: updatedResource
                    })
                });
                await this.bulkExportEventProducer.produce({
                    resource: updatedResource,
                    requestId: req.id
                });
                return FhirResourceWriteNormalizeSerializer.serialize({ obj: deepcopy(updatedResource) });
            }
            return FhirResourceWriteNormalizeSerializer.serialize({ obj: exportResource });
        }
        catch (error) {
            logError(`Error in updateExportStatus`, {
                message: error.message,
                stack: error.stack,
                source: 'AdminExportManager updateExportStatus'
            });
            throw error;
        }
        finally {
            const requestId = httpContext.get(REQUEST_ID_TYPE.SYSTEM_GENERATED_REQUEST_ID);
            await this.postRequestProcessor.executeAsync({ requestId });
            await this.requestSpecificCache.clearAsync({ requestId });
        }
    }

    /**
     * Trigger Export Job
     * @param {import('http').IncomingMessage} req - Express request object
     * @param {import('express').Response} res - Express response object
     */
    async triggerExportJob({ req, res }) {
        const args = {
            base_version: VERSIONS['4_0_0']
        };
        const exportStatusId = req.params.id;
        const resourceType = 'ExportStatus';
        const requestInfo = this.fhirOperationsManager.getRequestInfo(req)

        const combined_args = get_all_args(req, args);

        const parsedArgs = await this.fhirOperationsManager.getParsedArgsAsync({
            args: combined_args, resourceType: resourceType, headers: req.headers, operation: WRITE, requestInfo
        });

        try {
            await this.scopesValidator.verifyHasValidScopesAsync({
                requestInfo: requestInfo,
                parsedArgs: parsedArgs,
                resourceType: resourceType,
                startTime: Date.now(),
                action: 'triggerExportJob',
                accessRequested: 'u'
            });
            const exportStatusResource = await this.databaseExportManager.getExportStatusResourceWithId({
                exportStatusId: exportStatusId
            });

            if (!exportStatusResource) {
                throw new NotFoundError(`ExportStatus resoure with id ${exportStatusId} doesn't exists`);
            }

            return await this.exportManager.triggerExportJob({ exportStatusResource, requestId: requestInfo.requestId })
        } catch (error) {
            logError(`Error in triggerExportJob`, {
                message: error.message,
                stack: error.stack,
                source: 'AdminExportManager triggerExportJob'
            });
            throw error;
        } finally {
            const requestId = httpContext.get(REQUEST_ID_TYPE.SYSTEM_GENERATED_REQUEST_ID);
            await this.postRequestProcessor.executeAsync({ requestId });
            await this.requestSpecificCache.clearAsync({ requestId });
        }
    }
}


module.exports = {
    AdminExportManager
};
