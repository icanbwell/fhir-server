const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { beforeAll, describe, test, expect } = require('@jest/globals');

const SCRIPT = path.resolve(__dirname, '../../../../admin/scripts/migrateDocumentReferenceGridFsAttachments.js');

// the argument forms the admin-job Action produces: `--flag,value` split on commas, no `=`
const CASES = [
    ['ids: one id', ['--ids', 'a'], 'ids', ['a']],
    ['ids: several ids after one flag', ['--ids', 'a', 'b'], 'ids', ['a', 'b']],
    ['ids: a repeated flag', ['--ids', 'a', '--ids', 'b'], 'ids', ['a', 'b']],
    ['ids: a comma inside one value', ['--ids=a,b'], 'ids', ['a', 'b']],
    ['ids: absent', ['--dryRun'], 'ids', undefined],
    ['dryRun: the flag alone', ['--dryRun'], 'dryRun', true],
    ['dryRun: the word false', ['--dryRun', 'false'], 'dryRun', false],
    ['dryRun: the word true', ['--dryRun', 'true'], 'dryRun', true],
    ['startId stays a string when it looks like a number', ['--startId', '123456789012345678901234'], 'startId', '123456789012345678901234'],
    ['endId', ['--endId', '65f1a2b3c4d5e6f708192a3b'], 'endId', '65f1a2b3c4d5e6f708192a3b'],
    ['collection', ['--collection', 'history'], 'collection', 'history'],
    ['thresholdKB zero is the number 0', ['--thresholdKB', '0'], 'thresholdKB', 0],
    ['count', ['--count', '5'], 'count', 5],
    ['batchSize', ['--batchSize', '50'], 'batchSize', 50],
    ['dry-run, the spelling of the other admin scripts', ['--dry-run'], 'dryRun', true],
    ['dry-run with the word false', ['--dry-run', 'false'], 'dryRun', false],
    ['start-id stays a string', ['--start-id', '123456789012345678901234'], 'startId', '123456789012345678901234'],
    ['end-id', ['--end-id', '65f1a2b3c4d5e6f708192a3b'], 'endId', '65f1a2b3c4d5e6f708192a3b'],
    ['batch-size', ['--batch-size', '50'], 'batchSize', 50],
    ['from-date', ['--from-date', '2024-01-01'], 'fromDate', '2024-01-01']
];

// spellings that are neither declared nor a kebab-case form of a declared option
const UNKNOWN_OPTIONS = [['--dryrun'], ['--startid'], ['--batchsize', '5'], ['--bogus']];

// yargs is an ES module that jest cannot load, so the parser runs in a plain node process, once for all cases
describe('migrateDocumentReferenceGridFsAttachments parameters', () => {
    let parsed;
    beforeAll(() => {
        const out = execFileSync(process.execPath, ['-e', `
            const { parseParameters } = require(process.env.SCRIPT);
            console.log(JSON.stringify(JSON.parse(process.env.CASES).map((args) => parseParameters(args))));
        `], { env: { ...process.env, SCRIPT, CASES: JSON.stringify(CASES.map((c) => c[1])) }, encoding: 'utf8' });
        parsed = JSON.parse(out.trim().split('\n').pop());
    });

    test.each(CASES.map((c, i) => [c[0], i, c[2], c[3]]))('%s', (_name, index, key, expected) => {
        expect(parsed[index][key]).toEqual(expected);
    });

    test.each(UNKNOWN_OPTIONS)('an undeclared option %s stops the script before anything runs', (...args) => {
        const result = spawnSync(process.execPath, ['-e', `
            const { parseParameters } = require(process.env.SCRIPT);
            parseParameters(JSON.parse(process.env.ARGS));
            console.log('PARSED');
        `], { env: { ...process.env, SCRIPT, ARGS: JSON.stringify(args) }, encoding: 'utf8' });

        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain('PARSED');
        expect(result.stderr).toContain('Unknown argument');
    });
});
