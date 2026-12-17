/**
 * Returns the database name for this Jest worker. Workers share one mongod, so each gets its own
 * databases and `dropDatabase()` in one worker cannot wipe data another worker is using.
 * @param {string} baseName
 * @returns {string}
 */
function getWorkerDatabaseName (baseName) {
    return `${baseName}-w${process.env.JEST_WORKER_ID || '1'}`;
}

/**
 * Removes the per-worker suffix from a database name, so `fhir-w2` becomes `fhir`. Expected files
 * hold the plain name.
 * @param {string} databaseName
 * @returns {string}
 */
function stripWorkerDatabaseSuffix (databaseName) {
    return databaseName.replace(/-w\d+$/, '');
}

module.exports = {
    getWorkerDatabaseName,
    stripWorkerDatabaseSuffix
};
