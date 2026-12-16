const { createContainer } = require('../createContainer');
const { CronJobRunner } = require('./cronJobRunner');
const { logInfo, logError } = require('../operations/common/logging');

/**
 * main function
 * @returns {Promise<void>}
 */
async function main() {
    const currentDateTime = new Date();

    logInfo(
        `[${currentDateTime}] Running cron job script runner`
    );

    // set up all the standard services in the container
    const container = createContainer();

    // now add our class
    container.register(
        'cronJobRunner',
        (c) =>
            new CronJobRunner({
                databaseQueryFactory: c.databaseQueryFactory,
                databaseExportManager: c.databaseExportManager,
                exportManager: c.exportManager,
                configManager: c.configManager,
                postSaveProcessor: c.postSaveProcessor,
                bulkExportEventProducer: c.bulkExportEventProducer,
                k8sClient: c.k8sClient
            })
    );

    /**
     * @type {CronJobRunner}
     */
    const cronJobRunner = container.cronJobRunner;
    let exportError = null;
    try {
        await cronJobRunner.processAsync();
    } catch (error) {
        exportError = error;
    }

    // independent of the export result, so a failing export does not hold back the history replay
    const replayCode = await runHistoryFallbackReplayIfEnabledAsync(container);

    if (exportError) {
        throw exportError;
    }
    logInfo('Exiting process');
    process.exit(replayCode);
}

/**
 * Replays the MongoDB fallback history documents to Kafka when RESOURCE_HISTORY_REPLAY_CONFIG has
 * enabled=true; does nothing otherwise.
 * @param {Object} container
 * @returns {Promise<number>} exit code of the replay, 0 when it is not enabled
 */
async function runHistoryFallbackReplayIfEnabledAsync(container) {
    if (!container.configManager.resourceHistoryReplayConfig.enabled) {
        return 0;
    }
    // Required here so the export job does not load the replay's dependencies when it is off.
    const { main: replayMain } = require('./replayHistoryFallback');
    try {
        return await replayMain({ container });
    } catch (error) {
        logError('History replay failed', { error: error.message });
        return 1;
    }
}

/**
 * To run this:
 * nvm use
 * node src/cronJob/cronJob.js
 * NODE_OPTIONS=--max_old_space_size=8192 node --max-old-space-size=8192 src/cronJob/cronJob.js
 *
 * After the export runner it also runs the history fallback replay when RESOURCE_HISTORY_REPLAY_CONFIG has
 * enabled=true (see docs/specs/history-fallback-replay.md).
 */
main().catch((reason) => {
    logError(reason);
    process.exit(1);
});
