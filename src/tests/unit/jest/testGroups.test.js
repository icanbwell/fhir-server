const fs = require('fs');
const path = require('path');
const { describe, test, expect } = require('@jest/globals');
const {
    TEST_GROUPS,
    TEST_GROUP_ENV_VAR,
    clickHouseTestFiles,
    getTestGroup,
    groupNeedsClickHouse,
    getGroupTestPathConfig
} = require('../../../../jest/testGroups');

const repoRoot = path.resolve(__dirname, '../../../..');

describe('clickHouseTestFiles', () => {
    test('lists only files that exist', () => {
        const missing = clickHouseTestFiles.filter((file) => !fs.existsSync(path.join(repoRoot, file)));

        expect(missing).toEqual([]);
    });

    test('has no duplicates', () => {
        expect(new Set(clickHouseTestFiles).size).toBe(clickHouseTestFiles.length);
    });

    test('lists only integration tests', () => {
        const outside = clickHouseTestFiles.filter(
            (file) => !file.startsWith('src/tests/integration/') || !file.endsWith('.test.js')
        );

        expect(outside).toEqual([]);
    });
});

describe('getTestGroup', () => {
    test.each([
        ['unset', {}, undefined],
        ['empty', { [TEST_GROUP_ENV_VAR]: '' }, undefined],
        ['default', { [TEST_GROUP_ENV_VAR]: 'default' }, TEST_GROUPS.DEFAULT],
        ['clickhouse', { [TEST_GROUP_ENV_VAR]: 'clickhouse' }, TEST_GROUPS.CLICKHOUSE]
    ])('returns the group when %s', (_name, env, expected) => {
        expect(getTestGroup(env)).toBe(expected);
    });

    test('rejects an unknown group instead of silently running everything', () => {
        expect(() => getTestGroup({ [TEST_GROUP_ENV_VAR]: 'clickhous' })).toThrow(/must be one of/);
    });
});

describe('groupNeedsClickHouse', () => {
    test.each([
        [undefined, true],
        [TEST_GROUPS.CLICKHOUSE, true],
        [TEST_GROUPS.DEFAULT, false]
    ])('group %s needs the container: %s', (group, expected) => {
        expect(groupNeedsClickHouse(group)).toBe(expected);
    });
});

describe('getGroupTestPathConfig', () => {
    test('clickhouse group runs exactly the listed files', () => {
        const config = getGroupTestPathConfig(TEST_GROUPS.CLICKHOUSE);

        expect(config.testMatch).toEqual(clickHouseTestFiles.map((file) => `<rootDir>/${file}`));
        expect(config.testPathIgnorePatterns).toEqual([]);
    });

    test('default group ignores each listed file, and only that file', () => {
        const { testMatch, testPathIgnorePatterns } = getGroupTestPathConfig(TEST_GROUPS.DEFAULT);
        const ignored = testPathIgnorePatterns.map((pattern) => new RegExp(pattern.replace('<rootDir>', repoRoot)));

        expect(testMatch).toBeUndefined();
        for (const file of clickHouseTestFiles) {
            expect(ignored.some((regex) => regex.test(path.join(repoRoot, file)))).toBe(true);
        }
        const neighbour = path.join(repoRoot, 'src/tests/integration/group/group_member_streaming_read.test.js');
        expect(ignored.some((regex) => regex.test(neighbour))).toBe(false);
    });

    test('no group selects every test', () => {
        expect(getGroupTestPathConfig(undefined)).toEqual({ testPathIgnorePatterns: [] });
    });
});
