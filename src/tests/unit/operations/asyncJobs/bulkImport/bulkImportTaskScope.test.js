const { describe, test, expect } = require('@jest/globals');
const {
    getBulkImportTaskScope
} = require('../../../../../operations/asyncJobs/bulkImport/bulkImportTaskScope');

const OWNER = 'https://www.icanbwell.com/owner';
const ACCESS = 'https://www.icanbwell.com/access';
const SAA = 'https://www.icanbwell.com/sourceAssigningAuthority';

describe('getBulkImportTaskScope', () => {
    test.each([
        {
            name: 'names the Task type and the owner and access codes the Task carries',
            security: [
                { system: OWNER, code: 'bwell' },
                { system: ACCESS, code: 'clientx' },
                { system: SAA, code: 'bwell' }
            ],
            expected: 'user/Task.write access/bwell.* access/clientx.*'
        },
        {
            name: 'lists each access code once',
            security: [
                { system: OWNER, code: 'bwell' },
                { system: ACCESS, code: 'clientx' },
                { system: ACCESS, code: 'clientx' },
                { system: ACCESS, code: 'clienty' }
            ],
            expected: 'user/Task.write access/bwell.* access/clientx.* access/clienty.*'
        },
        {
            name: 'grants every access code to a Task with no access tags, as its creator held',
            security: [{ system: OWNER, code: 'bwell' }, { system: SAA, code: 'bwell' }],
            expected: 'user/Task.write access/*.*'
        },
        {
            name: 'grants every access code to a Task with no security tags',
            security: undefined,
            expected: 'user/Task.write access/*.*'
        },
        {
            name: 'leaves out a code that would split the scope string',
            security: [
                { system: OWNER, code: 'bwell' },
                { system: ACCESS, code: 'client x' },
                { system: ACCESS, code: 'clienty' }
            ],
            expected: 'user/Task.write access/bwell.* access/clienty.*'
        }
    ])('$name', ({ security, expected }) => {
        const task = { resourceType: 'Task', id: 'task-1', meta: { security } };

        expect(getBulkImportTaskScope(task)).toBe(expected);
    });

    test('never names a scope for another resource type or an action beyond write', () => {
        const scope = getBulkImportTaskScope({ meta: { security: [{ system: ACCESS, code: 'clientx' }] } });

        expect(scope.split(' ').filter((token) => !token.startsWith('access/'))).toEqual(['user/Task.write']);
    });
});
