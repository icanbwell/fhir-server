const { SecurityTagSystem } = require('../../../utils/securityTagSystem');

/**
 * Returns the codes of the Task's security tags of the given system, each once, leaving out a code
 * that would split a scope string.
 * @param {Object} task
 * @param {string} system
 * @returns {string[]}
 */
const codesOf = (task, system) => [
    ...new Set(
        (task?.meta?.security || [])
            .filter((tag) => tag.system === system && typeof tag.code === 'string')
            .map((tag) => tag.code)
            .filter((code) => code.length > 0 && !/\s/.test(code))
    )
];

/**
 * Returns the scope the orchestrator writes a bulk-import Task with: write on the Task type and
 * access to the owner and access codes the Task itself carries, which is what the write pipeline's
 * scope and access checks need to see and change it and no more. A Task created by a caller with
 * every access code has no access tags, so it gets every access code. The scope comes from the
 * stored Task, never from a message.
 * @param {Object} task
 * @returns {string} a scope string
 */
const getBulkImportTaskScope = (task) => {
    const accessCodes = codesOf(task, SecurityTagSystem.access);
    const codes = accessCodes.length === 0
        ? ['*']
        : [...new Set([...codesOf(task, SecurityTagSystem.owner), ...accessCodes])];
    return ['user/Task.write', ...codes.map((code) => `access/${code}.*`)].join(' ');
};

module.exports = { getBulkImportTaskScope };
