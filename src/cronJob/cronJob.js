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
    await cronJobRunner.processAsync();

    logInfo('Exiting process');
    process.exit(0);
}

/** Job name (first argument) that runs the history fallback replay instead of the bulk export runner. */
const REPLAY_HISTORY_FALLBACK_JOB = 'replayHistoryFallback';

/**
 * Runs the history fallback replay and exits with its code.
 * @returns {Promise<void>}
 */
async function runReplayHistoryFallbackAsync() {
    // Required here so the export job does not load the replay's dependencies.
    const { main: replayMain } = require('./replayHistoryFallback');
    process.exit(await replayMain());
}

/**
 * To run this:
 * nvm use
 * node src/cronJob/cronJob.js                          (bulk export runner)
 * node --require=./src/otel_instrumentation.js src/cronJob/cronJob.js replayHistoryFallback
 *                                                      (history fallback replay; the flag exports its metrics)
 * NODE_OPTIONS=--max_old_space_size=8192 node --max-old-space-size=8192 src/cronJob/cronJob.js
 */
const job = process.argv[2] === REPLAY_HISTORY_FALLBACK_JOB ? runReplayHistoryFallbackAsync : main;
job().catch((reason) => {
    logError(reason);
    process.exit(1);
});
