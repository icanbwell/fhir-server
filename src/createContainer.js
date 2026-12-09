// noinspection JSUnresolvedReference

const {SimpleContainer} = require('./utils/simpleContainer');
const {AccessLogger} = require('./utils/accessLogger');
const {ChangeEventProducer} = require('./utils/changeEventProducer');
const {ResourceManager} = require('./operations/common/resourceManager');
const {FastDatabaseBulkInserter} = require('./dataLayer/fastDatabaseBulkInserter');
const {DatabaseBulkLoader} = require('./dataLayer/databaseBulkLoader');
const {DatabaseAttachmentManager} = require('./dataLayer/databaseAttachmentManager');
const {Base64DataManager} = require('./dataLayer/base64DataManager');
const {AttachmentScanManager} = require('./attachmentScan/attachmentScanManager');
const {GuardedAttachmentScanner} = require('./attachmentScan/guardedAttachmentScanner');
const {DocumentScannerClient} = require('./attachmentScan/documentScannerClient');
const {ConcurrencyLimiter} = require('./attachmentScan/concurrencyLimiter');
const {ScannerCircuitBreaker} = require('./attachmentScan/scannerCircuitBreaker');
const {PostRequestProcessor} = require('./utils/postRequestProcessor');
const {AuditLogger} = require('./utils/auditLogger');
const {IndexManager} = require('./indexes/indexManager');
const {ValueSetManager} = require('./utils/valueSet.util');
const {DatabaseQueryFactory} = require('./dataLayer/databaseQueryFactory');
const {ResourceLocatorFactory} = require('./operations/common/resourceLocatorFactory');
const {DatabaseHistoryFactory} = require('./dataLayer/databaseHistoryFactory');
const {MergeManager} = require('./operations/merge/mergeManager');
const {DatabaseUpdateFactory} = require('./dataLayer/databaseUpdateFactory');
const {SearchManager} = require('./operations/search/searchManager');
const {GraphHelper} = require('./operations/graph/graphHelpers');
const {FhirRouter} = require('./middleware/fhir/router');
const {ControllerUtils} = require('./middleware/fhir/controller.utils');
const {CustomOperationsController} = require('./middleware/fhir/4_0_0/controllers/operations.controller');
const {GenericController} = require('./middleware/fhir/4_0_0/controllers/generic.controller');
const {FhirOperationsManager} = require('./operations/fhirOperationsManager');
const { WorkerLoadReporter, createIpcSender } = require('./utils/cluster/workerLoadReporter');
const { readClusterSchedulingConfig } = require('./utils/cluster/clusterSchedulingConfig');
const { logError } = require('./operations/common/logging');
const {SearchBundleOperation} = require('./operations/search/searchBundle');
const {SearchStreamingOperation} = require('./operations/search/searchStreaming');
const {CreateOperation} = require('./operations/create/create');
const {UpdateOperation} = require('./operations/update/update');
const {MergeOperation} = require('./operations/merge/merge');
const {EverythingOperation} = require('./operations/everything/everything');
const {RemoveOperation} = require('./operations/remove/remove');
const {SearchByVersionIdOperation} = require('./operations/searchByVersionId/searchByVersionId');
const {HistoryByIdOperation} = require('./operations/historyById/historyById');
const {HistoryOperation} = require('./operations/history/history');
const {PatchOperation} = require('./operations/patch/patch');
const {MongoGroupMemberRepository} = require('./dataLayer/repositories/mongoGroupMemberRepository');
const {ValidateOperation} = require('./operations/validate/validate');
const {GraphOperation} = require('./operations/graph/graph');
const {ExpandOperation} = require('./operations/expand/expand');
const {SearchByIdOperation} = require('./operations/searchById/searchById');
const {SecurityTagManager} = require('./operations/common/securityTagManager');
const {FhirLoggingManager} = require('./operations/common/fhirLoggingManager');
const {ScopesManager} = require('./operations/security/scopesManager');
const {ScopesValidator} = require('./operations/security/scopesValidator');
const {ResourcePreparer} = require('./operations/common/resourcePreparer');
const {BundleManager} = require('./operations/common/bundleManager');
const {getImageVersion} = require('./utils/getImageVersion');
const {ResourceMerger} = require('./operations/common/resourceMerger');
const { GroupMemberMerger } = require('./operations/common/groupMemberMerger');
const {ResourceValidator} = require('./operations/common/resourceValidator');
const {ConfigManager} = require('./utils/configManager');
const {AccessIndexManager} = require('./operations/common/accessIndexManager');
const {FhirResponseWriter} = require('./middleware/fhir/fhirResponseWriter');
const {IndexHinter} = require('./indexes/indexHinter');
const {IndexProvider} = require('./indexes/indexProvider');
const {MongoDatabaseManager} = require('./utils/mongoDatabaseManager');
const {R4SearchQueryCreator} = require('./operations/query/r4');
const {FhirTypesManager} = require('./fhir/fhirTypesManager');
const {PreSaveManager} = require('./preSaveHandlers/preSave');
const {EnrichmentManager} = require('./enrich/enrich');
const {QueryRewriterManager} = require('./queryRewriters/queryRewriterManager');
const {IdEnrichmentProvider} = require('./enrich/providers/idEnrichmentProvider');
const {IdentifierEnrichmentProvider} = require('./enrich/providers/identifierEnrichmentProvider');
const {PatientProxyQueryRewriter} = require('./queryRewriters/rewriters/patientProxyQueryRewriter');
const {DateColumnHandler} = require('./preSaveHandlers/handlers/dateColumnHandler');
const {SourceIdColumnHandler} = require('./preSaveHandlers/handlers/sourceIdColumnHandler');
const {GroupInvariantHandler} = require('./preSaveHandlers/handlers/groupInvariantHandler');
const {UnclassifiedSensitivityTagHandler} = require('./preSaveHandlers/handlers/unclassifiedSensitivityTagHandler');
const {UuidColumnHandler} = require('./preSaveHandlers/handlers/uuidColumnHandler');
const {AccessColumnHandler} = require('./preSaveHandlers/handlers/accessColumnHandler');
const {SourceAssigningAuthorityColumnHandler} = require('./preSaveHandlers/handlers/sourceAssigningAuthorityColumnHandler');
const {PersonToPatientIdsExpander} = require('./utils/personToPatientIdsExpander');
const {AdminPersonPatientLinkManager} = require('./admin/adminPersonPatientLinkManager');
const {BwellPersonFinder} = require('./utils/bwellPersonFinder');
const {RequestSpecificCache} = require('./utils/requestSpecificCache');
const {PatientFilterManager} = require('./fhir/patientFilterManager');
const {AdminPersonPatientDataManager} = require('./admin/adminPersonPatientDataManager');
const {AdminResourceWriter} = require('./admin/adminResourceWriter');
const { AdminWriteRunner } = require('./admin/adminWriteRunner');
const {ProxyPatientReferenceEnrichmentProvider} = require('./enrich/providers/proxyPatientReferenceEnrichmentProvider');
const {KafkaClient} = require('./utils/kafkaClient');
const {DummyKafkaClient} = require('./utils/dummyKafkaClient');
const {PersonMatchManager} = require('./admin/personMatchManager');
const {OAuthClientCredentialsHelper} = require('./utils/oauthClientCredentialsHelper');
const {R4ArgsParser} = require('./operations/query/r4ArgsParser');
const {McpToolHandler} = require('./mcp/mcpToolHandler');
const {K8sClient} = require('./utils/k8sClient');
const {GlobalIdEnrichmentProvider} = require('./enrich/providers/globalIdEnrichmentProvider');
const {ReferenceGlobalIdHandler} = require('./preSaveHandlers/handlers/referenceGlobalIdHandler');
const {OwnerColumnHandler} = require('./preSaveHandlers/handlers/ownerColumnHandler');
const {HashReferencesEnrichmentProvider} = require('./enrich/providers/hashedReferencesEnrichmentProvider');
const {FhirResourceWriterFactory} = require('./operations/streaming/resourceWriters/fhirResourceWriterFactory');
const {ProaConsentManager} = require('./operations/search/proaConsentManager');
const {CmsConsentManager} = require('./operations/search/cmsConsentManager');
const {CMSManager} = require('./utils/cmsManager');
const {DelegatedAccessManager} = require('./utils/delegatedAccessManager');
const {OperationAccessManager} = require('./utils/operationAccessManager');
const {ResourceOperationAccessProvider} = require('./utils/resourceOperationAccessProvider');
const {DataSharingManager} = require('./operations/search/dataSharingManager');
const {SearchQueryBuilder} = require('./operations/search/searchQueryBuilder');
const {AtlasSearchQueryBuilder} = require('./operations/search/atlasSearchQueryBuilder');
const {MergeValidator} = require('./operations/merge/mergeValidator');
const {ParametersResourceValidator} = require('./operations/merge/validators/parameterResourceValidator');
const {BundleResourceValidator} = require('./operations/merge/validators/bundleResourceValidator');
const {MergeResourceValidator} = require('./operations/merge/validators/mergeResourceValidator');
const {RemoteFhirValidator} = require('./utils/remoteFhirValidator');
const {PostSaveProcessor} = require('./dataLayer/postSaveProcessor');
const {PostSaveHandlerFactory} = require('./dataLayer/postSaveHandlers/postSaveHandlerFactory');
const {ConsentCacheInvalidationHandler} = require('./dataLayer/postSaveHandlers/handlers/consentCacheInvalidationHandler');
const {ProfileUrlMapper} = require('./utils/profileMapper');
const {ReferenceQueryRewriter} = require('./queryRewriters/rewriters/referenceQueryRewriter');
const {ChainedSearchQueryRewriter} = require('./queryRewriters/rewriters/chainedSearchQueryRewriter');
const {GroupMemberQueryRewriter} = require('./queryRewriters/rewriters/groupMemberQueryRewriter');
const {PatientScopeManager} = require('./operations/security/patientScopeManager');
const {WriteAllowedByScopesValidator} = require('./operations/merge/validators/writeAllowedByScopesValidator');
const {PatientQueryCreator} = require('./operations/common/patientQueryCreator');
const {SearchParametersManager} = require('./searchParameters/searchParametersManager');
const {ClinicalNoteSearchClient} = require('./utils/clinicalNoteSearchClient');
const {ClinicalNoteTextRetriever} = require('./utils/clinicalNoteTextRetriever');
const {DatabaseExportManager} = require('./dataLayer/databaseExportManager');
const {ExportOperation} = require('./operations/export/export');
const {ExportManager} = require('./operations/export/exportManager');
const {ExportByIdOperation} = require('./operations/export/exportById');
const {AdminExportManager} = require('./admin/adminExportManager');
const {BulkExportEventProducer} = require('./utils/bulkExportEventProducer');
const {ImportOperation} = require('./operations/import/import');
const {BulkImportEventProducer} = require('./operations/asyncJobs/bulkImport/bulkImportEventProducer');
const {BulkImportHandler} = require('./operations/asyncJobs/bulkImport/handler');
const {BulkImportTaskStateMachine} = require('./operations/asyncJobs/bulkImport/bulkImportTaskStateMachine');
const {KafkaEventDispatcher} = require('./operations/common/kafkaEventDispatcher');
const {S3NdjsonReader} = require('./operations/asyncJobs/bulkImport/s3NdjsonReader');
const {KafkaClientV2, getKafkaCompressionType} = require('./utils/kafkaClientV2');
const {DummyKafkaClientV2} = require('./utils/dummyKafkaClientV2');
const {S3Client} = require('./utils/s3Client');
const {CLOUD_STORAGE_CLIENTS} = require('./constants');
const {MetaUuidEnrichmentProvider} = require('./enrich/providers/metaUuidEnrichmentProvider');
const {GroupMemberEnrichmentProvider} = require('./enrich/providers/groupMemberEnrichmentProvider');
const {GroupExtendedTagEnrichmentProvider} = require('./enrich/providers/groupExtendedTagEnrichmentProvider');
const {CompositionSectionFilterEnrichmentProvider} = require('./enrich/providers/compositionSectionFilterEnrichmentProvider');
const {DataViewControlCompositionEnrichmentProvider} = require('./enrich/providers/dataViewControlCompositionEnrichmentProvider');
const {EverythingHelper} = require('./operations/everything/everythingHelper');
const {EverythingRelatedResourcesMapper} = require('./operations/everything/everythingRelatedResourcesMapper');
const {SummaryOperation} = require("./operations/summary/summary");
const {CustomTracer} = require('./utils/customTracer');
const {MyJwtStrategy} = require("./strategies/jwt.bearer.strategy");
const {READ, DELETE} = require('./constants').OPERATIONS;
const {AuthService} = require("./strategies/authService");
const {WellKnownConfigurationManager} = require("./utils/wellKnownConfiguration/wellKnownConfigurationManager");
const { PatientDataViewControlManager } = require('./utils/patientDataViewController');
const { PatientDataViewControlExclusion } = require('./utils/patientDataViewControlExclusion');
const { RemoveHelper } = require('./operations/remove/removeHelper');
const { FhirOperationUsageEventProducer } = require('./utils/fhirOperationUsageEventProducer');
const { CompositionGenerationEventProducer } = require('./utils/compositionGenerationEventProducer');
const { CronTasksProcessor } = require('./utils/cronTasksProcessor');
const { PatientPersonDataChangeEventProducer } = require('./utils/patientPersonDataChangeEventProducer');
const { RedisClient } = require('./utils/redisClient');
const { RedisStreamManager } = require('./utils/redisStreamManager');
const { RedisManager } = require('./utils/redisManager');
const { FhirCacheKeyManager } = require('./utils/fhirCacheKeyManager');
const { SummaryCacheKeyGenerator } = require('./operations/summary/summaryCacheKeyGenerator');
const { DelegatedAccessRulesManager } = require('./utils/delegatedAccessRulesManager');
const { DelegatedAccessScopeManager } = require('./operations/security/delegatedAccessScopeManager');
const { MongoBulkWriteExecutor } = require('./dataLayer/bulkWriteExecutors/mongoBulkWriteExecutor');
const { WritePipelineSwitch } = require('./operations/writePipeline/writePipelineSwitch');
const { WritePipeline } = require('./operations/writePipeline/writePipeline');
const { ScopeCheckStep } = require('./operations/writePipeline/steps/scopeCheckStep');
const { IdentifyStep } = require('./operations/writePipeline/steps/identifyStep');
const { FindExistingStep } = require('./operations/writePipeline/steps/findExistingStep');
const { ValidateNewResourceStep } = require('./operations/writePipeline/steps/validateNewResourceStep');
const { SourceIdentityResolver } = require('./operations/writePipeline/steps/identify/sourceIdentityResolver');
const { UrlIdentityResolver } = require('./operations/writePipeline/steps/identify/urlIdentityResolver');
const { BulkPreloadLoader } = require('./operations/writePipeline/steps/load/bulkPreloadLoader');
const { SearchExistingLoader } = require('./operations/writePipeline/steps/load/searchExistingLoader');
const { ViewControlGuardedLoader } = require('./operations/writePipeline/steps/load/viewControlGuardedLoader');
const { VIEW_CONTROL_WRITE_OPERATION } = require('./utils/metrics');
const { AccessFilteredFinder } = require('./operations/writePipeline/steps/load/accessFilteredFinder');
const { AdminTargetLoader } = require('./operations/writePipeline/steps/load/adminTargetLoader');
const { PrepareBodyStep } = require('./operations/writePipeline/steps/prepareBodyStep');
const { ValidateIncomingStep } = require('./operations/writePipeline/steps/validateIncomingStep');
const { DelegatedAccessCheckStep } = require('./operations/writePipeline/steps/delegatedAccessCheckStep');
const { AccessCheckStep } = require('./operations/writePipeline/steps/accessCheckStep');
const { IncomingAndStoredAccessChecker } = require('./operations/writePipeline/steps/access/incomingAndStoredAccessChecker');
const { AccessTagChangeChecker } = require('./operations/writePipeline/steps/access/accessTagChangeChecker');
const { StoredAccessChecker } = require('./operations/writePipeline/steps/access/storedAccessChecker');
const { AdminTargetsAccessChecker } = require('./operations/writePipeline/steps/access/adminTargetsAccessChecker');
const { AdminResultAccessChecker } = require('./operations/writePipeline/steps/access/adminResultAccessChecker');
const { BuildDocumentStep } = require('./operations/writePipeline/steps/buildDocumentStep');
const { SmartMergeBuilder } = require('./operations/writePipeline/steps/build/smartMergeBuilder');
const { InsertBuilder } = require('./operations/writePipeline/steps/build/insertBuilder');
const { ReplaceBuilder } = require('./operations/writePipeline/steps/build/replaceBuilder');
const { PatchBuilder } = require('./operations/writePipeline/steps/build/patchBuilder');
const { AdminBuilder } = require('./operations/writePipeline/steps/build/adminBuilder');
const { ValidateResultStep } = require('./operations/writePipeline/steps/validateResultStep');
const { ValidateAgainstStoredStep } = require('./operations/writePipeline/steps/validateAgainstStoredStep');
const { ValidateUpdateResultStep } = require('./operations/writePipeline/steps/validateUpdateResultStep');
const { AttachmentsStep } = require('./operations/writePipeline/steps/attachmentsStep');
const { NoOpStep } = require('./operations/writePipeline/steps/noOpStep');
const { WriteStep } = require('./operations/writePipeline/steps/writeStep');
const { VersionedWriter } = require('./operations/writePipeline/steps/write/versionedWriter');
const { HttpPreconditionWriter } = require('./operations/writePipeline/steps/write/httpPreconditionWriter');
const { PatchWriter } = require('./operations/writePipeline/steps/write/patchWriter');
const { MERGE_WRITE_PROFILE } = require('./operations/writePipeline/operations/merge/profile');
const { CREATE_WRITE_PROFILE } = require('./operations/writePipeline/operations/create/profile');
const { UPDATE_WRITE_PROFILE } = require('./operations/writePipeline/operations/update/profile');
const { PATCH_WRITE_PROFILE } = require('./operations/writePipeline/operations/patch/profile');
const {
    ADMIN_LINK_WRITE_PROFILE,
    ADMIN_PATIENT_REFERENCE_WRITE_PROFILE
} = require('./operations/writePipeline/operations/admin/profile');
const { IMPORT_WRITE_PROFILE } = require('./operations/writePipeline/operations/import/profile');
const { MergeResponder } = require('./operations/writePipeline/operations/merge/responder');
const { MergeStream } = require('./operations/writePipeline/operations/merge/mergeStream');
const { CreateResponder } = require('./operations/writePipeline/operations/create/responder');
const { UpdateResponder } = require('./operations/writePipeline/operations/update/responder');
const { PatchResponder } = require('./operations/writePipeline/operations/patch/responder');
const { AdminResponder } = require('./operations/writePipeline/operations/admin/responder');
const { ImportResponder } = require('./operations/writePipeline/operations/import/responder');
const { ImportBatchWriter } = require('./operations/writePipeline/operations/import/importBatchWriter');
const { ResourceStructureChecker } = require('./operations/writePipeline/resourceStructureChecker');
const { GroupMemberPatchStrategy } = require('./operations/patch/strategies/groupMemberPatchStrategy');
const { WriteAuditor } = require('./operations/writePipeline/writeAuditor');
const { ClickHouseBulkWriteExecutor } = require('./dataLayer/bulkWriteExecutors/clickHouseBulkWriteExecutor');
const { KafkaClickPipeBulkWriteExecutor } = require('./dataLayer/bulkWriteExecutors/kafkaClickPipeBulkWriteExecutor');
const { HistoryKafkaProducer } = require('./dataLayer/historyKafkaProducer');
const { WRITE_STRATEGIES, KAFKA_TOPICS } = require('./constants/clickHouseConstants');
const { ClickHouseSchemaRegistry } = require('./dataLayer/clickHouse/schemaRegistry');
const { GenericClickHouseQueryParser } = require('./dataLayer/clickHouse/genericClickHouseQueryParser');
const { GenericClickHouseQueryBuilder } = require('./dataLayer/builders/genericClickHouseQueryBuilder');
const { GenericClickHouseRepository } = require('./dataLayer/repositories/genericClickHouseRepository');
const { AccessHistoryClickHouseRepository } = require('./dataLayer/repositories/accessHistoryClickHouseRepository');
const { HistoryClickHouseRepository } = require('./dataLayer/repositories/historyClickHouseRepository');
const { HistoryReadRouter } = require('./operations/history/historyReadRouter');
const { AccessHistoryOperation } = require('./operations/accessHistory/accessHistory');
const { BaseSerializer } = require('./fhir/writeSerializers/4_0_0/customSerializers');
const deepcopy = require('deepcopy');

