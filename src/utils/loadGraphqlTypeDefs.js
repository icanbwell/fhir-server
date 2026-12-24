const fs = require('fs');
const path = require('path');
const { mergeTypeDefs } = require('@graphql-tools/merge');

/**
 * Merges every .graphql file under a schema directory into one type definition document. Files
 * are read in sorted path order: when two files define the same type, the descriptions of the
 * later file win, and directory listing order differs between macOS, Linux and container
 * filesystems, so an unsorted read would give a different schema on each.
 * @param {string} schemasDir
 * @return {import('graphql').DocumentNode}
 */
function loadGraphqlTypeDefs (schemasDir) {
    const files = fs.globSync('**/*.graphql', { cwd: schemasDir }).sort();
    return mergeTypeDefs(files.map((file) => fs.readFileSync(path.join(schemasDir, file), 'utf8')));
}

module.exports = { loadGraphqlTypeDefs };
