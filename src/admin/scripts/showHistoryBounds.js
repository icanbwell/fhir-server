#!/usr/bin/env node
/**
 * Show the oldest and the newest record of one resource type's MongoDB history collection, ordered by
 * `resource.meta.lastUpdated` (the indexed field of every `*_History` collection, so each lookup is a
 * single index read per shard, not a collection scan).
 *
 * For each of the two records it logs the MongoDB `_id`, `resource._uuid` and `resource.meta.lastUpdated`.
 * Read-only: nothing is written or deleted. Only identifiers and a timestamp are logged, never the resource body.
 *
 * Usage:
 *   node src/admin/scripts/showHistoryBounds.js --resource-type Encounter
 *   node src/admin/scripts/showHistoryBounds.js --resource-type Encounter,Coverage,Goal
 */

const { logInfo, logError } = require('../../operations/common/logging');
const { historyCloudStoragePrefix } = require('../../operations/history/historyCloudStorageStubs');

const LAST_UPDATED_FIELD = 'resource.meta.lastUpdated';
const PROJECTION = Object.freeze({ _id: 1, 'resource._uuid': 1, [LAST_UPDATED_FIELD]: 1 });

const USAGE = `
Usage: node src/admin/scripts/showHistoryBounds.js --resource-type <type>[,<type>...]

Shows the oldest and the newest record of each resource type's MongoDB history collection by
resource.meta.lastUpdated, with each record's MongoDB _id, resource._uuid and lastUpdated.
MongoDB connection comes from the standard FHIR server environment.

Options:
  --resource-type <types> Comma-separated resource types whose history to inspect,
                          e.g. Encounter or Encounter,Coverage,Goal (required)
  --help, -h              Show this help
`;

/**
 * @typedef {Object} ParsedOptions
 * @property {string[]} [resourceTypes]
 * @property {boolean} help
 */

/**
 * Splits a comma-separated list of resource types, trimming blanks and dropping duplicates.
 * @param {string} raw
 * @returns {string[]}
 * @throws {Error} when the list has an empty entry
 */
function parseResourceTypes (raw) {
    const types = raw.split(',').map((type) => type.trim());
    if (types.some((type) => type === '')) {
        throw new Error(`--resource-type has an empty entry: ${raw}`);
    }
    return [...new Set(types)];
}

/**
 * Parses the command line.
 * @param {string[]} argv
 * @returns {ParsedOptions}
 * @throws {Error} on an unknown flag or a missing value or resource type
 */
function parseArgs (argv) {
    const options = { help: false };
    for (let i = 0; i < argv.length; i++) {
        const flag = argv[i];
        switch (flag) {
            case '--help':
            case '-h':
                options.help = true;
                break;
            case '--resource-type': {
                const value = argv[++i];
                if (!value || value.startsWith('--')) {
                    throw new Error('--resource-type requires a value');
                }
                options.resourceTypes = parseResourceTypes(value);
                break;
            }
            default:
                throw new Error(`Unknown argument: ${flag}`);
        }
    }
    if (!options.help && !options.resourceTypes) {
        throw new Error('--resource-type is required');
    }
    return options;
}

/**
 * Reduces a history document to the three fields this script reports.
 * @param {Object|null} doc
 * @returns {{mongoId: string, uuid: (string|undefined), lastUpdated: (string|undefined)}|null}
 */
function toBoundSummary (doc) {
    if (!doc) {
        return null;
    }
    const lastUpdated = doc.resource?.meta?.lastUpdated;
    return {
        mongoId: String(doc._id),
        uuid: doc.resource?._uuid,
        lastUpdated: lastUpdated instanceof Date ? lastUpdated.toISOString() : lastUpdated
    };
}

/**
 * Reads the first record of the collection in the given `lastUpdated` order.
 * @param {import('mongodb').Collection} collection
 * @param {1|-1} direction 1 for the oldest record, -1 for the newest
 * @returns {Promise<{mongoId: string, uuid: (string|undefined), lastUpdated: (string|undefined)}|null>}
 */
async function findBoundAsync (collection, direction) {
    const docs = await collection
        .find({ [LAST_UPDATED_FIELD]: { $exists: true } }, { projection: PROJECTION })
        .sort({ [LAST_UPDATED_FIELD]: direction })
        .limit(1)
        .toArray();
    return toBoundSummary(docs[0] ?? null);
}

/**
 * Finds the oldest and the newest record of a history collection.
 * @param {import('mongodb').Collection} collection
 * @returns {Promise<{oldest: Object|null, newest: Object|null}>}
 */
async function findHistoryBoundsAsync (collection) {
    const [oldest, newest] = await Promise.all([
        findBoundAsync(collection, 1),
        findBoundAsync(collection, -1)
    ]);
    return { oldest, newest };
}

/**
 * @returns {Promise<number>} exit code: 0 on success, 1 on bad arguments or a failed read
 */
async function main () {
    let options;
    try {
        options = parseArgs(process.argv.slice(2));
    } catch (error) {
        logError(error.message);
        logInfo(USAGE);
        return 1;
    }
    if (options.help) {
        logInfo(USAGE);
        return 0;
    }

    // Required here, not at the top, so the helpers can be unit-tested without loading the whole server.
    const { createContainer } = require('../../createContainer');
    const container = createContainer();
    const { mongoDatabaseManager } = container;
    let exitCode = 0;
    try {
        const historyDb = await mongoDatabaseManager.getResourceHistoryDbAsync();
        for (const resourceType of options.resourceTypes) {
            const collectionName = historyCloudStoragePrefix(resourceType);
            try {
                const { oldest, newest } = await findHistoryBoundsAsync(historyDb.collection(collectionName));
                logInfo('History bounds', { resourceType, collection: collectionName, oldest, newest });
            } catch (error) {
                // keep going: one failing type must not hide the others
                logError('Failed to read history bounds', { resourceType, collection: collectionName, error: error.message });
                exitCode = 1;
            }
        }
        return exitCode;
    } catch (error) {
        logError('Failed to connect to the history database', { error: error.message });
        return 1;
    } finally {
        await mongoDatabaseManager.disconnectAsync();
    }
}

if (require.main === module) {
    main()
        .then((code) => process.exit(code))
        .catch((error) => {
            logError('Fatal error', { error: error.message, stack: error.stack });
            process.exit(1);
        });
}

module.exports = {
    parseArgs,
    parseResourceTypes,
    toBoundSummary,
    findBoundAsync,
    findHistoryBoundsAsync
};
