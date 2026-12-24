/**
 * @name exports
 * @summary Some constants used throughout the app
 */
/**
 * Query parameter a service token sends on Person/{id}/$everything to have that Person's
 * dataConnectionViewControl block applied (a service reading on a user's behalf).
 */
const APPLY_DATA_VIEW_CONTROL_PARAM = '_applyDataViewControl';

/**
 * Default HTTP request payload limit, used when PAYLOAD_LIMIT is unset or can't be parsed.
 * @type {string}
 */
const DEFAULT_PAYLOAD_LIMIT = '50mb';

module.exports = {
    APPLY_DATA_VIEW_CONTROL_PARAM,
    DEFAULT_PAYLOAD_LIMIT,
    CLIENT: 'client',
    CLIENT_DB: 'client_db',
    AUDIT_EVENT_CLIENT: 'auditEventClient',
    AUDIT_EVENT_CLIENT_DB: 'auditEventClient_db',
    DB_SEARCH_LIMIT: 100,
    DB_SEARCH_LIMIT_FOR_IDS: 1000,
    UNSUPPORTED_SORT_FIELDS: ['id'],
    // TEMPORARY: hardcoded allowlist for _sort fields that are valid Mongo paths but not declared
    // FHIR search parameters, added for callers who relied on pre-hardening dotted-path sort
    // behavior. Remove once these callers migrate to real search parameters or sort client-side.
    CUSTOM_SORT_FIELDS: {
        VerificationResult: ['statusDate'],
        Person: ['active'],
        Coverage: ['period.start', 'period.end'],
        ExplanationOfBenefit: ['billablePeriod.start', 'billablePeriod.end'],
        CarePlan: ['created'],
        AllergyIntolerance: ['onsetDateTime', 'onsetPeriod.start', 'onsetPeriod.end'],
        Questionnaire: ['_sourceId'],
        Procedure: ['encounter.period.start', 'encounter.period.end']
    },
    COLLECTION: {
        ACCOUNT: 'Account',
        ACTIVITYDEFINITION: 'ActivityDefinition',
        ADMINISTRABLEPRODUCTDEFINITION: 'AdministrableProductDefinition',
        ADVERSEEVENT: 'AdverseEvent',
        ALLERGYINTOLERANCE: 'AllergyIntolerance',
        APPOINTMENT: 'Appointment',
        APPOINTMENTRESPONSE: 'AppointmentResponse',
        AUDITEVENT: 'AuditEvent',
        BASIC: 'Basic',
        BINARY: 'Binary',
        BIOLOGICALLYDERIVEDPRODUCT: 'BiologicallyDerivedProduct',
        BODYSTRUCTURE: 'BodyStructure',
        BUNDLE: 'Bundle',
        CAPABILITYSTATEMENT: 'CapabilityStatement',
        CAREPLAN: 'CarePlan',
        CARETEAM: 'CareTeam',
        CATALOGENTRY: 'CatalogEntry',
        CHARGEITEM: 'ChargeItem',
        CHARGEITEMDEFINITION: 'ChargeItemDefinition',
        CITATION: 'Citation',
        CLAIM: 'Claim',
        CLAIMRESPONSE: 'ClaimResponse',
        CLINICALIMPRESSION: 'ClinicalImpression',
        CLINICALUSEDEFINITION: 'ClinicalUseDefinition',
        CODESYSTEM: 'CodeSystem',
        COMMUNICATION: 'Communication',
        COMMUNICATIONREQUEST: 'CommunicationRequest',
        COMPARTMENTDEFINITION: 'CompartmentDefinition',
        COMPOSITION: 'Composition',
        CONCEPTMAP: 'ConceptMap',
        CONDITION: 'Condition',
        CONSENT: 'Consent',
        CONTRACT: 'Contract',
        COVERAGE: 'Coverage',
        COVERAGEELIGIBILITYREQUEST: 'CoverageEligibilityRequest',
        COVERAGEELIGIBILITYRESPONSE: 'CoverageEligibilityResponse',
        DETECTEDISSUE: 'DetectedIssue',
        DEVICE: 'Device',
        DEVICEDEFINITION: 'DeviceDefinition',
        DEVICEMETRIC: 'DeviceMetric',
        DEVICEREQUEST: 'DeviceRequest',
        DEVICEUSESTATEMENT: 'DeviceUseStatement',
        DIAGNOSTICREPORT: 'DiagnosticReport',
        DOCUMENTMANIFEST: 'DocumentManifest',
        DOCUMENTREFERENCE: 'DocumentReference',
        ENCOUNTER: 'Encounter',
        ENDPOINT: 'Endpoint',
        ENROLLMENTREQUEST: 'EnrollmentRequest',
        ENROLLMENTRESPONSE: 'EnrollmentResponse',
        EPISODEOFCARE: 'EpisodeOfCare',
        EVENTDEFINITION: 'EventDefinition',
        EVIDENCE: 'Evidence',
        EVIDENCEREPORT: 'EvidenceReport',
        EVIDENCEVARIABLE: 'EvidenceVariable',
        EXAMPLESCENARIO: 'ExampleScenario',
        EXPLANATIONOFBENEFIT: 'ExplanationOfBenefit',
        FAMILYMEMBERHISTORY: 'FamilyMemberHistory',
        FLAG: 'Flag',
        GOAL: 'Goal',
        GRAPHDEFINITION: 'GraphDefinition',
        GROUP: 'Group',
        GUIDANCERESPONSE: 'GuidanceResponse',
        HEALTHCARESERVICE: 'HealthcareService',
        IMAGINGSTUDY: 'ImagingStudy',
        IMMUNIZATION: 'Immunization',
        IMMUNIZATIONEVALUATION: 'ImmunizationEvaluation',
        IMMUNIZATIONRECOMMENDATION: 'ImmunizationRecommendation',
        IMPLEMENTATIONGUIDE: 'ImplementationGuide',
        INGREDIENT: 'Ingredient',
        INSURANCEPLAN: 'InsurancePlan',
        INVOICE: 'Invoice',
        LIBRARY: 'Library',
        LINKAGE: 'Linkage',
        LIST: 'List',
        LOCATION: 'Location',
        MANUFACTUREDITEMDEFINITION: 'ManufacturedItemDefinition',
        MEASURE: 'Measure',
        MEASUREREPORT: 'MeasureReport',
        MEDIA: 'Media',
        MEDICATION: 'Medication',
        MEDICATIONADMINISTRATION: 'MedicationAdministration',
        MEDICATIONDISPENSE: 'MedicationDispense',
        MEDICATIONKNOWLEDGE: 'MedicationKnowledge',
        MEDICATIONREQUEST: 'MedicationRequest',
        MEDICATIONSTATEMENT: 'MedicationStatement',
        MEDICINALPRODUCTDEFINITION: 'MedicinalProductDefinition',
        MESSAGEDEFINITION: 'MessageDefinition',
        MESSAGEHEADER: 'MessageHeader',
        MOLECULARSEQUENCE: 'MolecularSequence',
        NAMINGSYSTEM: 'NamingSystem',
        NUTRITIONORDER: 'NutritionOrder',
        NUTRITIONPRODUCT: 'NutritionProduct',
        OBSERVATION: 'Observation',
        OBSERVATIONDEFINITION: 'ObservationDefinition',
        OPERATIONDEFINITION: 'OperationDefinition',
        OPERATIONOUTCOME: 'OperationOutcome',
        ORGANIZATION: 'Organization',
        ORGANIZATIONAFFILIATION: 'OrganizationAffiliation',
        PACKAGEDPRODUCTDEFINITION: 'PackagedProductDefinition',
        PATIENT: 'Patient',
        PAYMENTNOTICE: 'PaymentNotice',
        PAYMENTRECONCILIATION: 'PaymentReconciliation',
        PERSON: 'Person',
        PLANDEFINITION: 'PlanDefinition',
        PRACTITIONER: 'Practitioner',
        PRACTITIONERROLE: 'PractitionerRole',
        PROCEDURE: 'Procedure',
        PROVENANCE: 'Provenance',
        QUESTIONNAIRE: 'Questionnaire',
        QUESTIONNAIRERESPONSE: 'QuestionnaireResponse',
        REGULATEDAUTHORIZATION: 'RegulatedAuthorization',
        RELATEDPERSON: 'RelatedPerson',
        REQUESTGROUP: 'RequestGroup',
        RESEARCHDEFINITION: 'ResearchDefinition',
        RESEARCHELEMENTDEFINITION: 'ResearchElementDefinition',
        RESEARCHSTUDY: 'ResearchStudy',
        RESEARCHSUBJECT: 'ResearchSubject',
        RISKASSESSMENT: 'RiskAssessment',
        SCHEDULE: 'Schedule',
        SEARCHPARAMETER: 'SearchParameter',
        SERVICEREQUEST: 'ServiceRequest',
        SLOT: 'Slot',
        SPECIMEN: 'Specimen',
        SPECIMENDEFINITION: 'SpecimenDefinition',
        STRUCTUREDEFINITION: 'StructureDefinition',
        STRUCTUREMAP: 'StructureMap',
        SUBSCRIPTION: 'Subscription',
        SUBSCRIPTIONSTATUS: 'SubscriptionStatus',
        SUBSCRIPTIONTOPIC: 'SubscriptionTopic',
        SUBSTANCE: 'Substance',
        SUBSTANCEDEFINITION: 'SubstanceDefinition',
        SUPPLYDELIVERY: 'SupplyDelivery',
        SUPPLYREQUEST: 'SupplyRequest',
        TASK: 'Task',
        TERMINOLOGYCAPABILITIES: 'TerminologyCapabilities',
        TESTREPORT: 'TestReport',
        TESTSCRIPT: 'TestScript',
        VALUESET: 'ValueSet',
        VERIFICATIONRESULT: 'VerificationResult',
        VISIONPRESCRIPTION: 'VisionPrescription'
    },
    EVERYTHING_OP_NON_CLINICAL_RESOURCE_DEPTH: 3,
    HTTP_CONTEXT_KEYS: {
        LINKED_PATIENTS_FOR_PERSON_PREFIX: 'linkedPatientIdsFor-',
        PERSON_OWNER_PREFIX: 'personOwnerFor-',
        // the Person document of a patient token, loaded at authentication
        CALLER_PERSON_PREFIX: 'callerPersonFor-',
        // A marker, not an owner: recorded under PERSON_OWNER_PREFIX (which otherwise holds an owner
        // string or null) when the Person walk ran and found no Person the caller can see. Compare by
        // identity. A key that is still undefined after the walk means no outcome was recorded.
        PERSON_NOT_FOUND_MARKER: Object.freeze({ personFound: false }),
        PATIENT_VIEW_CONTROL_EXCLUDE_PREFIX: 'patientViewControlExcludeFor-',
        CONSENTED_PROA_DATA_ACCESSED: 'consentedProaDataAccessed'
    },
    // Keys under which ParsedArgs.getRawArgs() reports an `_id:not` / `id:not` exclusion. A data view
    // control exclusion can hold thousands of hidden ids and reveals what the user chose to hide, so
    // logs and audit events leave these keys out.
    ID_EXCLUSION_ARG_KEYS: Object.freeze(['_id:not', 'id:not']),
    LENIENT_SEARCH_HANDLING: 'lenient',
    STRICT_SEARCH_HANDLING: 'strict',
    NON_SEARCH_QUERY_PARAMS: [
        'base_version', 'id', '_id', '_format', '_pretty', '_bundle', '_prefer', '_keepOldUI',
        '_explain', '_debug', '_streamResponse', 'streamResponse'
    ],
    RESULT_SHAPING_QUERY_PARAMS: [
        '_elements', '_count', '_total', '_sort', '_isGraphQLRequest', '_useAccessIndex',
        '_setIndexHint', '_cursorBatchSize', '_getpagesoffset'
    ],
    SPECIFIED_QUERY_PARAMS: [
        '_explain', '_debug', 'contained', '_hash_references', 'base_version', '_elements',
        '_useAccessIndex', 'active', '_source', '_id', 'onset-date', '_lastUpdated',
        'source', 'id', 'onset_date', '_bundle', '_sort', '_count', 'extension',
        '_cursorBatchSize', '_setIndexHint', '_total', '_getpagesoffset', 'resource', '_streamResponse', 'remove',
        'streamResponse', 'team', '_text', '_content', '_list', '_has', '_type', '_include', '_revinclude',
        '_summary', '_contained', '_containedType', '_query', '_filter', '_format', '_pretty', 'role', 'member',
        'onBehalfOf', 'period', 'practitionerId', 'patientId', '_prefer', '_rewritePatientReference', '_keepOldUI',
        '_includeNonClinicalResources', '_nonClinicalResourcesDepth', '_includePatientLinkedOnly', '_includeUuidOnly',
        APPLY_DATA_VIEW_CONTROL_PARAM
    ],
    /**
     * Resource types fhir-notes-vector-store extracts and Atlas-Search-indexes attachment/note
     * text for. `_content` search and derived-text enrichment are only supported for these.
     * @type {string[]}
     */
    FULL_TEXT_SEARCH_SUPPORTED_RESOURCE_TYPES: ['DocumentReference', 'DiagnosticReport', 'CarePlan'],
    REQUEST_ID_HEADER: 'x-request-id',
    REGEX: {
        INSTANT: /^([0-9]([0-9]([0-9][1-9]|[1-9]0)|[1-9]00)|[1-9]000)-(0[1-9]|1[0-2])-(0[1-9]|[1-2][0-9]|3[0-1])T([01][0-9]|2[0-3]):[0-5][0-9]:([0-5][0-9]|60)(\.[0-9]+)?(Z|(\+|-)((0[0-9]|1[0-3]):[0-5][0-9]|14:00))$/,
        // allows upper and lowercase ASCII letters, numerals, "-" and "." only.
        ID_FIELD: /^[A-Za-z0-9\-.]+$/,
        ABSOLUTE_URL: /^(?:[a-z+]+:)?\/\//i
    },
    KAFKA_CONNECTION_HEALTHCHECK_INTERVAL: 30000, // In milliseconds,
    REFERENCE_EXTENSION_DATA_MAP: {
        display: {
            id: 'referenceDisplay',
            url: 'https://www.icanbwell.com/referenceDisplay',
            valueKey: 'valueString'
        },
        type: {
            id: 'referenceType',
            url: 'https://www.icanbwell.com/referenceType',
            valueKey: 'valueUri'
        }
    },
    GRIDFS: {
        INSERT: 'INSERT',
        RETRIEVE: 'RETRIEVE',
        DELETE: 'DELETE'
    },
    BLOB_OP: {
        INSERT: 'INSERT',
        RETRIEVE: 'RETRIEVE',
        DELETE: 'DELETE'
    },
    BINARY_DATA_VALUE_PLACEHOLDER: '<data_value>',
    // Content-addressed hashing of externalized base64 payloads. The digest (base64url) is stored
    // in `_blobMeta.hash` and used verbatim as the S3 key segment `{ResourceType}_4_0_0/{uuid}/{hash}`.
    // SHA-256 is collision-resistant (no accidental or adversarial collisions). Payloads larger than
    // SYNC_THRESHOLD_BYTES are hashed in CHUNK_BYTES slices, yielding between slices, so a large
    // payload never blocks the event loop for long.
    BASE64_DATA_HASH: {
        ALGORITHM: 'sha256',
        ENCODING: 'base64url',
        SYNC_THRESHOLD_BYTES: 256 * 1024,
        CHUNK_BYTES: 1024 * 1024
    },
    PATIENT_INITIATED_CONNECTION: [
        'proa'
    ],
    REQUEST_ID_TYPE: {
        USER_REQUEST_ID: 'userRequestId',
        SYSTEM_GENERATED_REQUEST_ID: 'systemGeneratedRequestId'
    },
    RESPONSE_NONCE: 'responseNonce',
    MCP_REQUEST_INFO_CONTEXT_KEY: 'mcpFhirRequestInfo',
    ACCESS_LOGS_COLLECTION_NAME: 'access-logs',
    ACCESS_LOGS_ENTRY_DATA: 'access-logs-entry-data',
    // Set to true on the request context to keep the request body out of the access log entry. It covers
    // the access log only: other loggers (fhirLoggingManager arguments, the error handler) are not gated by it,
    // and a request that ends before the code that sets it runs (401, 413, a JSON parse error) still logs its body.
    // Metadata, status and operationResult are still logged, so a caller that sets it must keep request-derived
    // values out of the operation outcome.
    SKIP_ACCESS_LOG_BODY: 'skip-access-log-body',
    // Collection names are derived by ResourceLocator as `${resourceType}_${base_version}` --
    // these must stay in sync with GROUP_MEMBER_RESOURCE_TYPE, not be renamed independently.
    GROUP_MEMBER_RESOURCE_TYPE: 'GroupMember',
    GROUP_MEMBER_COLLECTION_NAME: 'GroupMember_4_0_0',
    GROUP_MEMBER_HISTORY_COLLECTION_NAME: 'GroupMember_4_0_0_History',
    PATIENT_REFERENCE_PREFIX: 'Patient/',
    PERSON_REFERENCE_PREFIX: 'Person/',
    PERSON_PROXY_PREFIX: 'person.',
    BWELL_PERSON_SOURCE_ASSIGNING_AUTHORITY: 'bwell',
    PROXY_PERSON_CONSENT_CODING: {
        SYSTEM: 'http://terminology.hl7.org/3.1.0/CodeSystem-v3-RoleCode.html',
        CODE: 'AUT'
    },
    DATA_SHARING_PATIENT_TO_PERSON_DATA: 'dataSharingPatientToPersonData',
    RESOURCE_RESTRICTION_TAG: {
        SYSTEM: 'http://terminology.hl7.org/CodeSystem/v3-Confidentiality',
        CODE: 'R'
    },
    PURPOSE_OF_USE_SYSTEM: 'http://terminology.hl7.org/CodeSystem/v3-ActReason',
    RESOURCE_HIDDEN_TAG: {
        SYSTEM: 'https://fhir.icanbwell.com/4_0_0/CodeSystem/server-behavior',
        CODE: 'hidden'
    },
    CONSENT_OF_LINKED_PERSON_INDEX: 'consent_of_linked_person',
    CONSENT_OF_LINKED_ACTOR_INDEX: 'consent_of_linked_actor',
    EXTERNAL_REQUEST_RETRY_COUNT: 3,
    DEFAULT_CACHE_MAX_COUNT: 25,
    DEFAULT_CACHE_EXPIRY_TIME: 24 * 60 * 60 * 1000,
    DEFAULT_EVERYTHING_BATCH_SIZE: 10,
    USER_INFO_CACHE_EXPIRY_TIME: 5 * 60 * 1000, // 5 mins
    JWKS_REQUESTS_PER_MINUTE: 60,
    JWT_EXPIRY_CLOCK_TOLERANCE: 30,
    OPERATIONS: {
        READ: 'READ',
        WRITE: 'WRITE',
        DELETE: 'DELETE'
    },
    EXPORTSTATUS_LAST_UPDATED_DEFAULT_TIME: 24 * 60 * 60 * 1000, // 24hrs
    BULK_EXPORT_EVENT_STATUS_MAP: {
        accepted: 'ExportInitiated',
        completed: 'ExportCompleted',
        'in-progress': 'ExportStatusUpdated',
        'entered-in-error': 'ExportCompleted'
    },
    SUBSCRIPTION_RESOURCE_TYPES: ['Subscription', 'SubscriptionStatus', 'SubscriptionTopic'],
    SUBSCRIPTION_RESOURCES_REFERENCE_FIELDS: ['extension', 'identifier'],
    SUBSCRIPTION_RESOURCES_REFERENCE_SYSTEM: {
        patient: 'https://icanbwell.com/codes/source_patient_id',
        person: 'https://icanbwell.com/codes/client_person_id'
    },
    SUBSCRIPTION_RESOURCES_REFERENCE_KEY_MAP: {
        extension: {
            key: 'url',
            value: 'valueString'
        },
        identifier: {
            key: 'system',
            value: 'value'
        }
    },
    RESOURCE_CLOUD_STORAGE_PATH_KEY: '_ref',
    HISTORY_MIGRATION_LAST_UPDATED_DEFAULT_TIME: 60 * 60 * 1000, // 1hr
    CLOUD_STORAGE_CLIENTS: {
        S3_CLIENT: "S3Client"
    },
    CONSENT_CATEGORY: {
        DATA_SHARING_ACCESS: {
            SYSTEM: 'http://www.icanbwell.com/consent-category',
            CODE: 'dataSharingAccess'
        },
        DATA_CONNECTION_VIEW_CONTROL: {
            SYSTEM: "http://www.icanbwell.com/consent-category",
            CODE: "dataConnectionViewControl"
        },
        CMS_DATA_SHARING: {
            SYSTEM: "http://www.icanbwell.com/consent-category",
            CODE: "cms:share:records"
        }
    },
    SENSITIVE_CATEGORY: {
        SYSTEM: "https://www.icanbwell.com/sensitivity-category",
        UNCLASSIFIED_CODE: "unclassified",
        SUPPRESS_HEADER: 'x-suppress-unclassified-tag'
    },
    MONGO_ERROR: {
        RESOURCE_SIZE_EXCEEDS: 'Document is larger than the maximum size 16777216'
    },
    STREAM_ACCESS_LOG_BODY_LIMIT: 100,
    CLOUD_EVENT: {
        SOURCE: 'https://www.icanbwell.com/fhir-server'
    },
    BULK_IMPORT_TASK: {
        TYPE_SYSTEM: 'https://www.icanbwell.com/task-type',
        TYPE_CODE: 'bulk-import'
    },
    CACHE_STATUS: {
        HIT: 'Hit',
        MISS: 'Miss'
    },
    AUTH_USER_TYPES: {
        cmsPartnerUser: 'cms-partner',
        delegatedUser: 'delegatedUser'
    },
    /**
     * Namespaces the resource-type/action gate evaluates for a caller NOT on the patient-scope
     * branch. SMART v2 `system/` is the backend-services equivalent of this server's
     * pre-existing `user/` service-account namespace (see authService.js's isUser derivation:
     * `user/` never implied a human user), so both are evaluated together in ONE branch rather
     * than as separate authorization paths. See docs/resource-authorization.md §3.
     */
    RESOURCE_TYPE_SCOPE_NAMESPACES: ['user/', 'system/'],
    EXTERNAL_SERVICE_REQUEST_CONFIG: {
        ignoredParams: ['_debug', '_explain'],
        defaultHeaders: {
            prefer: 'global_id=true'
        }
    },
    CMS_PARTNER_ACCESS: {
        ALLOWED_RESOURCE_TYPES: ['Patient'],
        ALLOWED_OPERATIONS: ['search', 'everything'],
        ALLOWED_METHODS: ['get']
    },
    DELEGATED_ACCESS: {
        /**
         * Operations allowed for delegated access users.
         * GraphQL queries and mutations are NOT listed as separate operations here because:
         * - GraphQL queries use the same searchManager as REST search, so 'search' being
         *   allowed here covers GraphQL query access.
         * - GraphQL mutations are blocked explicitly in the GraphQL v1 using accessManager.verifyAccess()
         *   with operation 'mutation' (which is not in this list).
         */
        ALLOWED_OPERATIONS: [
            'search',
            'searchById',
            'everything',
            'graph'
        ],
        /**
         * Operations a delegated access user may perform as writes when delegated writes are
         * enabled. Each is still bounded by the delegate's scopes and the grantor's Consent.
         */
        WRITE_OPERATIONS: ['create', 'update', 'patch', 'merge'],
        /**
         * Resource types a JWT `act` claim's `reference` may name as the delegated actor.
         * - RelatedPerson: a human delegate acting on a grantor's behalf (Health Circle / AoR flow).
         * - Organization: a backend/service-integration client acting on a Person it has itself
         *   onboarded, with no human grantee -- an upstream token-exchange grant for
         *   client-initiated access.
         */
        ALLOWED_ACTOR_RESOURCE_TYPES: ['RelatedPerson', 'Organization'],
        /**
         * Caller type forbidForUserTypes matches for a delegated user whose actor is an
         * Organization. Not a JWT user_type.
         */
        ORGANIZATION_ACTOR_USER_TYPE: 'delegatedOrganizationActor',
        /**
         * Code systems read from the per-resource `permit` entries nested in a delegated
         * access Consent.
         * - PERMISSION_SYSTEM: the c/r/u/d/s letters on the entry's `action`.
         * - RESOURCE_TYPE_SYSTEM: the resource type on the entry's `class`.
         * - FILTER_EXTENSION_URL: the extension on an `action` that limits the letters it names
         *   to the resources a FHIR query expression matches.
         * - FILTER_EXPRESSION_LANGUAGE: the language the filter's `valueExpression` must declare.
         */
        CONSENT_RESOURCE_ACCESS: {
            PERMISSION_SYSTEM:
                'https://fhir.icanbwell.com/4_0_0/CodeSystem/resource-access-permission',
            RESOURCE_TYPE_SYSTEM: 'http://hl7.org/fhir/resource-types',
            FILTER_EXTENSION_URL:
                'https://fhir.icanbwell.com/4_0_0/StructureDefinition/resource-access-permission-filter',
            FILTER_EXPRESSION_LANGUAGE: 'application/x-fhir-query'
        }
    }
};