/**
 * Builds a write pipeline step that loads the stored document in bulk and hides what the
 * user's view control Consent hides, counted under the given operation label
 * @param {SimpleContainer} c
 * @param {{operation: string, prepareResponse?: boolean, idFromItem?: boolean}} options
 * @return {FindExistingStep}
 */
function buildBulkViewControlStep (c, { operation, prepareResponse, idFromItem }) {
    return new FindExistingStep({
        existingResourceLoader: new ViewControlGuardedLoader({
            existingResourceLoader: new BulkPreloadLoader({
                databaseBulkLoader: c.databaseBulkLoader,
                databaseQueryFactory: c.databaseQueryFactory
            }),
            patientDataViewControlExclusion: c.patientDataViewControlExclusion,
            operation,
            prepareResponse,
            idFromItem
        })
    });
}

/**
 * Creates a container and sets up all the services
 * @return {SimpleContainer}
 */
const createContainer = function () {
    // Note: the order of registration does NOT matter since everything is lazy evaluated
    const container = new SimpleContainer();

    container.register('configManager', () => {
        const configManager = new ConfigManager();
        // Every serializer in src/fhir/writeSerializers/4_0_0/ reads BaseSerializer.configManager
        // (a static field, not something SimpleContainer wires per-instance), most notably
        // CodingSerializer.writeSerialize. Wiring it here -- as a side effect of this factory,
        // triggered lazily whenever anything first touches container.configManager, rather than
        // an eager read right after registration -- means every createContainer() consumer gets
        // it automatically without its own BaseSerializer.setConfigManager(...) call. Deliberately
        // NOT read eagerly here: SimpleContainer.register() memoizes on first access, so eagerly
        // reading container.configManager would permanently lock in this instance and silently
        // defeat src/tests/integration/createTestContainer.js's fnUpdateContainer pattern, which re-registers
        // this exact factory with a test-specific ConfigManager subclass (used by 40+ test files)
        // -- src/tests/integration/common.js's own explicit setConfigManager call after that override runs is
        // what covers the mocked case.
        BaseSerializer.setConfigManager(configManager);
        return configManager;
    });

    container.register('kafkaClient', (c) => c.configManager.kafkaEnableEvents
        ? new KafkaClient({configManager: c.configManager})
        : new DummyKafkaClient({configManager: c.configManager})
    );

    container.register('scopesManager', (c) => new ScopesManager({
        configManager: c.configManager,
        patientFilterManager: c.patientFilterManager
    }));

    container.register('requestSpecificCache', () => new RequestSpecificCache());

    container.register('patientFilterManager', (c) => new PatientFilterManager());

    container.register('enrichmentManager', (c) => new EnrichmentManager({
        enrichmentProviders: [
            new IdEnrichmentProvider(),
            c.identifierEnrichmentProvider,
            new GlobalIdEnrichmentProvider(),
            new ProxyPatientReferenceEnrichmentProvider({
                configManager: c.configManager
            }),
            new HashReferencesEnrichmentProvider(),
            new MetaUuidEnrichmentProvider(),
            c.compositionSectionFilterEnrichmentProvider,
            c.dataViewControlCompositionEnrichmentProvider,
            new GroupMemberEnrichmentProvider({
                clickHouseClientManager: c.clickHouseClientManager,
                configManager: c.configManager
            }),
            c.groupExtendedTagEnrichmentProvider
        ]
    }));
    container.register('identifierEnrichmentProvider', (c) => new IdentifierEnrichmentProvider({
        fhirTypesManager: c.fhirTypesManager
    }));
    container.register('groupExtendedTagEnrichmentProvider', () => new GroupExtendedTagEnrichmentProvider());
    container.register('compositionSectionFilterEnrichmentProvider', (c) => new CompositionSectionFilterEnrichmentProvider({
        configManager: c.configManager
    }));
    container.register('dataViewControlCompositionEnrichmentProvider', () => new DataViewControlCompositionEnrichmentProvider());
    container.register('clinicalNoteTextRetriever', (c) => new ClinicalNoteTextRetriever({
        mongoDatabaseManager: c.mongoDatabaseManager,
        configManager: c.configManager
    }));
    container.register('resourcePreparer', (c) => new ResourcePreparer(
        {
            scopesManager: c.scopesManager,
            accessIndexManager: c.accessIndexManager,
            enrichmentManager: c.enrichmentManager,
            resourceManager: c.resourceManager,
            identifierEnrichmentProvider: c.identifierEnrichmentProvider,
            compositionSectionFilterEnrichmentProvider: c.compositionSectionFilterEnrichmentProvider,
            groupExtendedTagEnrichmentProvider: c.groupExtendedTagEnrichmentProvider,
            dataViewControlCompositionEnrichmentProvider: c.dataViewControlCompositionEnrichmentProvider
        }
    ));
    container.register('preSaveManager', (c) => new PreSaveManager({
        preSaveHandlers: [
            // Validate Group invariants early (fail fast)
            new GroupInvariantHandler({ configManager: c.configManager }),
            // Note: Group.member array stripping is now handled in databaseBulkInserter
            // before preSaveManager is called, to ensure proper write ordering with ClickHouse
            new DateColumnHandler(),
            new SourceIdColumnHandler(),
            new AccessColumnHandler(),
            new OwnerColumnHandler({ configManager: c.configManager }),
            c.sourceAssigningAuthorityColumnHandler,
            new UnclassifiedSensitivityTagHandler({ configManager: c.configManager }),
            // UuidColumnHandler MUST come after SourceAssigningAuthorityColumnHandler since
            // it uses sourceAssigningAuthority value
            c.uuidColumnHandler,
            // ReferenceGlobalIdHandler should come after SourceAssigningAuthorityColumnHandler and UuidColumnHandler
            new ReferenceGlobalIdHandler()
        ]
    }));
    container.register('groupMemberMerger', (c) => new GroupMemberMerger({ configManager: c.configManager }));
    container.register('sourceAssigningAuthorityColumnHandler', (c) => new SourceAssigningAuthorityColumnHandler({ configManager: c.configManager }));
    container.register('ownerColumnHandler', (c) => new OwnerColumnHandler({ configManager: c.configManager }));
    container.register('uuidColumnHandler', (_c) => new UuidColumnHandler());
    container.register('resourceMerger', (c) => new ResourceMerger({
        preSaveManager: c.preSaveManager,
        configManager: c.configManager,
        groupMemberMerger: c.groupMemberMerger
    }));
    container.register('delegatedAccessRulesManager', (c) => new DelegatedAccessRulesManager({
        configManager: c.configManager,
        databaseQueryFactory: c.databaseQueryFactory,
        customTracer: c.customTracer
    }));
    container.register('delegatedAccessScopeManager', (c) => new DelegatedAccessScopeManager({
        delegatedAccessRulesManager: c.delegatedAccessRulesManager,
        configManager: c.configManager
    }));
    container.register('scopesValidator', (c) => new ScopesValidator({
        scopesManager: c.scopesManager,
        fhirLoggingManager: c.fhirLoggingManager,
        configManager: c.configManager,
        patientScopeManager: c.patientScopeManager,
        preSaveManager: c.preSaveManager,
        delegatedAccessScopeManager: c.delegatedAccessScopeManager
    }));
    container.register('profileUrlMapper', (_c) => new ProfileUrlMapper());

    container.register('remoteFhirValidator', (c) => new RemoteFhirValidator(
        {
            configManager: c.configManager,
            profileUrlMapper: c.profileUrlMapper
        }
    ));
    container.register('resourceValidator', (c) => new ResourceValidator(
        {
            configManager: c.configManager,
            remoteFhirValidator: c.remoteFhirValidator,
            databaseQueryFactory: c.databaseQueryFactory,
            databaseUpdateFactory: c.databaseUpdateFactory,
            scopesManager: c.scopesManager,
            patientFilterManager: c.patientFilterManager
        }
    ));
    container.register('fhirLoggingManager', (c) => new FhirLoggingManager({
        scopesManager: c.scopesManager,
        imageVersion: getImageVersion()
    }));
    container.register('changeEventProducer', (c) => new ChangeEventProducer(
        {
            kafkaClient: c.kafkaClient,
            resourceManager: c.resourceManager,
            fhirResourceChangeTopic: process.env.KAFKA_RESOURCE_CHANGE_TOPIC || 'business.events',
            configManager: c.configManager
        }
    ));
    container.register('patientPersonDataChangeEventProducer', (c) => new PatientPersonDataChangeEventProducer(
        {
            kafkaClient: c.kafkaClient,
            configManager: c.configManager,
            patientFilterManager: c.patientFilterManager,
            databaseQueryFactory: c.databaseQueryFactory
        }
    ));
    container.register('bulkExportEventProducer', (c) => new BulkExportEventProducer(
        {
            kafkaClient: c.kafkaClient,
            fhirBulkExportEventTopic: process.env.KAFKA_BULK_EXPORT_EVENT_TOPIC || 'fhir.bulk_export.events',
            configManager: c.configManager
        }
    ));
    container.register('fhirOperationUsageEventProducer', (c) => new FhirOperationUsageEventProducer({
       configManager: c.configManager,
       fhirOperationAccessEventTopic: process.env.KAFKA_FHIR_OPERATION_USAGE_EVENT_TOPIC || 'fhir.operation.usage.events',
       kafkaClient: c.kafkaClient
    }));
    container.register('compositionGenerationEventProducer', (c) => new CompositionGenerationEventProducer({
       configManager: c.configManager,
       compositionGenerateTopic: process.env.KAFKA_COMPOSITION_GENERATE_TOPIC || 'composition.generate',
       kafkaClientV2: c.kafkaClientV2
    }));

    container.register('searchQueryBuilder', (c) => new SearchQueryBuilder({
        r4SearchQueryCreator: c.r4SearchQueryCreator
    }));
    container.register('atlasSearchQueryBuilder', (c) => new AtlasSearchQueryBuilder({
        configManager: c.configManager
    }));
    container.register('proaConsentManager', (c) => new ProaConsentManager({
        databaseQueryFactory: c.databaseQueryFactory,
        configManager: c.configManager
    }));
    container.register('cmsConsentManager', (c) => new CmsConsentManager({
        databaseQueryFactory: c.databaseQueryFactory
    }));
    container.register('cmsManager', (c) => new CMSManager({
        configManager: c.configManager
    }));
    container.register('delegatedAccessManager', (c) => new DelegatedAccessManager({
        configManager: c.configManager,
        writePipelineSwitch: c.writePipelineSwitch
    }));
    container.register('resourceOperationAccessProvider', () => new ResourceOperationAccessProvider());
    container.register('accessManager', (c) => new OperationAccessManager({
        accessProviders: [
            c.cmsManager,
            c.delegatedAccessManager,
            c.resourceOperationAccessProvider
        ]
    }));
    container.register('dataSharingManager', (c) => new DataSharingManager({
        databaseQueryFactory: c.databaseQueryFactory,
        configManager: c.configManager,
        patientFilterManager: c.patientFilterManager,
        searchQueryBuilder: c.searchQueryBuilder,
        bwellPersonFinder: c.bwellPersonFinder,
        proaConsentManager: c.proaConsentManager,
        cmsConsentManager: c.cmsConsentManager,
        requestSpecificCache: c.requestSpecificCache,
        delegatedAccessRulesManager: c.delegatedAccessRulesManager
    }));
    container.register('indexProvider', (c) => new IndexProvider({
        configManager: c.configManager
    }));
    container.register('mongoDatabaseManager', (c) => new MongoDatabaseManager({
        configManager: c.configManager
    }));
    // Register ClickHouse client manager (if enabled)
    container.register('clickHouseClientManager', (c) => {
        if (c.configManager.enableClickHouse) {
            const { ClickHouseClientManager } = require('./utils/clickHouseClientManager');
            return new ClickHouseClientManager({
                configManager: c.configManager
            });
        }
        return null;
    });
    // Register AccessLog ClickHouse repository (if enabled)
    container.register('accessLogClickHouseRepository', (c) => {
        if (c.configManager.enableAccessLogsClickHouse && c.clickHouseClientManager) {
            const { AccessLogClickHouseRepository } = require('./dataLayer/repositories/accessLogClickHouseRepository');
            return new AccessLogClickHouseRepository({
                clickHouseClientManager: c.clickHouseClientManager
            });
        }
        return null;
    });
    // Register AccessLog ClickHouse writer (if repository available)
    container.register('accessLogClickHouseWriter', (c) => {
        if (c.accessLogClickHouseRepository) {
            const { AccessLogClickHouseWriter } = require('./utils/accessLogClickHouseWriter');
            const { AccessLogTransformer } = require('./dataLayer/clickHouse/accessLogTransformer');
            return new AccessLogClickHouseWriter({
                accessLogClickHouseRepository: c.accessLogClickHouseRepository,
                accessLogTransformer: new AccessLogTransformer()
            });
        }
        return null;
    });
    container.register('accessHistoryClickHouseRepository', (c) => {
        if (c.clickHouseClientManager) {
            return new AccessHistoryClickHouseRepository({
                clickHouseClientManager: c.clickHouseClientManager
            });
        }
        return null;
    });
    container.register('historyReadRouter', (c) => new HistoryReadRouter({ configManager: c.configManager }));
    container.register('historyClickHouseRepository', (c) => {
        if (c.clickHouseClientManager) {
            return new HistoryClickHouseRepository({
                clickHouseClientManager: c.clickHouseClientManager
            });
        }
        return null;
    });
    container.register('indexManager', (c) => new IndexManager(
        {
            indexProvider: c.indexProvider,
            mongoDatabaseManager: c.mongoDatabaseManager
        })
    );
    container.register('valueSetManager', (c) => new ValueSetManager(
        {
            databaseQueryFactory: c.databaseQueryFactory
        }));
    container.register('resourceLocatorFactory', (c) => new ResourceLocatorFactory(
        {
            mongoDatabaseManager: c.mongoDatabaseManager
        }));
    // Register storage provider factory
    container.register('storageProviderFactory', (c) => {
        const { StorageProviderFactory } = require('./dataLayer/providers/storageProviderFactory');
        return new StorageProviderFactory({
            resourceLocatorFactory: c.resourceLocatorFactory,
            clickHouseClientManager: c.clickHouseClientManager,
            databaseAttachmentManager: c.databaseAttachmentManager,
            configManager: c.configManager,
            genericClickHouseRepository: c.genericClickHouseRepository,
            schemaRegistry: c.clickHouseSchemaRegistry
        });
    });

    container.register('databaseQueryFactory', (c) => new DatabaseQueryFactory(
        {
            resourceLocatorFactory: c.resourceLocatorFactory,
            storageProviderFactory: c.storageProviderFactory
        }));
    container.register('databaseHistoryFactory', (c) => new DatabaseHistoryFactory(
        {
            resourceLocatorFactory: c.resourceLocatorFactory
        }));
    container.register('databaseUpdateFactory', (c) => new DatabaseUpdateFactory(
        {
            resourceLocatorFactory: c.resourceLocatorFactory,
            resourceMerger: c.resourceMerger,
            preSaveManager: c.preSaveManager,
            databaseQueryFactory: c.databaseQueryFactory,
            configManager: c.configManager,
            base64DataManager: c.base64DataManager
        }));

    container.register('resourceManager', (c) => new ResourceManager(
        {
            searchParametersManager: c.searchParametersManager
        }));
    container.register('indexHinter', (c) => new IndexHinter({
        indexProvider: c.indexProvider
    }));
    container.register('personToPatientIdsExpander', (c) => new PersonToPatientIdsExpander({
        databaseQueryFactory: c.databaseQueryFactory,
        scopesManager: c.scopesManager,
        securityTagManager: c.securityTagManager,
        configManager: c.configManager
    }));

    container.register('groupMemberQueryRewriter', (c) => new GroupMemberQueryRewriter({
        configManager: c.configManager,
        mongoGroupMemberRepository: c.mongoGroupMemberRepository
    }));

    container.register('queryRewriterManager', (c) => new QueryRewriterManager({
        queryRewriters: [
            new ReferenceQueryRewriter(),
            new ChainedSearchQueryRewriter()
        ],
        operationSpecificQueryRewriters: {
            [READ]: [
                new PatientProxyQueryRewriter({
                    personToPatientIdsExpander: c.personToPatientIdsExpander,
                    configManager: c.configManager,
                    requestSpecificCache: c.requestSpecificCache
                }),
                c.groupMemberQueryRewriter
            ],
            // DELETE /Group?member=X must delete the same Groups GET returns, extended ones
            // included. Only the member rewrite applies: patient-proxy expansion stays READ-only.
            [DELETE]: [c.groupMemberQueryRewriter]
        }
    }));

    container.register('patientScopeManager', (c) => new PatientScopeManager(
        {
            databaseQueryFactory: c.databaseQueryFactory,
            personToPatientIdsExpander: c.personToPatientIdsExpander,
            scopesManager: c.scopesManager,
            patientFilterManager: c.patientFilterManager
        }
    ));

    container.register('clinicalNoteSearchClient', (c) => new ClinicalNoteSearchClient({
        mongoDatabaseManager: c.mongoDatabaseManager,
        configManager: c.configManager
    }));

    container.register('searchManager', (c) => new SearchManager(
            {
                databaseQueryFactory: c.databaseQueryFactory,
                resourceLocatorFactory: c.resourceLocatorFactory,
                securityTagManager: c.securityTagManager,
                resourcePreparer: c.resourcePreparer,
                indexHinter: c.indexHinter,
                r4SearchQueryCreator: c.r4SearchQueryCreator,
                configManager: c.configManager,
                queryRewriterManager: c.queryRewriterManager,
                scopesManager: c.scopesManager,
                databaseAttachmentManager: c.databaseAttachmentManager,
                base64DataManager: c.base64DataManager,
                fhirResourceWriterFactory: c.fhirResourceWriterFactory,
                dataSharingManager: c.dataSharingManager,
                searchQueryBuilder: c.searchQueryBuilder,
                atlasSearchQueryBuilder: c.atlasSearchQueryBuilder,
                patientScopeManager: c.patientScopeManager,
                patientQueryCreator: c.patientQueryCreator,
                searchParametersManager: c.searchParametersManager,
                clinicalNoteSearchClient: c.clinicalNoteSearchClient
            }
        )
    );

    container.register('securityTagManager', (c) => new SecurityTagManager(
        {
            scopesManager: c.scopesManager,
            accessIndexManager: c.accessIndexManager,
            patientFilterManager: c.patientFilterManager,
            r4SearchQueryCreator: c.r4SearchQueryCreator
        }));

    container.register('mergeManager', (c) => new MergeManager(
            {
                attachmentScanManager: c.attachmentScanManager,
                databaseQueryFactory: c.databaseQueryFactory,
                auditLogger: c.auditLogger,
                databaseBulkInserter: c.fastDatabaseBulkInserter,
                databaseBulkLoader: c.databaseBulkLoader,
                scopesManager: c.scopesManager,
                scopesValidator: c.scopesValidator,
                resourceMerger: c.resourceMerger,
                resourceValidator: c.resourceValidator,
                preSaveManager: c.preSaveManager,
                configManager: c.configManager,
                databaseAttachmentManager: c.databaseAttachmentManager,
                base64DataManager: c.base64DataManager,
                postRequestProcessor: c.postRequestProcessor,
                groupMemberMerger: c.groupMemberMerger,
                patientDataViewControlExclusion: c.patientDataViewControlExclusion
            }
        )
    );

    container.register('writeAllowedByScopesValidator', (c) => new WriteAllowedByScopesValidator({
        scopesValidator: c.scopesValidator,
        databaseBulkLoader: c.databaseBulkLoader
    }));

    container.register('mergeValidator', (c) => new MergeValidator(
        {
            validators: [
                new BundleResourceValidator(),
                new ParametersResourceValidator(),
                new MergeResourceValidator({
                    mergeManager: c.mergeManager,
                    databaseBulkLoader: c.databaseBulkLoader,
                    configManager: c.configManager,
                    resourceValidator: c.resourceValidator,
                    sourceAssigningAuthorityColumnHandler: c.sourceAssigningAuthorityColumnHandler,
                    uuidColumnHandler: c.uuidColumnHandler,
                    customTracer: c.customTracer
                }),
                c.writeAllowedByScopesValidator
            ],
            customTracer: c.customTracer
        }
    ));

    // ClickHouse-only resource infrastructure
    container.register('clickHouseSchemaRegistry', (c) => {
        const registry = new ClickHouseSchemaRegistry();
        // Route AuditEvent writes through Kafka -> ClickPipes when the flag is on and the
        // V2 Kafka cluster is enabled. This is driven solely by ENABLE_AUDIT_EVENT_CLICKPIPE
        // and is independent of CLICKHOUSE_ONLY_RESOURCES (which only governs the direct
        // SYNC_DIRECT write path and the ClickHouse read path). A disabled V2 client would
        // silently drop audits, hence the kafkaV2EnableEvents guard.
        const useClickPipe = c.configManager.enableAuditEventClickPipe
            && c.configManager.kafkaV2EnableEvents;
        const useSyncDirect = c.configManager.clickHouseOnlyResources.includes('AuditEvent');
        if (useClickPipe || useSyncDirect) {
            const { getAuditEventClickHouseSchema } = require('./dataLayer/clickHouse/auditEventClickHouseSchema');
            registry.registerSchema('AuditEvent', getAuditEventClickHouseSchema({
                writeStrategy: useClickPipe ? WRITE_STRATEGIES.KAFKA_CLICKPIPE : WRITE_STRATEGIES.SYNC_DIRECT,
                kafkaTopic: useClickPipe ? KAFKA_TOPICS.AUDIT_EVENT : null
            }));
        }
        return registry;
    });
    container.register('genericClickHouseQueryParser', () => new GenericClickHouseQueryParser());
    container.register('genericClickHouseQueryBuilder', () => new GenericClickHouseQueryBuilder());
    container.register('genericClickHouseRepository', (c) => {
        if (!c.clickHouseClientManager) return null;
        return new GenericClickHouseRepository({
            clickHouseClientManager: c.clickHouseClientManager,
            schemaRegistry: c.clickHouseSchemaRegistry,
            queryParser: c.genericClickHouseQueryParser,
            queryBuilder: c.genericClickHouseQueryBuilder
        });
    });

    container.register('clickHouseBulkWriteExecutor', (c) => {
        if (!c.genericClickHouseRepository) return null;
        return new ClickHouseBulkWriteExecutor({
            genericClickHouseRepository: c.genericClickHouseRepository,
            schemaRegistry: c.clickHouseSchemaRegistry,
            postSaveProcessor: c.postSaveProcessor,
            fallbackExecutor: c.fastMongoBulkWriteExecutor
        });
    });

    container.register('kafkaClickPipeBulkWriteExecutor', (c) => {
        // Same gate as the KAFKA_CLICKPIPE schema registration above: when off, no schema
        // uses KAFKA_CLICKPIPE, so this resolves to null and is filtered out of the
        // executor arrays. Gating here also keeps a bad ClickPipe config value from
        // breaking every bulk inserter while the feature is disabled.
        if (!(c.configManager.enableAuditEventClickPipe && c.configManager.kafkaV2EnableEvents)) return null;
        return new KafkaClickPipeBulkWriteExecutor({
            kafkaClientV2: c.kafkaClientV2,
            schemaRegistry: c.clickHouseSchemaRegistry,
            fallbackExecutor: c.fastMongoBulkWriteExecutor,
            batchSize: c.configManager.auditEventClickPipeBatchSize,
            compression: getKafkaCompressionType(c.configManager.kafkaProducerCompression),
            produceTimeoutMs: c.configManager.kafkaProducerTimeoutMs
        });
    });

    container.register('historyKafkaProducer', (c) => new HistoryKafkaProducer({
        configManager: c.configManager,
        kafkaClientV2: c.kafkaClientV2
    }));

    container.register('writePipelineSwitch', (c) => new WritePipelineSwitch({
        configManager: c.configManager
    }));

    container.register('groupMemberPatchStrategy', (c) => new GroupMemberPatchStrategy({
        postSaveHandlerFactory: c.postSaveHandlerFactory,
        configManager: c.configManager,
        resourceMerger: c.resourceMerger,
        databaseBulkInserter: c.fastDatabaseBulkInserter,
        mongoGroupMemberRepository: c.mongoGroupMemberRepository
    }));

    container.register('writeAuditor', (c) => new WriteAuditor({
        auditLogger: c.auditLogger,
        postRequestProcessor: c.postRequestProcessor
    }));

    container.register('accessFilteredFinder', (c) => new AccessFilteredFinder({
        searchManager: c.searchManager,
        databaseQueryFactory: c.databaseQueryFactory,
        configManager: c.configManager
    }));

    container.register('adminTargetLoader', (c) => new AdminTargetLoader({
        accessFilteredFinder: c.accessFilteredFinder,
        r4ArgsParser: c.r4ArgsParser
    }));

    container.register('adminTargetsAccessChecker', (c) => new AdminTargetsAccessChecker({
        storedAccessChecker: new StoredAccessChecker({ scopesValidator: c.scopesValidator }),
        scopesValidator: c.scopesValidator
    }));

    container.register('adminResultAccessChecker', (c) => new AdminResultAccessChecker({
        scopesValidator: c.scopesValidator,
        accessTagChangeChecker: new AccessTagChangeChecker({ scopesValidator: c.scopesValidator })
    }));

    container.register('adminBuilder', (c) => new AdminBuilder({
        insertBuilder: new InsertBuilder({ groupMemberMerger: c.groupMemberMerger }),
        smartMergeBuilder: new SmartMergeBuilder({
            attachmentScanManager: c.attachmentScanManager,
            preSaveManager: c.preSaveManager,
            resourceMerger: c.resourceMerger,
            configManager: c.configManager,
            databaseAttachmentManager: c.databaseAttachmentManager,
            base64DataManager: c.base64DataManager,
            groupMemberMerger: c.groupMemberMerger
        }),
        replaceBuilder: new ReplaceBuilder({
            attachmentScanManager: c.attachmentScanManager,
            resourceMerger: c.resourceMerger,
            databaseAttachmentManager: c.databaseAttachmentManager,
            base64DataManager: c.base64DataManager,
            postSaveHandlerFactory: c.postSaveHandlerFactory,
            insertBuilder: new InsertBuilder({ groupMemberMerger: c.groupMemberMerger }),
            groupMemberMerger: c.groupMemberMerger
        }),
        patientFilterManager: c.patientFilterManager,
        databaseAttachmentManager: c.databaseAttachmentManager,
        base64DataManager: c.base64DataManager,
        resourceValidator: c.resourceValidator
    }));

    container.register('writePipeline', (c) => new WritePipeline({
        scopeCheckStep: new ScopeCheckStep({ scopesValidator: c.scopesValidator }),
        identifyStep: new IdentifyStep({
            identityResolver: new SourceIdentityResolver({
                sourceAssigningAuthorityColumnHandler: c.sourceAssigningAuthorityColumnHandler,
                uuidColumnHandler: c.uuidColumnHandler
            })
        }),
        prepareBodyStep: new PrepareBodyStep(),
        validateIncomingStep: new ValidateIncomingStep({ resourceValidator: c.resourceValidator }),
        findExistingStep: new FindExistingStep({
            existingResourceLoader: new BulkPreloadLoader({
                databaseBulkLoader: c.databaseBulkLoader,
                databaseQueryFactory: c.databaseQueryFactory
            })
        }),
        validateNewResourceStep: new ValidateNewResourceStep({
            resourceValidator: c.resourceValidator
        }),
        delegatedAccessCheckStep: new DelegatedAccessCheckStep({
            delegatedAccessRulesManager: c.delegatedAccessRulesManager,
            scopesValidator: c.scopesValidator
        }),
        accessCheckStep: new AccessCheckStep({
            accessChecker: new IncomingAndStoredAccessChecker({
                writeAllowedByScopesValidator: c.writeAllowedByScopesValidator
            })
        }),
        validateAgainstStoredStep: new ValidateAgainstStoredStep({
            resourceValidator: c.resourceValidator,
            configManager: c.configManager
        }),
        buildDocumentStep: new BuildDocumentStep({
            builder: new SmartMergeBuilder({
                attachmentScanManager: c.attachmentScanManager,
                preSaveManager: c.preSaveManager,
                resourceMerger: c.resourceMerger,
                configManager: c.configManager,
                databaseAttachmentManager: c.databaseAttachmentManager,
                base64DataManager: c.base64DataManager,
                groupMemberMerger: c.groupMemberMerger
            }),
            configManager: c.configManager
        }),
        validateResultStep: new ValidateResultStep({
            resourceValidator: c.resourceValidator,
            configManager: c.configManager
        }),
        accessOnResultStep: new AccessCheckStep({
            accessChecker: new AccessTagChangeChecker({ scopesValidator: c.scopesValidator })
        }),
        attachmentsStep: new AttachmentsStep({
            attachmentScanManager: c.attachmentScanManager,
            preSaveManager: c.preSaveManager,
            databaseAttachmentManager: c.databaseAttachmentManager,
            base64DataManager: c.base64DataManager,
            configManager: c.configManager
        }),
        noOpStep: new NoOpStep(),
        writeStep: new WriteStep({
            writer: new VersionedWriter({ databaseBulkInserter: c.fastDatabaseBulkInserter }),
            configManager: c.configManager
        }),
        stepVariants: {
            findExisting: {
                search: new FindExistingStep({
                    existingResourceLoader: new SearchExistingLoader({
                        searchManager: c.searchManager,
                        databaseQueryFactory: c.databaseQueryFactory,
                        configManager: c.configManager,
                        patientDataViewControlExclusion: c.patientDataViewControlExclusion,
                        operation: VIEW_CONTROL_WRITE_OPERATION.PATCH
                    })
                }),
                // PUT's stored-document loader with the view control guard
                bulkViewControl: buildBulkViewControlStep(c, {
                    operation: VIEW_CONTROL_WRITE_OPERATION.UPDATE,
                    prepareResponse: true
                }),
                // `$merge`'s stored-document loader: the same guard, counted under its own operation label
                bulkViewControlMerge: buildBulkViewControlStep(c, {
                    operation: VIEW_CONTROL_WRITE_OPERATION.MERGE,
                    idFromItem: true
                }),
                adminTargets: new FindExistingStep({ existingResourceLoader: c.adminTargetLoader })
            },
            identify: {
                url: new IdentifyStep({
                    identityResolver: new UrlIdentityResolver({
                        resourceValidator: c.resourceValidator,
                        sourceAssigningAuthorityColumnHandler: c.sourceAssigningAuthorityColumnHandler,
                        uuidColumnHandler: c.uuidColumnHandler
                    })
                })
            },
            accessBeforeBuild: {
                stored: new AccessCheckStep({
                    accessChecker: new StoredAccessChecker({ scopesValidator: c.scopesValidator })
                }),
                adminTargets: new AccessCheckStep({ accessChecker: c.adminTargetsAccessChecker })
            },
            buildDocument: {
                insert: new BuildDocumentStep({
                    builder: new InsertBuilder({ groupMemberMerger: c.groupMemberMerger }),
                    configManager: c.configManager
                }),
                replace: new BuildDocumentStep({
                    builder: new ReplaceBuilder({
                        attachmentScanManager: c.attachmentScanManager,
                        resourceMerger: c.resourceMerger,
                        databaseAttachmentManager: c.databaseAttachmentManager,
                        base64DataManager: c.base64DataManager,
                        postSaveHandlerFactory: c.postSaveHandlerFactory,
                        insertBuilder: new InsertBuilder({ groupMemberMerger: c.groupMemberMerger }),
                        groupMemberMerger: c.groupMemberMerger
                    }),
                    configManager: c.configManager
                }),
                patch: new BuildDocumentStep({
                    builder: new PatchBuilder({
                        resourceMerger: c.resourceMerger,
                        preSaveManager: c.preSaveManager,
                        groupMemberMerger: c.groupMemberMerger,
                        groupMemberPatchStrategy: c.groupMemberPatchStrategy,
                        databaseAttachmentManager: c.databaseAttachmentManager,
                        base64DataManager: c.base64DataManager
                    }),
                    configManager: c.configManager
                }),
                admin: new BuildDocumentStep({
                    builder: c.adminBuilder,
                    configManager: c.configManager
                })
            },
            validateResult: {
                update: new ValidateUpdateResultStep({
                    resourceValidator: c.resourceValidator,
                    configManager: c.configManager
                }),
                adminPatientReference: new ValidateResultStep({
                    resourceValidator: c.resourceValidator,
                    configManager: c.configManager,
                    checkPatientReference: false
                })
            },
            accessOnResult: {
                admin: new AccessCheckStep({ accessChecker: c.adminResultAccessChecker })
            },
            attachments: {
                alwaysCreateNew: new AttachmentsStep({
                    attachmentScanManager: c.attachmentScanManager,
                    preSaveManager: c.preSaveManager,
                    databaseAttachmentManager: c.databaseAttachmentManager,
                    base64DataManager: c.base64DataManager,
                    configManager: c.configManager,
                    alwaysCreateNewBase64: true
                })
            },
            write: {
                httpPreconditions: new WriteStep({
                    writer: new HttpPreconditionWriter({
                        databaseBulkInserter: c.fastDatabaseBulkInserter,
                        configManager: c.configManager,
                        versionedWriter: new VersionedWriter({
                            databaseBulkInserter: c.fastDatabaseBulkInserter
                        })
                    }),
                    configManager: c.configManager
                }),
                patch: new WriteStep({
                    writer: new PatchWriter({
                        databaseBulkInserter: c.fastDatabaseBulkInserter,
                        groupMemberPatchStrategy: c.groupMemberPatchStrategy,
                        mongoGroupMemberRepository: c.mongoGroupMemberRepository,
                        databaseAttachmentManager: c.databaseAttachmentManager,
                        configManager: c.configManager
                    }),
                    configManager: c.configManager
                })
            }
        },
        profiles: [
            MERGE_WRITE_PROFILE,
            CREATE_WRITE_PROFILE,
            UPDATE_WRITE_PROFILE,
            PATCH_WRITE_PROFILE,
            ADMIN_LINK_WRITE_PROFILE,
            ADMIN_PATIENT_REFERENCE_WRITE_PROFILE,
            IMPORT_WRITE_PROFILE
        ],
        databaseBulkInserter: c.fastDatabaseBulkInserter,
        writeAuditor: c.writeAuditor,
        fhirLoggingManager: c.fhirLoggingManager,
        customTracer: c.customTracer
    }));

    container.register('bundleResourceValidator', () => new BundleResourceValidator());

    container.register('parametersResourceValidator', () => new ParametersResourceValidator());

    container.register('resourceStructureChecker', (c) => new ResourceStructureChecker({
        mergeManager: c.mergeManager,
        scopesManager: c.scopesManager
    }));

    container.register('mergeResponder', (c) => new MergeResponder({
        bundleResourceValidator: c.bundleResourceValidator,
        parametersResourceValidator: c.parametersResourceValidator,
        mergeManager: c.mergeManager,
        resourceStructureChecker: c.resourceStructureChecker,
        bundleManager: c.bundleManager
    }));

    container.register('createResponder', (c) => new CreateResponder({
        base64DataManager: c.base64DataManager,
        identifierEnrichmentProvider: c.identifierEnrichmentProvider
    }));

    container.register('updateResponder', (c) => new UpdateResponder({
        base64DataManager: c.base64DataManager,
        databaseAttachmentManager: c.databaseAttachmentManager,
        identifierEnrichmentProvider: c.identifierEnrichmentProvider,
        groupExtendedTagEnrichmentProvider: c.groupExtendedTagEnrichmentProvider,
        patientDataViewControlExclusion: c.patientDataViewControlExclusion
    }));

    container.register('patchResponder', (c) => new PatchResponder({
        base64DataManager: c.base64DataManager,
        databaseAttachmentManager: c.databaseAttachmentManager,
        identifierEnrichmentProvider: c.identifierEnrichmentProvider,
        groupExtendedTagEnrichmentProvider: c.groupExtendedTagEnrichmentProvider,
        patientDataViewControlExclusion: c.patientDataViewControlExclusion
    }));

    container.register('adminResponder', () => new AdminResponder());

    container.register('importResponder', () => new ImportResponder());

    container.register('importBatchWriter', (c) => new ImportBatchWriter({
        writePipeline: c.writePipeline,
        ownerColumnHandler: c.ownerColumnHandler,
        importResponder: c.importResponder,
        resourceStructureChecker: c.resourceStructureChecker,
        customTracer: c.customTracer
    }));

    container.register('mergeStream', (c) => new MergeStream({
        mergeResponder: c.mergeResponder,
        writePipeline: c.writePipeline,
        writeAuditor: c.writeAuditor,
        customTracer: c.customTracer
    }));

    container.register('fastMongoBulkWriteExecutor', (c) => new MongoBulkWriteExecutor({
        resourceLocatorFactory: c.resourceLocatorFactory,
        configManager: c.configManager,
        postSaveProcessor: c.postSaveProcessor,
        postRequestProcessor: c.postRequestProcessor,
        cloneResource: (resource) => deepcopy(resource),
        createUpdateManager: ({resourceType, base_version}) =>
            c.databaseUpdateFactory.createFastDatabaseUpdateManager({resourceType, base_version}),
        base64DataManager: c.base64DataManager
    }));

    container.register('fastDatabaseBulkInserter', (c) => new FastDatabaseBulkInserter(
            {
                postRequestProcessor: c.postRequestProcessor,
                preSaveManager: c.preSaveManager,
                requestSpecificCache: c.requestSpecificCache,
                resourceMerger: c.resourceMerger,
                configManager: c.configManager,
                base64DataManager: c.base64DataManager,
                bulkWriteExecutors: [c.kafkaClickPipeBulkWriteExecutor, c.clickHouseBulkWriteExecutor, c.fastMongoBulkWriteExecutor].filter(Boolean),
                historyKafkaProducer: c.historyKafkaProducer,
                customTracer: c.customTracer
            }
        )
    );
    container.register('databaseBulkLoader', (c) => new DatabaseBulkLoader(
        {
            databaseQueryFactory: c.databaseQueryFactory,
            requestSpecificCache: c.requestSpecificCache
        }));
    container.register('postRequestProcessor', (c) => new PostRequestProcessor(
        {
            requestSpecificCache: c.requestSpecificCache
        }));
    container.register('auditLogger', (c) => new AuditLogger(
            {
                postRequestProcessor: c.postRequestProcessor,
                databaseBulkInserter: c.fastDatabaseBulkInserter,
                preSaveManager: c.preSaveManager,
                configManager: c.configManager
            }
        )
    );
    container.register('accessLogger', (c) => new AccessLogger(
            {
                fhirOperationsManager: c.fhirOperationsManager,
                imageVersion: getImageVersion(),
                configManager: c.configManager,
                databaseBulkInserter: c.fastDatabaseBulkInserter,
                accessLogClickHouseWriter: c.accessLogClickHouseWriter
            }
        )
    );
    container.register('cronTasksProcessor', (c) => new CronTasksProcessor(
            {
                postSaveProcessor: c.postSaveProcessor,
                auditLogger: c.auditLogger,
                accessLogger: c.accessLogger,
                configManager: c.configManager
            }
        )
    );

    container.register('graphHelper', (c) => new GraphHelper(
            {
                databaseQueryFactory: c.databaseQueryFactory,
                scopesValidator: c.scopesValidator,
                configManager: c.configManager,
                bundleManager: c.bundleManager,
                searchManager: c.searchManager,
                enrichmentManager: c.enrichmentManager,
                r4ArgsParser: c.r4ArgsParser,
                databaseAttachmentManager: c.databaseAttachmentManager,
                base64DataManager: c.base64DataManager,
                searchParametersManager: c.searchParametersManager,
                removeHelper: c.removeHelper,
                auditLogger: c.auditLogger,
                postRequestProcessor: c.postRequestProcessor,
                mongoGroupMemberRepository: c.mongoGroupMemberRepository,
                patientDataViewControlExclusion: c.patientDataViewControlExclusion
            }
        )
    );

    container.register("everythingHelper", (c) => new EverythingHelper({
        databaseQueryFactory: c.databaseQueryFactory,
        configManager: c.configManager,
        bundleManager: c.bundleManager,
        searchManager: c.searchManager,
        scopesValidator: c.scopesValidator,
        enrichmentManager: c.enrichmentManager,
        r4ArgsParser: c.r4ArgsParser,
        databaseAttachmentManager: c.databaseAttachmentManager,
        base64DataManager: c.base64DataManager,
        searchParametersManager: c.searchParametersManager,
        everythingRelatedResourceMapper: c.everythingRelatedResourceMapper,
        customTracer: c.customTracer,
        patientDataViewControlExclusion: c.patientDataViewControlExclusion,
        mongoGroupMemberRepository: c.mongoGroupMemberRepository,
        auditLogger: c.auditLogger,
        postRequestProcessor: c.postRequestProcessor,
        redisStreamManager: c.redisStreamManager,
        redisManager: c.redisManager
    }));

    container.register('everythingRelatedResourceMapper', (c) => new EverythingRelatedResourcesMapper());

    container.register('bundleManager', (c) => new BundleManager({
        resourceManager: c.resourceManager
    }));
    // register fhir operations
    container.register('searchBundleOperation', (c) => new SearchBundleOperation(
            {
                searchManager: c.searchManager,
                resourceLocatorFactory: c.resourceLocatorFactory,
                auditLogger: c.auditLogger,
                fhirLoggingManager: c.fhirLoggingManager,
                scopesValidator: c.scopesValidator,
                bundleManager: c.bundleManager,
                configManager: c.configManager,
                postRequestProcessor: c.postRequestProcessor
            }
        )
    );
    container.register('searchStreamingOperation', (c) => new SearchStreamingOperation(
            {
                searchManager: c.searchManager,
                resourceLocatorFactory: c.resourceLocatorFactory,
                auditLogger: c.auditLogger,
                fhirLoggingManager: c.fhirLoggingManager,
                scopesValidator: c.scopesValidator,
                bundleManager: c.bundleManager,
                configManager: c.configManager,
                postRequestProcessor: c.postRequestProcessor
            }
        )
    );
    container.register('searchByIdOperation', (c) => new SearchByIdOperation(
        {
            searchManager: c.searchManager,
            databaseQueryFactory: c.databaseQueryFactory,
            auditLogger: c.auditLogger,
            securityTagManager: c.securityTagManager,
            scopesManager: c.scopesManager,
            fhirLoggingManager: c.fhirLoggingManager,
            scopesValidator: c.scopesValidator,
            enrichmentManager: c.enrichmentManager,
            configManager: c.configManager,
            databaseAttachmentManager: c.databaseAttachmentManager,
            base64DataManager: c.base64DataManager,
            postRequestProcessor: c.postRequestProcessor,
            mongoGroupMemberRepository: c.mongoGroupMemberRepository
        }
    ));
    container.register('createOperation', (c) => new CreateOperation(
            {
                attachmentScanManager: c.attachmentScanManager,
                postRequestProcessor: c.postRequestProcessor,
                auditLogger: c.auditLogger,
                fhirLoggingManager: c.fhirLoggingManager,
                scopesValidator: c.scopesValidator,
                resourceValidator: c.resourceValidator,
                fastDatabaseBulkInserter: c.fastDatabaseBulkInserter,
                databaseAttachmentManager: c.databaseAttachmentManager,
                base64DataManager: c.base64DataManager,
                identifierEnrichmentProvider: c.identifierEnrichmentProvider,
                writePipelineSwitch: c.writePipelineSwitch,
                writePipeline: c.writePipeline,
                createResponder: c.createResponder,
                groupMemberMerger: c.groupMemberMerger
            }
        )
    );
    container.register('updateOperation', (c) => new UpdateOperation(
            {
                attachmentScanManager: c.attachmentScanManager,
                postRequestProcessor: c.postRequestProcessor,
                auditLogger: c.auditLogger,
                databaseQueryFactory: c.databaseQueryFactory,
                fhirLoggingManager: c.fhirLoggingManager,
                scopesValidator: c.scopesValidator,
                resourceValidator: c.resourceValidator,
                bundleManager: c.bundleManager,
                resourceLocatorFactory: c.resourceLocatorFactory,
                fastDatabaseBulkInserter: c.fastDatabaseBulkInserter,
                resourceMerger: c.resourceMerger,
                databaseAttachmentManager: c.databaseAttachmentManager,
                base64DataManager: c.base64DataManager,
                sourceAssigningAuthorityColumnHandler: c.sourceAssigningAuthorityColumnHandler,
                uuidColumnHandler: c.uuidColumnHandler,
                postSaveHandlerFactory: c.postSaveHandlerFactory,
                identifierEnrichmentProvider: c.identifierEnrichmentProvider,
                groupExtendedTagEnrichmentProvider: c.groupExtendedTagEnrichmentProvider,
                writePipelineSwitch: c.writePipelineSwitch,
                writePipeline: c.writePipeline,
                updateResponder: c.updateResponder,
                groupMemberMerger: c.groupMemberMerger,
                patientDataViewControlExclusion: c.patientDataViewControlExclusion
            }
        )
    );
    container.register('mergeOperation', (c) => new MergeOperation(
        {
            mergeManager: c.mergeManager,
            fastDatabaseBulkInserter: c.fastDatabaseBulkInserter,
            fhirLoggingManager: c.fhirLoggingManager,
            bundleManager: c.bundleManager,
            configManager: c.configManager,
            mergeValidator: c.mergeValidator,
            customTracer: c.customTracer,
            writePipelineSwitch: c.writePipelineSwitch,
            writePipeline: c.writePipeline,
            mergeResponder: c.mergeResponder,
            mergeStream: c.mergeStream
        }
    ));
    container.register('everythingOperation', (c) => new EverythingOperation({
        graphOperation: c.graphOperation,
        fhirLoggingManager: c.fhirLoggingManager,
        scopesValidator: c.scopesValidator,
        configManager: c.configManager,
        everythingHelper: c.everythingHelper,
        fhirOperationUsageEventProducer: c.fhirOperationUsageEventProducer,
        postRequestProcessor: c.postRequestProcessor,
        cmsManager: c.cmsManager
    }));

    container.register('removeHelper', c => new RemoveHelper({
        fastDatabaseBulkInserter: c.fastDatabaseBulkInserter,
        resourceLocatorFactory: c.resourceLocatorFactory,
        databaseAttachmentManager: c.databaseAttachmentManager,
        postRequestProcessor: c.postRequestProcessor,
        postSaveProcessor: c.postSaveProcessor,
        base64DataManager: c.base64DataManager
    }));

    container.register('removeOperation', (c) => new RemoveOperation(
        {
            databaseQueryFactory: c.databaseQueryFactory,
            auditLogger: c.auditLogger,
            fhirLoggingManager: c.fhirLoggingManager,
            scopesValidator: c.scopesValidator,
            configManager: c.configManager,
            postRequestProcessor: c.postRequestProcessor,
            searchManager: c.searchManager,
            removeHelper: c.removeHelper,
            mongoGroupMemberRepository: c.mongoGroupMemberRepository
        }
    ));
    container.register('searchByVersionIdOperation', (c) => new SearchByVersionIdOperation(
        {
            databaseHistoryFactory: c.databaseHistoryFactory,
            scopesManager: c.scopesManager,
            fhirLoggingManager: c.fhirLoggingManager,
            scopesValidator: c.scopesValidator,
            enrichmentManager: c.enrichmentManager,
            configManager: c.configManager,
            searchManager: c.searchManager,
            databaseAttachmentManager: c.databaseAttachmentManager,
            base64DataManager: c.base64DataManager,
            historyResourceCloudStorageClient: c.historyResourceCloudStorageClient,
            identifierEnrichmentProvider: c.identifierEnrichmentProvider,
            mongoGroupMemberRepository: c.mongoGroupMemberRepository,
            auditLogger: c.auditLogger,
            postRequestProcessor: c.postRequestProcessor,
            historyClickHouseRepository: c.historyClickHouseRepository,
            historyReadRouter: c.historyReadRouter
        }
    ));
    container.register('historyOperation', (c) => new HistoryOperation(
        {
            databaseHistoryFactory: c.databaseHistoryFactory,
            scopesManager: c.scopesManager,
            fhirLoggingManager: c.fhirLoggingManager,
            scopesValidator: c.scopesValidator,
            bundleManager: c.bundleManager,
            resourceLocatorFactory: c.resourceLocatorFactory,
            configManager: c.configManager,
            searchManager: c.searchManager,
            resourceManager: c.resourceManager,
            databaseAttachmentManager: c.databaseAttachmentManager,
            base64DataManager: c.base64DataManager,
            historyResourceCloudStorageClient: c.historyResourceCloudStorageClient,
            identifierEnrichmentProvider: c.identifierEnrichmentProvider,
            compositionSectionFilterEnrichmentProvider: c.compositionSectionFilterEnrichmentProvider,
            groupExtendedTagEnrichmentProvider: c.groupExtendedTagEnrichmentProvider,
            auditLogger: c.auditLogger,
            postRequestProcessor: c.postRequestProcessor,
            historyClickHouseRepository: c.historyClickHouseRepository,
            historyReadRouter: c.historyReadRouter
        }
    ));
    container.register('historyByIdOperation', (c) => new HistoryByIdOperation(
        {
            databaseHistoryFactory: c.databaseHistoryFactory,
            scopesManager: c.scopesManager,
            fhirLoggingManager: c.fhirLoggingManager,
            scopesValidator: c.scopesValidator,
            bundleManager: c.bundleManager,
            resourceLocatorFactory: c.resourceLocatorFactory,
            configManager: c.configManager,
            searchManager: c.searchManager,
            resourceManager: c.resourceManager,
            databaseAttachmentManager: c.databaseAttachmentManager,
            base64DataManager: c.base64DataManager,
            historyResourceCloudStorageClient: c.historyResourceCloudStorageClient,
            identifierEnrichmentProvider: c.identifierEnrichmentProvider,
            compositionSectionFilterEnrichmentProvider: c.compositionSectionFilterEnrichmentProvider,
            groupExtendedTagEnrichmentProvider: c.groupExtendedTagEnrichmentProvider,
            auditLogger: c.auditLogger,
            postRequestProcessor: c.postRequestProcessor,
            historyClickHouseRepository: c.historyClickHouseRepository,
            historyReadRouter: c.historyReadRouter
        }
    ));
    container.register('mongoGroupMemberRepository', (c) => new MongoGroupMemberRepository(
        {
            databaseQueryFactory: c.databaseQueryFactory,
            fastDatabaseBulkInserter: c.fastDatabaseBulkInserter,
            removeHelper: c.removeHelper,
            resourceLocatorFactory: c.resourceLocatorFactory,
            configManager: c.configManager
        }
    ));
    container.register('patchOperation', (c) => new PatchOperation(
        {
            attachmentScanManager: c.attachmentScanManager,
            databaseQueryFactory: c.databaseQueryFactory,
            postRequestProcessor: c.postRequestProcessor,
            preSaveManager: c.preSaveManager,
            fhirLoggingManager: c.fhirLoggingManager,
            scopesValidator: c.scopesValidator,
            fastDatabaseBulkInserter: c.fastDatabaseBulkInserter,
            databaseAttachmentManager: c.databaseAttachmentManager,
            base64DataManager: c.base64DataManager,
            configManager: c.configManager,
            searchManager: c.searchManager,
            resourceMerger: c.resourceMerger,
            resourceValidator: c.resourceValidator,
            postSaveHandlerFactory: c.postSaveHandlerFactory,
            identifierEnrichmentProvider: c.identifierEnrichmentProvider,
            groupExtendedTagEnrichmentProvider: c.groupExtendedTagEnrichmentProvider,
            mongoGroupMemberRepository: c.mongoGroupMemberRepository,
            auditLogger: c.auditLogger,
            groupMemberMerger: c.groupMemberMerger,
            writePipelineSwitch: c.writePipelineSwitch,
            writePipeline: c.writePipeline,
            patchResponder: c.patchResponder,
            patientDataViewControlExclusion: c.patientDataViewControlExclusion
        }
    ));
    container.register('validateOperation', (c) => new ValidateOperation(
        {
            scopesManager: c.scopesManager,
            scopesValidator: c.scopesValidator,
            fhirLoggingManager: c.fhirLoggingManager,
            resourceValidator: c.resourceValidator,
            configManager: c.configManager,
            databaseQueryFactory: c.databaseQueryFactory,
            searchManager: c.searchManager
        }
    ));
    container.register('graphOperation', (c) => new GraphOperation(
        {
            graphHelper: c.graphHelper,
            fhirLoggingManager: c.fhirLoggingManager,
            scopesValidator: c.scopesValidator,
            resourceValidator: c.resourceValidator,
            resourceLocatorFactory: c.resourceLocatorFactory,
            auditLogger: c.auditLogger
        }
    ));
    container.register('expandOperation', (c) => new ExpandOperation(
        {
            valueSetManager: c.valueSetManager,
            databaseQueryFactory: c.databaseQueryFactory,
            scopesManager: c.scopesManager,
            fhirLoggingManager: c.fhirLoggingManager,
            scopesValidator: c.scopesValidator,
            enrichmentManager: c.enrichmentManager,
            databaseAttachmentManager: c.databaseAttachmentManager,
            identifierEnrichmentProvider: c.identifierEnrichmentProvider
        }
    ));

    container.register('summaryOperation', (c) => new SummaryOperation(
        {
            graphOperation: c.graphOperation,
            searchBundleOperation: c.searchBundleOperation,
            r4ArgsParser: c.r4ArgsParser,
            fhirLoggingManager: c.fhirLoggingManager,
            scopesValidator: c.scopesValidator,
            configManager: c.configManager,
            databaseQueryFactory: c.databaseQueryFactory,
            searchManager: c.searchManager,
            redisManager: c.redisManager,
            enrichmentManager: c.enrichmentManager,
            postRequestProcessor: c.postRequestProcessor,
            summaryCacheKeyGenerator: c.summaryCacheKeyGenerator,
            patientDataViewControlExclusion: c.patientDataViewControlExclusion
        }
    ));

    container.register('summaryCacheKeyGenerator', (c) => new SummaryCacheKeyGenerator({
        redisManager: c.redisManager
    }));

    container.register('accessHistoryOperation', (c) => new AccessHistoryOperation({
        databaseQueryFactory: c.databaseQueryFactory,
        personToPatientIdsExpander: c.personToPatientIdsExpander,
        patientFilterManager: c.patientFilterManager,
        accessHistoryClickHouseRepository: c.accessHistoryClickHouseRepository,
        configManager: c.configManager,
        scopesValidator: c.scopesValidator,
        scopesManager: c.scopesManager,
        securityTagManager: c.securityTagManager
    }));

    container.register('databaseAttachmentManager', (c) => new DatabaseAttachmentManager(
        {
            mongoDatabaseManager: c.mongoDatabaseManager,
            configManager: c.configManager
        }
    ));

    // now register the routing for fhir
    container.register('fhirOperationsManager', (c) => new FhirOperationsManager(
            {
                searchBundleOperation: c.searchBundleOperation,
                searchStreamingOperation: c.searchStreamingOperation,
                searchByIdOperation: c.searchByIdOperation,
                createOperation: c.createOperation,
                updateOperation: c.updateOperation,
                mergeOperation: c.mergeOperation,
                everythingOperation: c.everythingOperation,
                removeOperation: c.removeOperation,
                searchByVersionIdOperation: c.searchByVersionIdOperation,
                historyOperation: c.historyOperation,
                historyByIdOperation: c.historyByIdOperation,
                patchOperation: c.patchOperation,
                validateOperation: c.validateOperation,
                graphOperation: c.graphOperation,
                expandOperation: c.expandOperation,
                exportOperation: c.exportOperation,
                exportByIdOperation: c.exportByIdOperation,
                importOperation: c.importOperation,
                r4ArgsParser: c.r4ArgsParser,
                queryRewriterManager: c.queryRewriterManager,
                patientDataViewControlExclusion: c.patientDataViewControlExclusion,
                configManager: c.configManager,
                historyReadRouter: c.historyReadRouter,
                summaryOperation: c.summaryOperation,
                accessManager: c.accessManager,
                cmsManager: c.cmsManager,
                accessHistoryOperation: c.accessHistoryOperation,
                customTracer: c.customTracer
            }
        )
    );
    container.register('fhirResponseWriter', (c) => new FhirResponseWriter({
        clinicalNoteTextRetriever: c.clinicalNoteTextRetriever,
        configManager: c.configManager
    }));
    container.register('genericController', (c) => new GenericController(
            {
                postRequestProcessor: c.postRequestProcessor,
                fhirOperationsManager: c.fhirOperationsManager,
                fhirResponseWriter: c.fhirResponseWriter,
                configManager: c.configManager,
                requestSpecificCache: c.requestSpecificCache
            }
        )
    );
    container.register('controllerUtils', (c) => new ControllerUtils(
            {
                genericController: c.genericController
            }
        )
    );
    container.register('customOperationsController', (c) => new CustomOperationsController(
            {
                postRequestProcessor: c.postRequestProcessor,
                fhirOperationsManager: c.fhirOperationsManager,
                fhirResponseWriter: c.fhirResponseWriter,
                requestSpecificCache: c.requestSpecificCache
            }
        )
    );
    container.register('fhirRouter', (c) => new FhirRouter(
            {
                controllerUtils: c.controllerUtils,
                customOperationsController: c.customOperationsController
            }
        )
    );

    container.register('k8sClient', (c) => new K8sClient({
        configManager: c.configManager
    }));

    container.register('accessIndexManager', (c) => new AccessIndexManager({
        configManager: c.configManager,
        indexProvider: c.indexProvider
    }));

    container.register('fhirTypesManager', () => new FhirTypesManager());

    container.register('r4SearchQueryCreator', (c) => new R4SearchQueryCreator(
        {
            configManager: c.configManager,
            accessIndexManager: c.accessIndexManager,
            r4ArgsParser: c.r4ArgsParser
        }));

    container.register('adminAccessLogClickHouseManager', (c) => {
        if (c.configManager.enableAccessLogsClickHouse && c.clickHouseClientManager) {
            const { AdminAccessLogClickHouseManager } = require('./admin/adminAccessLogClickHouseManager');
            return new AdminAccessLogClickHouseManager({
                clickHouseClientManager: c.clickHouseClientManager
            });
        }
        return null;
    });

    container.register('adminResourceWriter', (c) => new AdminResourceWriter({
        databaseQueryFactory: c.databaseQueryFactory,
        resourceMerger: c.resourceMerger,
        fastDatabaseBulkInserter: c.fastDatabaseBulkInserter,
        postRequestProcessor: c.postRequestProcessor,
        requestSpecificCache: c.requestSpecificCache
    }));

    container.register('adminWriteRunner', (c) => new AdminWriteRunner({
        fhirOperationsManager: c.fhirOperationsManager,
        writePipeline: c.writePipeline,
        adminResponder: c.adminResponder,
        postRequestProcessor: c.postRequestProcessor,
        requestSpecificCache: c.requestSpecificCache
    }));

    container.register('adminPersonPatientLinkManager', (c) => new AdminPersonPatientLinkManager({
        databaseQueryFactory: c.databaseQueryFactory,
        adminResourceWriter: c.adminResourceWriter,
        fhirOperationsManager: c.fhirOperationsManager,
        postSaveProcessor: c.postSaveProcessor,
        patientFilterManager: c.patientFilterManager,
        removeHelper: c.removeHelper,
        compositionGenerationEventProducer: c.compositionGenerationEventProducer,
        writePipelineSwitch: c.writePipelineSwitch,
        adminWriteRunner: c.adminWriteRunner
    }));

    container.register('bwellPersonFinder', (c) => new BwellPersonFinder({
        databaseQueryFactory: c.databaseQueryFactory
    }));

    container.register('adminPersonPatientDataManager', (c) => new AdminPersonPatientDataManager(
        {
            fhirOperationsManager: c.fhirOperationsManager,
            everythingOperation: c.everythingOperation,
            databaseQueryFactory: c.databaseQueryFactory,
            adminResourceWriter: c.adminResourceWriter,
            r4ArgsParser: c.r4ArgsParser
        }));

    container.register('oauthClientCredentialsHelper', (c) => new OAuthClientCredentialsHelper({
        configManager: c.configManager
    }));

    container.register('personMatchManager', (c) => new PersonMatchManager(
        {
            databaseQueryFactory: c.databaseQueryFactory,
            configManager: c.configManager,
            oauthClientCredentialsHelper: c.oauthClientCredentialsHelper,
            auditLogger: c.auditLogger,
            postRequestProcessor: c.postRequestProcessor,
            requestSpecificCache: c.requestSpecificCache
        }
    ));

    container.register('fhirCacheKeyManager', (c) => new FhirCacheKeyManager({
        redisClient: c.redisClient
    }));

    container.register('r4ArgsParser', (c) => new R4ArgsParser({
        fhirTypesManager: c.fhirTypesManager,
        configManager: c.configManager,
        searchParametersManager: c.searchParametersManager
    }));

    container.register('mcpToolHandler', (c) => new McpToolHandler({
        searchBundleOperation: c.searchBundleOperation,
        r4ArgsParser: c.r4ArgsParser,
        patientDataViewControlExclusion: c.patientDataViewControlExclusion,
        queryRewriterManager: c.queryRewriterManager
    }));

    container.register('fhirResourceWriterFactory', (c) => new FhirResourceWriterFactory(
        {
            configManager: c.configManager
        }
    ));

    container.register('postSaveHandlerFactory', (c) => new PostSaveHandlerFactory({
        clickHouseClientManager: c.clickHouseClientManager,
        configManager: c.configManager
    }));

    container.register('postSaveProcessor', (c) => {
        const handlers = [
            c.changeEventProducer,
            c.patientPersonDataChangeEventProducer,
            new ConsentCacheInvalidationHandler({
                redisManager: c.redisManager,
                bwellPersonFinder: c.bwellPersonFinder,
                configManager: c.configManager,
                personToPatientIdsExpander: c.personToPatientIdsExpander
            })
        ];

        // Add ClickHouse handler for Group resources if enabled
        const groupHandlers = c.postSaveHandlerFactory.getHandlers('Group');
        handlers.push(...groupHandlers);

        return new PostSaveProcessor({
            handlers
        });
    });

    container.register('patientQueryCreator', (c) => new PatientQueryCreator({
        patientFilterManager: c.patientFilterManager,
        r4SearchQueryCreator: c.r4SearchQueryCreator,
        r4ArgsParser: c.r4ArgsParser
    }));

    container.register('searchParametersManager', () => new SearchParametersManager());

    container.register('databaseExportManager', (c) => new DatabaseExportManager({
        databaseQueryFactory: c.databaseQueryFactory,
        databaseUpdateFactory: c.databaseUpdateFactory,
        postSaveProcessor: c.postSaveProcessor
    }));

    container.register('exportOperation', (c) => new ExportOperation({
        scopesManager: c.scopesManager,
        scopesValidator: c.scopesValidator,
        fhirLoggingManager: c.fhirLoggingManager,
        preSaveManager: c.preSaveManager,
        resourceValidator: c.resourceValidator,
        exportManager: c.exportManager,
        postRequestProcessor: c.postRequestProcessor,
        auditLogger: c.auditLogger,
        databaseExportManager: c.databaseExportManager,
        bulkExportEventProducer: c.bulkExportEventProducer
    }));

    container.register('exportManager', (c) => new ExportManager({
        securityTagManager: c.securityTagManager,
        preSaveManager: c.preSaveManager,
        configManager: c.configManager,
        k8sClient: c.k8sClient
    }));

    container.register('exportByIdOperation', (c) => new ExportByIdOperation({
        scopesManager: c.scopesManager,
        fhirLoggingManager: c.fhirLoggingManager,
        databaseExportManager: c.databaseExportManager
    }));

    container.register('kafkaClientV2', (c) => c.configManager.kafkaV2EnableEvents
        ? new KafkaClientV2({configManager: c.configManager})
        : new DummyKafkaClientV2({configManager: c.configManager})
    );

    container.register('bulkImportEventProducer', (c) => new BulkImportEventProducer({
        kafkaClientV2: c.kafkaClientV2,
        configManager: c.configManager
    }));

    container.register('s3NdjsonReader', (c) => new S3NdjsonReader({
        configManager: c.configManager
    }));

    container.register('bulkImportTaskStateMachine', (c) => new BulkImportTaskStateMachine({
        databaseQueryFactory: c.databaseQueryFactory,
        fastDatabaseBulkInserter: c.fastDatabaseBulkInserter,
        mergeManager: c.mergeManager
    }));

    // Handles every message type for the bulk-import async job (TaskCreated on the
    // orchestrator side, ImportRangeRequested on the worker side) — see
    // src/operations/asyncJobs/bulkImport/handler.js.
    container.register('bulkImportHandler', (c) => new BulkImportHandler({
        configManager: c.configManager,
        kafkaClientV2: c.kafkaClientV2,
        bulkImportEventProducer: c.bulkImportEventProducer,
        bulkImportTaskStateMachine: c.bulkImportTaskStateMachine,
        databaseQueryFactory: c.databaseQueryFactory,
        fastDatabaseBulkInserter: c.fastDatabaseBulkInserter,
        s3NdjsonReader: c.s3NdjsonReader,
        postRequestProcessor: c.postRequestProcessor,
        requestSpecificCache: c.requestSpecificCache,
        auditLogger: c.auditLogger,
        r4ArgsParser: c.r4ArgsParser,
        searchQueryBuilder: c.searchQueryBuilder,
        mergeManager: c.mergeManager,
        databaseBulkLoader: c.databaseBulkLoader,
        sourceAssigningAuthorityColumnHandler: c.sourceAssigningAuthorityColumnHandler,
        uuidColumnHandler: c.uuidColumnHandler,
        writeAllowedByScopesValidator: c.writeAllowedByScopesValidator,
        resourceValidator: c.resourceValidator,
        ownerColumnHandler: c.ownerColumnHandler,
        writePipelineSwitch: c.writePipelineSwitch,
        importBatchWriter: c.importBatchWriter
    }));

    // Routes messages on kafkaBulkImportTaskCreatedTopic and kafkaBulkImportRangeProgressTopic
    // to their handler by CloudEvent "type" -- the same dispatcher is registered as the job
    // for both topics in orchestrator.js's getJobs, since both are consumed by the
    // orchestrator and route to the same handler. ImportRangeStarted/ImportRangeCompleted/
    // ImportRangeFailed are the only place a Task resource is ever written once it exists
    // (see BulkImportHandler's class docstring); new event types are added here as another
    // entry rather than a new topic+entrypoint+handler.
    container.register('bulkImportOrchestratorDispatcher', (c) => new KafkaEventDispatcher({
        handlersByEventType: {
            TaskCreated: c.bulkImportHandler,
            ImportRangeStarted: c.bulkImportHandler,
            ImportRangeCompleted: c.bulkImportHandler,
            ImportRangeFailed: c.bulkImportHandler
        }
    }));

    // Routes messages on kafkaBulkImportEventTopic to their handler by CloudEvent "type".
    // ImportRangeRequested is the only registered handler today; new event types on this
    // topic (e.g. a future patient-level bulk export event) are added here as another
    // entry rather than a new topic+entrypoint+handler.
    container.register('bulkImportWorkerDispatcher', (c) => new KafkaEventDispatcher({
        handlersByEventType: {
            ImportRangeRequested: c.bulkImportHandler
        }
    }));

    container.register('importOperation', (c) => new ImportOperation({
        scopesManager: c.scopesManager,
        scopesValidator: c.scopesValidator,
        fhirLoggingManager: c.fhirLoggingManager,
        postRequestProcessor: c.postRequestProcessor,
        auditLogger: c.auditLogger,
        configManager: c.configManager,
        securityTagManager: c.securityTagManager,
        databaseUpdateFactory: c.databaseUpdateFactory,
        databaseQueryFactory: c.databaseQueryFactory,
        postSaveProcessor: c.postSaveProcessor,
        kafkaClientV2: c.kafkaClientV2
    }));

    container.register('adminExportManager', (c) => new AdminExportManager({
        postRequestProcessor: c.postRequestProcessor,
        requestSpecificCache: c.requestSpecificCache,
        fhirOperationsManager: c.fhirOperationsManager,
        databaseExportManager: c.databaseExportManager,
        resourceMerger: c.resourceMerger,
        configManager: c.configManager,
        k8sClient: c.k8sClient,
        exportManager: c.exportManager,
        scopesValidator: c.scopesValidator,
        postSaveProcessor: c.postSaveProcessor,
        bulkExportEventProducer: c.bulkExportEventProducer,
        resourceValidator: c.resourceValidator
    }));

    container.register('historyResourceCloudStorageClient', (c) => {
        if (c.configManager.historyResourceCloudStorageClient === CLOUD_STORAGE_CLIENTS.S3_CLIENT) {
            return new S3Client({
                bucketName: c.configManager.historyResourceBucketName,
                region: c.configManager.awsRegion,
                config: {
                    // https://docs.aws.amazon.com/AWSJavaScriptSDK/latest/AWS/Config.html#correctClockSkew-property
                    correctClockSkew: true,
                    // https://github.com/aws/aws-sdk-js-v3/blob/main/supplemental-docs/CLIENTS.md#retry-strategy-retrystrategy-retrymode-maxattempts
                    maxAttempts: c.configManager.cloudStorageClientMaxRetry,
                    requestHandler: {
                        requestTimeout: c.configManager.cloudStorageClientRequestTimeout,
                        connectionTimeout: c.configManager.cloudStorageClientConnectionTimeout
                    }
                }
            });
        }
        return null;
    });

    // Cloud storage client for current (live) FHIR resource payloads externalized
    // via base64DataResources.json. History versions reuse historyResourceCloudStorageClient above.
    container.register('base64FieldCloudStorageClient', (c) => {
        if (c.configManager.enableBase64FieldCloudStorage && c.configManager.base64FieldCloudStorageClient === CLOUD_STORAGE_CLIENTS.S3_CLIENT) {
            return new S3Client({
                bucketName: c.configManager.resourceBucketName,
                region: c.configManager.awsRegion,
                config: {
                    correctClockSkew: true,
                    maxAttempts: c.configManager.cloudStorageClientMaxRetry,
                    requestHandler: {
                        requestTimeout: c.configManager.cloudStorageClientRequestTimeout,
                        connectionTimeout: c.configManager.cloudStorageClientConnectionTimeout
                    }
                }
            });
        }
        return null;
    });

    container.register('base64DataManager', (c) => new Base64DataManager({
        base64FieldCloudStorageClient: c.base64FieldCloudStorageClient,
        historyResourceCloudStorageClient: c.historyResourceCloudStorageClient,
        configManager: c.configManager,
        requestSpecificCache: c.requestSpecificCache,
        preSaveManager: c.preSaveManager
    }));

    container.register('attachmentScanner', (c) => {
        const config = c.configManager.attachmentScanMode === 'off' ? null : c.configManager.attachmentScanConfig;
        if (!config) {
            // Scanning is off: the manager never calls a scanner, so none is built.
            return { scanAsync: async () => ({ outcome: 'unavailable', signal: 'neutral' }) };
        }
        return new GuardedAttachmentScanner({
            scanner: new DocumentScannerClient({ config }),
            limiter: new ConcurrencyLimiter({
                max: config.maxConcurrent,
                maxPerKey: Math.min(config.maxConcurrentPerUser, config.maxConcurrent),
                maxQueued: config.maxQueued,
                maxQueuedPerKey: Math.min(config.maxQueuedPerUser, config.maxQueued)
            }),
            breaker: new ScannerCircuitBreaker({
                failures: config.breakerFailures,
                openMs: config.breakerOpenMs
            })
        });
    });

    container.register('attachmentScanManager', (c) => new AttachmentScanManager({
        configManager: c.configManager,
        attachmentScanner: c.attachmentScanner,
        databaseAttachmentManager: c.databaseAttachmentManager
    }));

    container.register('customTracer', () => new CustomTracer());

    container.register('patientDataViewControlManager', (c) => {
        return new PatientDataViewControlManager({
            configManager: c.configManager,
            searchManager: c.searchManager,
            r4ArgsParser: c.r4ArgsParser
        });
    });

    container.register('patientDataViewControlExclusion', (c) => {
        return new PatientDataViewControlExclusion({
            configManager: c.configManager,
            patientDataViewControlManager: c.patientDataViewControlManager,
            patientScopeManager: c.patientScopeManager,
            scopesManager: c.scopesManager
        });
    });

    container.register('wellKnownConfigurationManager', (c) => {
        return new WellKnownConfigurationManager(
            {
                configManager: c.configManager
            }
        );
    });

    container.register('authService', (c) => {
        return new AuthService
        ({
            configManager: c.configManager,
            wellKnownConfigurationManager: c.wellKnownConfigurationManager,
            delegatedAccessRulesManager: c.delegatedAccessRulesManager
        });
    });

    container.register('jwt_strategy', (c) => {
        return new MyJwtStrategy(
            {
                authService: c.authService,
                configManager: c.configManager
            }
        );
    });

    container.register('redisClient', () => new RedisClient());
    container.register('redisStreamManager', (c) => new RedisStreamManager({
        redisClient: c.redisClient
    }));
    container.register('redisManager', (c) => new RedisManager({
        redisClient: c.redisClient
    }));

    // Read only by a cluster worker whose primary dispatches connections (src/index.js decides).
    // Building it attaches nothing; WorkerLoadReporter.attach does.
    container.register('workerLoadReporter', () => new WorkerLoadReporter({
        channel: process,
        send: createIpcSender({ channel: process, logError }),
        intervalMs: readClusterSchedulingConfig(process.env).reportIntervalMs
    }));

    return container;
};
module.exports = {
    createContainer
};
