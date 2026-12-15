const POLL_INTERVAL_MS = 50;
const DEFAULT_TIMEOUT_MS = 15000;

/**
 * Lists the collections of `db` until every name in `expectedNames` is present or `timeoutMs`
 * has passed, and returns the last list of names so the caller can assert on it. Collections
 * created by a post-request task, such as a history collection, can appear after
 * `waitTillDoneAsync` returns, because that call does not wait for a task that is still running
 * when the queue is already empty.
 * @param {{db: import('mongodb').Db, expectedNames: string[], timeoutMs?: number}} options
 * @returns {Promise<string[]>}
 */
async function waitForCollectionsAsync ({ db, expectedNames, timeoutMs = DEFAULT_TIMEOUT_MS }) {
    const deadline = Date.now() + timeoutMs;
    let collectionNames;
    do {
        const collections = await db.listCollections().toArray();
        collectionNames = collections.map(collection => collection.name);
        if (expectedNames.every(name => collectionNames.includes(name))) {
            return collectionNames;
        }
        await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    } while (Date.now() < deadline);
    return collectionNames;
}

module.exports = {
    waitForCollectionsAsync
};
