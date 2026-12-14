/**
 * Splits the integration suite into the tests that need the real ClickHouse container and the
 * rest, so the CI runners for the rest don't start a container they never talk to.
 *
 * Selected with the JEST_TEST_GROUP env var:
 *   - `default`: every integration test except the ClickHouse ones; globalSetup starts MongoDB only.
 *   - `clickhouse`: only the ClickHouse tests; globalSetup starts MongoDB and ClickHouse.
 *   - unset (local runs): every integration test; globalSetup starts MongoDB and ClickHouse.
 *
 * A test belongs in `clickHouseTestFiles` when it, or a helper it requires, enables ClickHouse
 * (`ENABLE_CLICKHOUSE=1`), reads `CLICKHOUSE_HOST`, or builds a real `ClickHouseClientManager`. A
 * test missing from the list fails in the `default` group with a ClickHouse connection error,
 * since no container is running there.
 */
const TEST_GROUP_ENV_VAR = 'JEST_TEST_GROUP';

const TEST_GROUPS = Object.freeze({
    DEFAULT: 'default',
    CLICKHOUSE: 'clickhouse'
});

const clickHouseTestFiles = [
    'src/tests/integration/accessHistory/access_history/access_history.test.js',
    'src/tests/integration/clickhouseOnly/accessHistory/accessHistoryAggUpgrade.test.js',
    'src/tests/integration/clickhouseOnly/accessHistory/accessHistoryRepository.test.js',
    'src/tests/integration/clickhouseOnly/accessLog/accessLogClickHouseApiSearch.test.js',
    'src/tests/integration/clickhouseOnly/accessLog/accessLogClickHouseRead.test.js',
    'src/tests/integration/clickhouseOnly/auditEvent/auditEventClickHouseApiSearch.test.js',
    'src/tests/integration/clickhouseOnly/auditEvent/auditEventClickHouseRead.test.js',
    'src/tests/integration/clickhouseOnly/clickHouseTestRunner.test.js',
    'src/tests/integration/clickhouseOnly/clickhouse_only_repository.test.js',
    'src/tests/integration/dataLayer/databaseBulkInserter/databaseBulkInserter.test.js',
    'src/tests/integration/export/export.group.clickhouse.test.js',
    'src/tests/integration/group/groupGraphReadAudit.test.js',
    'src/tests/integration/group/group_clickhouse_id_and_tenant.test.js',
    'src/tests/integration/group/group_concurrency.test.js',
    'src/tests/integration/group/group_create_operations.test.js',
    'src/tests/integration/group/group_default_fhir_behavior.test.js',
    'src/tests/integration/group/group_delete_operations.test.js',
    'src/tests/integration/group/group_error_handling.test.js',
    'src/tests/integration/group/group_fast_merge_member_preservation.test.js',
    'src/tests/integration/group/group_fhir_r4b_compliance.test.js',
    'src/tests/integration/group/group_hybrid_storage_correctness.test.js',
    'src/tests/integration/group/group_member_lifecycle.test.js',
    'src/tests/integration/group/group_mongo_member_preservation.test.js',
    'src/tests/integration/group/group_pagination_clickhouse.test.js',
    'src/tests/integration/group/group_patch_operations.test.js',
    'src/tests/integration/group/group_promotion.test.js',
    'src/tests/integration/group/group_read_clickhouse.test.js',
    'src/tests/integration/group/group_reference_search.test.js',
    'src/tests/integration/group/group_search_advanced.test.js',
    'src/tests/integration/group/group_search_all_parameters.test.js',
    'src/tests/integration/group/group_streaming_clickhouse.test.js',
    'src/tests/integration/group/group_update_operations.test.js',
    'src/tests/integration/group/group_with_external_storage_header.test.js',
    'src/tests/integration/history/binaryHistoryClickHouse/binaryHistoryClickHouse.test.js',
    'src/tests/integration/operations/writePipeline/operations/patch/patch.groupMembers.test.js',
    'src/tests/integration/scripts/applyClickHouseDDL.test.js'
];

/**
 * Reads the selected test group.
 * @param {Record<string, string|undefined>} [env]
 * @returns {string|undefined} a value of TEST_GROUPS, or undefined when every test should run
 */
function getTestGroup (env = process.env) {
    const group = env[TEST_GROUP_ENV_VAR];
    if (group === undefined || group === '') {
        return undefined;
    }
    if (!Object.values(TEST_GROUPS).includes(group)) {
        throw new Error(
            `${TEST_GROUP_ENV_VAR} must be one of ${Object.values(TEST_GROUPS).join(', ')}, got "${group}"`
        );
    }
    return group;
}

/**
 * Whether globalSetup should start the ClickHouse container for the selected group.
 * @param {string|undefined} group
 * @returns {boolean}
 */
function groupNeedsClickHouse (group) {
    return group !== TEST_GROUPS.DEFAULT;
}

/**
 * Escapes a path for use inside a jest path regex.
 * @param {string} path
 * @returns {string}
 */
function escapeRegExp (path) {
    return path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Jest config overrides that select the tests of a group.
 * @param {string|undefined} group
 * @returns {{testMatch?: string[], testPathIgnorePatterns: string[]}}
 */
function getGroupTestPathConfig (group) {
    if (group === TEST_GROUPS.CLICKHOUSE) {
        return {
            testMatch: clickHouseTestFiles.map((file) => `<rootDir>/${file}`),
            testPathIgnorePatterns: []
        };
    }
    if (group === TEST_GROUPS.DEFAULT) {
        return {
            testPathIgnorePatterns: clickHouseTestFiles.map((file) => `<rootDir>/${escapeRegExp(file)}$`)
        };
    }
    return { testPathIgnorePatterns: [] };
}

module.exports = {
    TEST_GROUP_ENV_VAR,
    TEST_GROUPS,
    clickHouseTestFiles,
    getTestGroup,
    groupNeedsClickHouse,
    getGroupTestPathConfig
};
