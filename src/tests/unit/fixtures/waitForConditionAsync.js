/**
 * How many event-loop turns waitForConditionAsync allows before it fails
 */
const MAX_EVENT_LOOP_TURNS = 1000;

/**
 * Polls until `condition` holds, one event-loop turn at a time, and fails with a clear error
 * after MAX_EVENT_LOOP_TURNS instead of running into the Jest timeout. For side effects that
 * land on a later tick, such as a response's 'close' event.
 * @param {() => boolean} condition
 * @returns {Promise<void>}
 */
async function waitForConditionAsync(condition) {
    for (let turn = 0; turn < MAX_EVENT_LOOP_TURNS; turn++) {
        if (condition()) {
            return;
        }
        await new Promise((resolve) => setImmediate(resolve));
    }
    throw new Error(`condition not met within ${MAX_EVENT_LOOP_TURNS} event-loop turns`);
}

module.exports = {
    waitForConditionAsync
};
