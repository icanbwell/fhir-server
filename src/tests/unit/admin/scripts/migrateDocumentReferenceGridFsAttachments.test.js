const path = require('path');
const { execFileSync } = require('child_process');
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
    ['batchSize', ['--batchSize', '50'], 'batchSize', 50]
];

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
});
