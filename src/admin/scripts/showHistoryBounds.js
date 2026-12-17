#!/usr/bin/env node
/**
 * Show the oldest and the newest record of one resource type's MongoDB history collection, ordered by
 * `resource.meta.lastUpdated` (the indexed field of every `*_History` collection, so each lookup is a
 * single index read per shard, not a collection scan). The index is forced with a hint, so a collection
 * that lacks it fails fast instead of scanning, and every query has a server-side time limit.
 *
 * For each of the two records it logs the MongoDB `_id`, `resource._uuid` and `resource.meta.lastUpdated`.
 * Read-only: nothing is written or deleted. Only identifiers and a timestamp are logged, never the resource body.
 * Run with --help for usage.
 */

const { logInfo, logError } = require('../../operations/common/logging');
const { historyCloudStoragePrefix } = require('../../operations/history/historyCloudStorageStubs');

const LAST_UPDATED_FIELD = 'resource.meta.lastUpdated';
const LAST_UPDATED_INDEX_NAME = 'history_resource_lastUpdated';
const QUERY_MAX_TIME_MS = 60000;
const RESOURCE_TYPE_PATTERN = /^[A-Z][A-Za-z]+$/;
const OLDEST_FIRST = 1;
const NEWEST_FIRST = -1;
const PROJECTION = Object.freeze({ _id: 1, 'resource._uuid': 1, [LAST_UPDATED_FIELD]: 1 });

const USAGE = `
Usage: node src/admin/scripts/showHistoryBounds.js --resource-type <type>[,<type>...]

Shows the oldest and the newest record of each resource type's MongoDB history collection by
resource.meta.lastUpdated, with each record's MongoDB _id, resource._uuid and lastUpdated.
Examples: --resource-type Encounter, --resource-type Encounter,Coverage,Goal
MongoDB connection comes from the standard FHIR server environment.

Options:
  --resource-type <types> Comma-separated resource types whose history to inspect,
                          e.g. Encounter or Encounter,Coverage,Goal (required)
  --help, -h              Show this help
`;

/**
 * @typedef {Object} BoundSummary
 * @property {string} mongoId
 * @property {string|undefined} uuid
 * @property {string|undefined} lastUpdated
 */

/**
 * @typedef {Object} ParsedOptions
 * @property {string[]} [resourceTypes]
 * @property {boolean} help
 */

/**
 * Splits a comma-separated list of resource types, trimming blanks and dropping duplicates.
 * @param {string} raw
 * @returns {string[]}
 * @throws {Error} when the list has an empty entry or an entry that is not a resource type name
 */
function parseResourceTypes(raw) {
    const types = raw.split(',').map((type) => type.trim());
    if (types.some((type) => type === '')) {
        throw new Error(`--resource-type has an empty entry: ${raw}`);
    }
    const invalid = types.find((type) => !RESOURCE_TYPE_PATTERN.test(type));
    if (invalid) {
        throw new Error(`--resource-type is not a resource type: ${invalid}`);
    }
    return [...new Set(types)];
}

/**
 * Parses the command line.
 * @param {string[]} argv
 * @returns {ParsedOptions}
 * @throws {Error} on an unknown flag or a missing value or resource type
 */
function parseArgs(argv) {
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
                if (options.resourceTypes) {
                    throw new Error(
                        '--resource-type may only be given once; use a comma-separated list'
                    );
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
 * @returns {BoundSummary|null}
 */
function toBoundSummary(doc) {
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
 * @returns {Promise<BoundSummary|null>}
 */
async function findBoundAsync(collection, direction) {
    // Only date values count: entries with a missing or null lastUpdated sort first on an ascending read
    // and would otherwise be returned as the "oldest" record ($exists would still match a null value).
    const docs = await collection
        .find({ [LAST_UPDATED_FIELD]: { $type: 'date' } }, { projection: PROJECTION })
        .sort({ [LAST_UPDATED_FIELD]: direction })
        .hint(LAST_UPDATED_INDEX_NAME)
        .maxTimeMS(QUERY_MAX_TIME_MS)
        .limit(1)
        .toArray();
    return toBoundSummary(docs[0] ?? null);
}

/**
 * Finds the oldest and the newest record of a history collection.
 * @param {import('mongodb').Collection} collection
 * @returns {Promise<{oldest: BoundSummary|null, newest: BoundSummary|null}>}
 */
async function findHistoryBoundsAsync(collection) {
    const [oldest, newest] = await Promise.all([
        findBoundAsync(collection, OLDEST_FIRST),
        findBoundAsync(collection, NEWEST_FIRST)
    ]);
    return { oldest, newest };
}

/**
 * Whether the named collection exists, so a mistyped resource type is reported instead of looking
 * like an empty history.
 * @param {import('mongodb').Db} db
 * @param {string} collectionName
 * @returns {Promise<boolean>}
 */
async function collectionExistsAsync(db, collectionName) {
    return db.listCollections({ name: collectionName }, { nameOnly: true }).hasNext();
}

/**
 * Logs the history bounds of each resource type. One failing type does not stop the others.
 * @param {import('mongodb').Db} historyDb
 * @param {string[]} resourceTypes
 * @returns {Promise<number>} 0 when every type was read, 1 when any type failed or has no collection
 */
async function reportHistoryBoundsAsync(historyDb, resourceTypes) {
    let exitCode = 0;
    for (const resourceType of resourceTypes) {
        // the history-bucket prefix of a type is equal to the name of its MongoDB history collection
        const collection = historyCloudStoragePrefix(resourceType);
        try {
            if (!(await collectionExistsAsync(historyDb, collection))) {
                logError('History collection not found, check the resource type', {
                    resourceType,
                    collection
                });
                exitCode = 1;
                continue;
            }
            const { oldest, newest } = await findHistoryBoundsAsync(
                historyDb.collection(collection)
            );
            // Documents without a date lastUpdated are never reported as a bound; the estimated total
            // (collection metadata, no scan) shows when documents remain that the bounds do not cover.
            const estimatedDocuments = await historyDb
                .collection(collection)
                .estimatedDocumentCount();
            logInfo('History bounds', {
                resourceType,
                collection,
                estimatedDocuments,
                oldest,
                newest
            });
        } catch (error) {
            // keep going: one failing type must not hide the others
            logError('Failed to read history bounds', {
                resourceType,
                collection,
                error: error.message
            });
            exitCode = 1;
        }
    }
    return exitCode;
}

/**
 * @returns {Promise<number>} exit code: 0 on success, 1 on bad arguments or a failed read
 */
async function main() {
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
    try {
        const historyDb = await mongoDatabaseManager.getResourceHistoryDbAsync();
        return await reportHistoryBoundsAsync(historyDb, options.resourceTypes);
    } catch (error) {
        logError('Failed to report history bounds', { error: error.message });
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
    findHistoryBoundsAsync,
    reportHistoryBoundsAsync
};
