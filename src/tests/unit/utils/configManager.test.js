const { describe, test, expect, beforeEach, afterEach, jest } = require('@jest/globals');
jest.mock('../../../operations/common/logging', () => ({
    ...jest.requireActual('../../../operations/common/logging'),
    logWarn: jest.fn()
}));

const { ConfigManager } = require('../../../utils/configManager');
const { ConfigValueError } = require('../../../utils/configValueError');
const { logWarn } = require('../../../operations/common/logging');

describe('ConfigManager', () => {
    let configManager;
    const envKeysModified = new Set();
    const originalValues = {};

    beforeEach(() => {
        configManager = new ConfigManager();
    });

    afterEach(() => {
        // Restore all modified env vars on process.env directly
        for (const key of envKeysModified) {
            if (originalValues[key] === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = originalValues[key];
            }
        }
        envKeysModified.clear();
    });

    function setEnv(key, value) {
        if (!envKeysModified.has(key)) {
            originalValues[key] = process.env[key];
            envKeysModified.add(key);
        }
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }

    // ========== _parseCommaSeparatedList ==========
    describe('_parseCommaSeparatedList', () => {
        test('returns parsed array from comma-separated string', () => {
            const result = configManager._parseCommaSeparatedList('a, b, c', []);
            expect(result).toEqual(['a', 'b', 'c']);
        });

        test('returns default value when envVar is undefined', () => {
            const result = configManager._parseCommaSeparatedList(undefined, ['default']);
            expect(result).toEqual(['default']);
        });

        test('returns empty default when envVar is empty string', () => {
            const result = configManager._parseCommaSeparatedList('', []);
            expect(result).toEqual([]);
        });
    });

    // ========== Simple boolean getters ==========
    describe('useAccessIndex', () => {
        test('returns true when env is truthy', () => {
            process.env.USE_ACCESS_INDEX = '1';
            expect(new ConfigManager().useAccessIndex).toBe(true);
        });

        test('returns false when env is falsy', () => {
            delete process.env.USE_ACCESS_INDEX;
            expect(new ConfigManager().useAccessIndex).toBe(false);
        });
    });

    describe('historyResourceMongodbFields', () => {
        test('default keeps _recorded so cloud-storage migration does not strip it', () => {
            setEnv('HISTORY_RESOURCE_MONGODB_FIELDS', undefined);
            expect(new ConfigManager().historyResourceMongodbFields).toEqual([
                'id',
                'resource._uuid',
                'resource._sourceId',
                'resource.meta',
                '_recorded'
            ]);
        });

        test('env override replaces the default list', () => {
            setEnv('HISTORY_RESOURCE_MONGODB_FIELDS', 'id, _recorded');
            expect(new ConfigManager().historyResourceMongodbFields).toEqual(['id', '_recorded']);
        });
    });

    describe('streamResponse', () => {
        test('returns true when STREAM_RESPONSE is set', () => {
            process.env.STREAM_RESPONSE = 'true';
            expect(new ConfigManager().streamResponse).toBe(true);
        });

        test('returns false when not set', () => {
            delete process.env.STREAM_RESPONSE;
            expect(new ConfigManager().streamResponse).toBe(false);
        });
    });

    // ========== requiredFiltersForAuditEvent ==========
    describe('requiredFiltersForAuditEvent', () => {
        test('returns null when env not set', () => {
            delete process.env.REQUIRED_AUDIT_EVENT_FILTERS;
            expect(new ConfigManager().requiredFiltersForAuditEvent).toBeNull();
        });

        test('returns array of trimmed values', () => {
            process.env.REQUIRED_AUDIT_EVENT_FILTERS = 'date, agent';
            expect(new ConfigManager().requiredFiltersForAuditEvent).toEqual(['date', 'agent']);
        });
    });

    // ========== auditEventMaxRangePeriod ==========
    describe('auditEventMaxRangePeriod', () => {
        test('returns default 30 when not set', () => {
            delete process.env.AUDIT_EVENT_MAX_RANGE_PERIOD;
            expect(new ConfigManager().auditEventMaxRangePeriod).toBe(30);
        });

        test('returns configured value', () => {
            process.env.AUDIT_EVENT_MAX_RANGE_PERIOD = '60';
            expect(new ConfigManager().auditEventMaxRangePeriod).toBe(60);
        });
    });

    // ========== environmentValue ==========
    describe('environmentValue', () => {
        test('returns empty string when not set', () => {
            delete process.env.ENVIRONMENT;
            expect(new ConfigManager().environmentValue).toBe('');
        });

        test('returns env value', () => {
            process.env.ENVIRONMENT = 'staging';
            expect(new ConfigManager().environmentValue).toBe('staging');
        });
    });

    // ========== useEnvironmentValueForK8sNamespace ==========
    describe('useEnvironmentValueForK8sNamespace', () => {
        test('defaults to true when not set', () => {
            delete process.env.USE_ENVIRONMENT_VALUE_FOR_K8S_NAMESPACE;
            expect(new ConfigManager().useEnvironmentValueForK8sNamespace).toBe(true);
        });

        test('returns false when explicitly disabled', () => {
            process.env.USE_ENVIRONMENT_VALUE_FOR_K8S_NAMESPACE = 'false';
            expect(new ConfigManager().useEnvironmentValueForK8sNamespace).toBe(false);
        });

        test('returns true when explicitly enabled', () => {
            process.env.USE_ENVIRONMENT_VALUE_FOR_K8S_NAMESPACE = 'true';
            expect(new ConfigManager().useEnvironmentValueForK8sNamespace).toBe(true);
        });
    });

    // ========== accessTagsIndexed (large method with switch) ==========
    describe('accessTagsIndexed', () => {
        test('returns empty array when no env vars set', () => {
            delete process.env.ACCESS_TAGS_INDEXED;
            delete process.env.ACCESS_TAGS_INDEXED_ENCOUNTER;
            const result = new ConfigManager().accessTagsIndexed('Patient');
            expect(result).toEqual([]);
        });

        test('returns base tags for unknown resource type', () => {
            process.env.ACCESS_TAGS_INDEXED = 'tag1, tag2';
            const result = new ConfigManager().accessTagsIndexed('Observation');
            expect(result).toEqual(['tag1', 'tag2']);
        });

        test('appends Encounter-specific tags', () => {
            process.env.ACCESS_TAGS_INDEXED = 'base';
            process.env.ACCESS_TAGS_INDEXED_ENCOUNTER = 'enc1, enc2';
            const result = new ConfigManager().accessTagsIndexed('Encounter');
            expect(result).toEqual(['base', 'enc1', 'enc2']);
        });

        test('appends Person-specific tags', () => {
            process.env.ACCESS_TAGS_INDEXED = 'base';
            process.env.ACCESS_TAGS_INDEXED_PERSON = 'per1';
            const result = new ConfigManager().accessTagsIndexed('Person');
            expect(result).toEqual(['base', 'per1']);
        });

        test('appends ExplanationOfBenefit-specific tags', () => {
            process.env.ACCESS_TAGS_INDEXED = 'base';
            process.env.ACCESS_TAGS_INDEXED_EXPLANATIONOFBENEFIT = 'eob1';
            const result = new ConfigManager().accessTagsIndexed('ExplanationOfBenefit');
            expect(result).toEqual(['base', 'eob1']);
        });
    });

    // ========== Kafka config ==========
    describe('kafka config', () => {
        test('kafkaBrokers returns empty array when not set', () => {
            delete process.env.KAFKA_URLS;
            expect(new ConfigManager().kafkaBrokers).toEqual([]);
        });

        test('kafkaBrokers returns split URLs', () => {
            process.env.KAFKA_URLS = 'broker1:9092,broker2:9092';
            expect(new ConfigManager().kafkaBrokers).toEqual(['broker1:9092', 'broker2:9092']);
        });

        test('kafkaAuthMechanism defaults to aws', () => {
            delete process.env.KAFKA_SASL_MECHANISM;
            expect(new ConfigManager().kafkaAuthMechanism).toBe('aws');
        });

        test('kafkaEnabledResources defaults to Consent and ExportStatus', () => {
            delete process.env.KAFKA_ENABLED_RESOURCES;
            expect(new ConfigManager().kafkaEnabledResources).toEqual(['Consent', 'ExportStatus']);
        });
    });

    // ========== Auth config getters ==========
    describe('auth config', () => {
        test('authJwksUrl returns empty string when not set', () => {
            delete process.env.AUTH_JWKS_URL;
            expect(new ConfigManager().authJwksUrl).toBe('');
        });

        test('externalAuthJwksUrls splits comma-separated URLs', () => {
            process.env.EXTERNAL_AUTH_JWKS_URLS = 'url1,url2';
            expect(new ConfigManager().externalAuthJwksUrls).toEqual(['url1', 'url2']);
        });

        test('externalAuthJwksUrls returns empty array when not set', () => {
            delete process.env.EXTERNAL_AUTH_JWKS_URLS;
            expect(new ConfigManager().externalAuthJwksUrls).toEqual([]);
        });

        test('authCustomScope splits comma-separated values', () => {
            process.env.AUTH_CUSTOM_SCOPE = 'scope1,scope2';
            expect(new ConfigManager().authCustomScope).toEqual(['scope1', 'scope2']);
        });

        test('authRemoveScopePrefixes splits on comma', () => {
            process.env.AUTH_REMOVE_SCOPE_PREFIX = 'prefix1,prefix2';
            expect(new ConfigManager().authRemoveScopePrefixes).toEqual(['prefix1', 'prefix2']);
        });

        test('authCidCheckClientIds splits on comma', () => {
            process.env.AUTH_CID_CHECK_CLIENT_IDS = 'cid1,cid2';
            expect(new ConfigManager().authCidCheckClientIds).toEqual(['cid1', 'cid2']);
        });

        test('authAudienceWhitelist splits on comma', () => {
            process.env.AUTH_AUDIENCE_WHITELIST = 'aud1,aud2';
            expect(new ConfigManager().authAudienceWhitelist).toEqual(['aud1', 'aud2']);
        });

        test('authAudienceWhitelist returns empty array when not set', () => {
            delete process.env.AUTH_AUDIENCE_WHITELIST;
            expect(new ConfigManager().authAudienceWhitelist).toEqual([]);
        });

        test('authAudienceWhitelist trims whitespace around entries', () => {
            process.env.AUTH_AUDIENCE_WHITELIST = 'aud1, aud2 ,aud3';
            expect(new ConfigManager().authAudienceWhitelist).toEqual(['aud1', 'aud2', 'aud3']);
        });

        test.each([
            ['authAllTenantAccessAllowedIssuers', 'AUTH_ALL_TENANT_ACCESS_ALLOWED_ISSUERS', 'a, b ,c', ['a', 'b', 'c']],
            ['authAllTenantAccessAllowedClients', 'AUTH_ALL_TENANT_ACCESS_ALLOWED_CLIENTS', 'i1|c1, i2|c2 ,', ['i1|c1', 'i2|c2']]
        ])('%s parses a trimmed comma list and defaults to empty', (getter, envName, value, expected) => {
            process.env[envName] = value;
            expect(new ConfigManager()[getter]).toEqual(expected);
            process.env[envName] = '   ';
            expect(new ConfigManager()[getter]).toEqual([]);
            delete process.env[envName];
            expect(new ConfigManager()[getter]).toEqual([]);
        });

        test.each([['no-separator'], ['|clientOnly'], ['issuerOnly|'], ['i1|c1,broken']])(
            'authAllTenantAccessAllowedClients throws for the malformed entry %s',
            (value) => {
                process.env.AUTH_ALL_TENANT_ACCESS_ALLOWED_CLIENTS = value;
                expect(() => new ConfigManager().authAllTenantAccessAllowedClients).toThrow(/issuer\|clientId/);
            }
        );

        test.each([
            ['splits on comma', 'iss1,iss2', ['iss1', 'iss2']],
            ['trims whitespace around entries', 'iss1, iss2 ,iss3', ['iss1', 'iss2', 'iss3']],
            ['returns empty array when empty', '', []],
            ['returns empty array for a blank value', '   ', []],
            ['drops empty entries from a trailing comma', 'iss1,', ['iss1']]
        ])('authIssuerWhitelist %s', (_name, value, expected) => {
            process.env.AUTH_ISSUER_WHITELIST = value;
            expect(new ConfigManager().authIssuerWhitelist).toEqual(expected);
        });

        test('authIssuerWhitelist returns empty array when not set', () => {
            delete process.env.AUTH_ISSUER_WHITELIST;
            expect(new ConfigManager().authIssuerWhitelist).toEqual([]);
        });

        test('authAudienceBlacklist splits on comma', () => {
            process.env.AUTH_AUDIENCE_BLACKLIST = 'aud1,aud2';
            expect(new ConfigManager().authAudienceBlacklist).toEqual(['aud1', 'aud2']);
        });

        test('authAudienceBlacklist returns empty array when not set', () => {
            delete process.env.AUTH_AUDIENCE_BLACKLIST;
            expect(new ConfigManager().authAudienceBlacklist).toEqual([]);
        });

        test('authAudienceBlacklist trims whitespace around entries', () => {
            process.env.AUTH_AUDIENCE_BLACKLIST = 'aud1, aud2 ,aud3';
            expect(new ConfigManager().authAudienceBlacklist).toEqual(['aud1', 'aud2', 'aud3']);
        });
    });

    // ========== preSaveCodingIdUpdateResources ==========
    describe('preSaveCodingIdUpdateResources', () => {
        test.each([
            [undefined, []],
            ['', []],
            ['Observation', ['Observation']],
            ['Observation, Patient ,Resource', ['Observation', 'Patient', 'Resource']]
        ])('parses %p as %p', (value, expected) => {
            setEnv('PRE_SAVE_CODING_ID_UPDATE_RESOURCES', value);
            expect(configManager.preSaveCodingIdUpdateResources).toEqual(expected);
        });

        test('returns the same list on repeated reads while the env value is unchanged', () => {
            setEnv('PRE_SAVE_CODING_ID_UPDATE_RESOURCES', 'Observation,Patient');
            const first = configManager.preSaveCodingIdUpdateResources;
            expect(configManager.preSaveCodingIdUpdateResources).toBe(first);
        });

        test('reflects a change of the env value on the same instance', () => {
            setEnv('PRE_SAVE_CODING_ID_UPDATE_RESOURCES', 'Observation');
            expect(configManager.preSaveCodingIdUpdateResources).toEqual(['Observation']);
            setEnv('PRE_SAVE_CODING_ID_UPDATE_RESOURCES', 'Patient');
            expect(configManager.preSaveCodingIdUpdateResources).toEqual(['Patient']);
            setEnv('PRE_SAVE_CODING_ID_UPDATE_RESOURCES', undefined);
            expect(configManager.preSaveCodingIdUpdateResources).toEqual([]);
        });
    });

    // ========== supportLegacyIds ==========
    describe('supportLegacyIds', () => {
        test('defaults to true when not set', () => {
            delete process.env.SUPPORT_LEGACY_IDS;
            expect(new ConfigManager().supportLegacyIds).toBe(true);
        });

        test('returns false when set to 0', () => {
            process.env.SUPPORT_LEGACY_IDS = '0';
            expect(new ConfigManager().supportLegacyIds).toBe(false);
        });
    });

    // ========== enabledGridFsResources ==========
    describe('enabledGridFsResources', () => {
        test('returns empty when not set', () => {
            delete process.env.GRIDFS_RESOURCES;
            expect(new ConfigManager().enabledGridFsResources).toEqual([]);
        });

        test('returns DocumentReference', () => {
            process.env.GRIDFS_RESOURCES = 'DocumentReference';
            expect(new ConfigManager().enabledGridFsResources).toEqual(['DocumentReference']);
        });

        test('throws for unsupported resource', () => {
            process.env.GRIDFS_RESOURCES = 'Patient,Observation';
            expect(() => new ConfigManager().enabledGridFsResources).toThrow('Only DocumentReference is supported');
        });
    });

    // ========== Summary/cache config ==========
    describe('summary and cache config', () => {
        test('writeToCacheForSummaryOperation requires both ENABLE_REDIS and write flag', () => {
            process.env.ENABLE_REDIS = '1';
            process.env.ENABLE_REDIS_CACHE_WRITE_FOR_SUMMARY_OPERATION = '1';
            expect(new ConfigManager().writeToCacheForSummaryOperation).toBe(true);
        });

        test('writeToCacheForSummaryOperation false without ENABLE_REDIS', () => {
            delete process.env.ENABLE_REDIS;
            process.env.ENABLE_REDIS_CACHE_WRITE_FOR_SUMMARY_OPERATION = '1';
            expect(new ConfigManager().writeToCacheForSummaryOperation).toBe(false);
        });

        test('summaryCacheTtlSeconds defaults to 300', () => {
            delete process.env.SUMMARY_CACHE_TTL_SECONDS;
            expect(new ConfigManager().summaryCacheTtlSeconds).toBe(300);
        });

        test('cacheExpiryTime returns configured value', () => {
            process.env.CACHE_EXPIRY_TIME = '7200000';
            expect(new ConfigManager().cacheExpiryTime).toBe(7200000);
        });

        test('serverTimeZone defaults to America/New_York', () => {
            delete process.env.SERVER_TIME_ZONE;
            expect(new ConfigManager().serverTimeZone).toBe('America/New_York');
        });
    });

    // ========== externalRequestTimeoutSec ==========
    describe('externalRequestTimeoutSec', () => {
        test('defaults to 30', () => {
            delete process.env.EXTERNAL_REQUEST_TIMEOUT_SEC;
            expect(new ConfigManager().externalRequestTimeoutSec).toBe(30);
        });

        test('returns parsed integer', () => {
            process.env.EXTERNAL_REQUEST_TIMEOUT_SEC = '60';
            expect(new ConfigManager().externalRequestTimeoutSec).toBe(60);
        });
    });

    // ========== replaceRetries ==========
    describe('replaceRetries', () => {
        test('defaults to 10', () => {
            delete process.env.REPLACE_RETRIES;
            expect(new ConfigManager().replaceRetries).toBe(10);
        });
    });

    // ========== defaultSortId ==========
    describe('defaultSortId', () => {
        test('defaults to _uuid', () => {
            delete process.env.DEFAULT_SORT_ID;
            expect(new ConfigManager().defaultSortId).toBe('_uuid');
        });

        test('returns configured value', () => {
            process.env.DEFAULT_SORT_ID = '_id';
            expect(new ConfigManager().defaultSortId).toBe('_id');
        });
    });

    // ========== chainedSearchMaxResolvedIds ==========
    describe('chainedSearchMaxResolvedIds', () => {
        test('defaults to 10000', () => {
            delete process.env.CHAINED_SEARCH_MAX_RESOLVED_IDS;
            expect(new ConfigManager().chainedSearchMaxResolvedIds).toBe(10000);
        });

        test('returns configured value', () => {
            process.env.CHAINED_SEARCH_MAX_RESOLVED_IDS = '500';
            expect(new ConfigManager().chainedSearchMaxResolvedIds).toBe(500);
        });
    });

    // ========== graphBatchSize ==========
    describe('graphBatchSize', () => {
        test('defaults to 10', () => {
            delete process.env.GRAPH_BATCH_SIZE;
            expect(new ConfigManager().graphBatchSize).toBe(10);
        });
    });

    // ========== payloadLimit ==========
    describe('payloadLimit', () => {
        test('defaults to 50mb', () => {
            delete process.env.PAYLOAD_LIMIT;
            expect(new ConfigManager().payloadLimit).toBe('50mb');
        });

        test('returns configured value', () => {
            process.env.PAYLOAD_LIMIT = '100mb';
            expect(new ConfigManager().payloadLimit).toBe('100mb');
        });
    });

    // ========== ConfigManager fhirNotes getters ==========
    describe('ConfigManager fhirNotes getters', () => {
        const ORIGINAL_ENV = process.env;

        afterEach(() => {
            process.env = ORIGINAL_ENV;
        });

        function loadFreshConfigManager ({ fhirNotesMongoConfig, enableFullTextSearch }) {
            jest.resetModules();
            process.env = { ...ORIGINAL_ENV };
            if (enableFullTextSearch === undefined) {
                delete process.env.ENABLE_FULL_TEXT_SEARCH;
            } else {
                process.env.ENABLE_FULL_TEXT_SEARCH = enableFullTextSearch;
            }
            jest.doMock('../../../config', () => ({
                ...jest.requireActual('../../../config'),
                fhirNotesMongoConfig
            }));
            const { ConfigManager: FreshConfigManager } = require('../../../utils/configManager');
            return new FreshConfigManager();
        }

        test('fhirNotesFullTextSearchConfigured is false when config is empty, even if the flag is on', () => {
            const configManager = loadFreshConfigManager({ fhirNotesMongoConfig: {}, enableFullTextSearch: '1' });
            expect(configManager.fhirNotesFullTextSearchConfigured).toBe(false);
        });

        test('fhirNotesFullTextSearchConfigured is false when fully configured but ENABLE_FULL_TEXT_SEARCH is unset', () => {
            const configManager = loadFreshConfigManager({
                fhirNotesMongoConfig: {
                    connection: 'mongodb://host:27017', db_name: 'fhir_notes',
                    collection_name: 'clinical_notes', index_name: 'fhir-notes-text-search'
                }
            });
            expect(configManager.fhirNotesFullTextSearchConfigured).toBe(false);
        });

        test('fhirNotesFullTextSearchConfigured is true only when both fully configured and ENABLE_FULL_TEXT_SEARCH=1', () => {
            const configManager = loadFreshConfigManager({
                fhirNotesMongoConfig: {
                    connection: 'mongodb://host:27017', db_name: 'fhir_notes',
                    collection_name: 'clinical_notes', index_name: 'fhir-notes-text-search'
                },
                enableFullTextSearch: '1'
            });
            expect(configManager.fhirNotesFullTextSearchConfigured).toBe(true);
            expect(configManager.fhirNotesMongoCollectionName).toEqual('clinical_notes');
            expect(configManager.fhirNotesTextSearchIndexName).toEqual('fhir-notes-text-search');
        });

        test('fhirNotesFullTextSearchConfigured is false when any required connection field is missing, even with the flag on', () => {
            const configManager = loadFreshConfigManager({
                fhirNotesMongoConfig: { connection: 'mongodb://host:27017', db_name: 'fhir_notes' },
                enableFullTextSearch: '1'
            });
            expect(configManager.fhirNotesFullTextSearchConfigured).toBe(false);
        });
    });

    describe('isAtlasSearchEnabled', () => {
        test('returns false by default for Patient/Person/Practitioner', () => {
            expect(configManager.isAtlasSearchEnabled('Patient')).toBe(false);
            expect(configManager.isAtlasSearchEnabled('Person')).toBe(false);
            expect(configManager.isAtlasSearchEnabled('Practitioner')).toBe(false);
        });

        test('returns false for a resource type with no Atlas Search support', () => {
            setEnv('ATLAS_SEARCH_ENABLED_OBSERVATION', 'true');
            expect(configManager.isAtlasSearchEnabled('Observation')).toBe(false);
        });

        test('returns true only for the resource type whose env var is set', () => {
            setEnv('ATLAS_SEARCH_ENABLED_PATIENT', 'true');
            expect(configManager.isAtlasSearchEnabled('Patient')).toBe(true);
            expect(configManager.isAtlasSearchEnabled('Person')).toBe(false);
            expect(configManager.isAtlasSearchEnabled('Practitioner')).toBe(false);
        });

        test('supports Person and Practitioner independently', () => {
            setEnv('ATLAS_SEARCH_ENABLED_PERSON', 'true');
            setEnv('ATLAS_SEARCH_ENABLED_PRACTITIONER', '1');
            expect(configManager.isAtlasSearchEnabled('Person')).toBe(true);
            expect(configManager.isAtlasSearchEnabled('Practitioner')).toBe(true);
            expect(configManager.isAtlasSearchEnabled('Patient')).toBe(false);
        });
    });

    describe('isAtlasSearchNativeSortEnabled', () => {
        test('returns false by default', () => {
            expect(configManager.isAtlasSearchNativeSortEnabled).toBe(false);
        });

        test('returns true when ATLAS_SEARCH_NATIVE_SORT_ENABLED is set', () => {
            setEnv('ATLAS_SEARCH_NATIVE_SORT_ENABLED', 'true');
            expect(configManager.isAtlasSearchNativeSortEnabled).toBe(true);
        });
    });
    // ========== groupMemberCascadeDeleteBatchSize ==========
    describe('groupMemberCascadeDeleteBatchSize', () => {
        test('defaults to 1000 when unset or empty', () => {
            setEnv('GROUP_MEMBER_CASCADE_DELETE_BATCH_SIZE', undefined);
            expect(new ConfigManager().groupMemberCascadeDeleteBatchSize).toBe(1000);
            setEnv('GROUP_MEMBER_CASCADE_DELETE_BATCH_SIZE', '');
            expect(new ConfigManager().groupMemberCascadeDeleteBatchSize).toBe(1000);
        });

        test('uses a whole number of at least 1', () => {
            setEnv('GROUP_MEMBER_CASCADE_DELETE_BATCH_SIZE', '250');
            expect(new ConfigManager().groupMemberCascadeDeleteBatchSize).toBe(250);
            setEnv('GROUP_MEMBER_CASCADE_DELETE_BATCH_SIZE', '1');
            expect(new ConfigManager().groupMemberCascadeDeleteBatchSize).toBe(1);
        });

        test.each(['0', '-5', 'abc', 'x1'])(
            'falls back to 1000 for %p, since a Mongo limit of 0 means "no limit"',
            (value) => {
                setEnv('GROUP_MEMBER_CASCADE_DELETE_BATCH_SIZE', value);
                expect(new ConfigManager().groupMemberCascadeDeleteBatchSize).toBe(1000);
            }
        );
    });

    // ========== enableBase64FieldCloudStorageForDocumentReference ==========
    describe('enableBase64FieldCloudStorageForDocumentReference', () => {
        test.each([
            [undefined, undefined, false, false],
            ['1', undefined, false, false],
            [undefined, '1', false, true],
            ['1', '1', true, true],
            ['1', '0', false, false]
        ])(
            'global flag %p and DocumentReference flag %p give effective %p (raw %p)',
            (globalFlag, documentReferenceFlag, effective, raw) => {
                setEnv('BASE64_FIELD_CLOUD_STORAGE_ENABLED', globalFlag);
                setEnv('BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED', documentReferenceFlag);
                const cm = new ConfigManager();
                expect(cm.enableBase64FieldCloudStorageForDocumentReference).toBe(effective);
                expect(cm.base64FieldCloudStorageDocumentReferenceFlag).toBe(raw);
            }
        );
    });

    // ========== Composition section offload ==========
    describe('Composition section offload settings', () => {
        test('defaults', () => {
            setEnv('COMPOSITION_SECTION_OFFLOAD_ENABLED', undefined);
            setEnv('COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', undefined);
            setEnv('COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES', undefined);
            setEnv('COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', undefined);
            expect(configManager.enableCompositionSectionOffload).toBe(false);
            expect(configManager.compositionSectionOffloadThresholdBytes).toBe(14 * 1024 * 1024);
            expect(configManager.compositionSectionHydrateHeapFactor).toBe(4);
            expect(configManager.compositionSectionHydrateBudgetBytes).toBeGreaterThan(0);
            expect(configManager.compositionSectionHydrateBudgetBytes).toBeLessThanOrEqual(1024 * 1024 * 1024);
        });

        test.each([
            ['both flags on', 'true', 'true', true],
            ['offload flag on but base64 cloud storage off', 'false', 'true', false],
            ['offload flag off', 'true', 'false', false]
        ])('enable flag: %s', (_name, cloudStorage, offload, expected) => {
            setEnv('BASE64_FIELD_CLOUD_STORAGE_ENABLED', cloudStorage);
            setEnv('COMPOSITION_SECTION_OFFLOAD_ENABLED', offload);
            expect(configManager.enableCompositionSectionOffload).toBe(expected);
        });

        test('overrides are parsed', () => {
            setEnv('COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', '1048576');
            setEnv('COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', '6');
            expect(configManager.compositionSectionOffloadThresholdBytes).toBe(1048576);
            expect(configManager.compositionSectionHydrateHeapFactor).toBe(6);
        });

        test('the hydrate budget is capped at 25% of the worker heap', () => {
            setEnv('COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES', String(Number.MAX_SAFE_INTEGER));
            const heapLimit = require('v8').getHeapStatistics().heap_size_limit;
            expect(configManager.compositionSectionHydrateBudgetBytes).toBe(Math.floor(heapLimit * 0.25));
        });

        test.each([
            ['the upper bound', String(15 * 1024 * 1024), 15 * 1024 * 1024],
            ['the lower bound', '1', 1],
            ['a value with surrounding spaces', ' 2048 ', 2048],
            ['an empty value (falls back to the default)', '', 14 * 1024 * 1024],
            ['a blank value (falls back to the default)', '   ', 14 * 1024 * 1024]
        ])('the threshold accepts %s', (_name, value, expected) => {
            setEnv('COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', value);
            expect(configManager.compositionSectionOffloadThresholdBytes).toBe(expected);
            expect(() => configManager.assertCompositionSectionOffloadConfig()).not.toThrow();
        });

        test('valid defaults pass the startup check', () => {
            setEnv('COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', undefined);
            setEnv('COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES', undefined);
            setEnv('COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', undefined);
            expect(configManager.assertCompositionSectionOffloadConfig()).toBeUndefined();
        });

        test.each([
            ['offload on, base64 cloud storage off', 'true', 'false', 1],
            ['both on', 'true', 'true', 0],
            ['offload off', 'false', 'false', 0]
        ])('startup check warns when the offload is inactive: %s', (_name, offload, cloudStorage, expectedWarnings) => {
            logWarn.mockClear();
            setEnv('COMPOSITION_SECTION_OFFLOAD_ENABLED', offload);
            setEnv('BASE64_FIELD_CLOUD_STORAGE_ENABLED', cloudStorage);
            configManager.assertCompositionSectionOffloadConfig();
            expect(logWarn).toHaveBeenCalledTimes(expectedWarnings);
        });

        test.each([
            ['COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', 'abc'],
            ['COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', '0'],
            ['COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', '-5'],
            ['COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', String(16 * 1024 * 1024)],
            ['COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', '1.5'],
            ['COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES', '0'],
            ['COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES', 'lots'],
            ['COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', '0'],
            ['COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', '0.5'],
            ['COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', '65'],
            ['COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', 'x']
        ])('%s=%s fails fast with a typed error that does not echo the value', (name, value) => {
            setEnv(name, value);
            let thrown;
            try {
                configManager.assertCompositionSectionOffloadConfig();
            } catch (e) {
                thrown = e;
            }
            expect(thrown).toBeInstanceOf(ConfigValueError);
            expect(thrown.variable).toBe(name);
            expect(thrown.message).toContain(name);
        });

        test('the error message does not echo the offending value', () => {
            setEnv('COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES', 'secret-looking-value');
            expect(() => configManager.assertCompositionSectionOffloadConfig())
                .toThrow(expect.objectContaining({ message: expect.not.stringContaining('secret-looking-value') }));
        });

        test('the heap factor accepts its upper bound', () => {
            setEnv('COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', '64');
            expect(configManager.compositionSectionHydrateHeapFactor).toBe(64);
        });

        test('a fractional heap factor is accepted', () => {
            setEnv('COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR', '2.5');
            expect(configManager.compositionSectionHydrateHeapFactor).toBe(2.5);
        });
    });
});
