const { createContainer } = require('../../createContainer');
const { CommandLineParser } = require('./commandLineParser');
const { AdminLogger } = require('../adminLogger');
const { RehydrateCompositionSectionRunner } = require('../runners/rehydrateCompositionSectionRunner');

async function main () {
    const parameters = CommandLineParser.parseCommandLine();
    const adminLogger = new AdminLogger();
    adminLogger.logInfo(`[${new Date()}] Running rehydrateCompositionSection script`);

    const container = createContainer();
    // a dry run unless --apply is given
    const dryRun = parameters.apply !== true;
    const uuids = parameters.ids
        ? String(parameters.ids).split(',').map((u) => u.trim()).filter(Boolean)
        : undefined;

    container.register(
        'rehydrateCompositionSectionRunner',
        (c) => new RehydrateCompositionSectionRunner({
            mongoDatabaseManager: c.mongoDatabaseManager,
            adminLogger,
            batchSize: parameters.batchSize || 100,
            concurrency: parameters.concurrency || 5,
            startId: parameters.startId,
            count: parameters.count,
            uuids,
            dryRun,
            base64FieldCloudStorageClient: c.base64FieldCloudStorageClient,
            configManager: c.configManager
        })
    );
    await container.rehydrateCompositionSectionRunner.processAsync();
    adminLogger.logInfo('Exiting process');
    process.exit(0);
}

/**
 * Moves the section of Compositions held in cloud storage back into the MongoDB document (the
 * rollback of the section offload). A dry run unless --apply is given. Documents that would be too
 * large inline are skipped and reported. Safe to run again.
 *
 * To run this:
 * nvm use
 * node src/admin/scripts/rehydrateCompositionSection.js --batchSize=100 --concurrency=5
 * node src/admin/scripts/rehydrateCompositionSection.js --apply
 * node src/admin/scripts/rehydrateCompositionSection.js --apply --ids=<uuid1>,<uuid2>
 * node src/admin/scripts/rehydrateCompositionSection.js --apply --startId=<mongoObjectId> --count=10000
 */
main().catch((reason) => {
    console.error(reason);
    process.exit(1);
});
