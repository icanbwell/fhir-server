const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const { createContainer } = require('../../createContainer');
const { AdminLogger } = require('../adminLogger');
const {
    MigrateDocumentReferenceGridFsAttachmentsRunner,
    exitCodeOf
} = require('../runners/migrateDocumentReferenceGridFsAttachmentsRunner');

/**
 * Parses the command line with the types declared, so the forms the admin-job Action produces (`--flag,value`, no `=`)
 * come out right: `--ids,a,b` and a repeated `--ids` both give a list, `--dryRun,false` is the boolean false and a hex
 * `--startId` stays a string. The kebab-case spellings of the other admin scripts work too (`--dry-run`, `--start-id`).
 * The shared CommandLineParser is not used because it declares no types.
 * @param {string[]} args
 * @returns {Object}
 */
function parseParameters (args) {
    const parameters = yargs(args)
        .boolean('dryRun')
        .array('ids')
        .string(['ids', 'startId', 'endId', 'fromDate', 'toDate', 'collection'])
        .number(['batchSize', 'concurrency', 'thresholdKB', 'count'])
        // an option that is not declared stops the script before anything is written: a mistyped `--dryrun` or
        // `--startid` must not turn a dry run or a range into a run over everything
        .strictOptions()
        .parse();
    return {
        ...parameters,
        ids: parameters.ids
            ? parameters.ids.flatMap((value) => String(value).split(',')).map((value) => value.trim()).filter(Boolean)
            : undefined
    };
}

async function main () {
    const parameters = parseParameters(hideBin(process.argv));
    const adminLogger = new AdminLogger();
    adminLogger.logInfo(`[${new Date()}] Running migrateDocumentReferenceGridFsAttachments script`);

    const container = createContainer();
    const thresholdKB = parameters.thresholdKB !== undefined
        ? parameters.thresholdKB
        : container.configManager.base64FieldDataThresholdKB;

    container.register(
        'migrateDocumentReferenceGridFsAttachmentsRunner',
        (c) => new MigrateDocumentReferenceGridFsAttachmentsRunner({
            mongoDatabaseManager: c.mongoDatabaseManager,
            adminLogger,
            batchSize: parameters.batchSize ?? 1000,
            concurrency: parameters.concurrency ?? 3,
            thresholdKB,
            startId: parameters.startId,
            endId: parameters.endId,
            count: parameters.count,
            fromDate: parameters.fromDate,
            toDate: parameters.toDate,
            uuids: parameters.ids,
            dryRun: parameters.dryRun || false,
            collection: parameters.collection,
            base64FieldCloudStorageClient: c.base64FieldCloudStorageClient,
            historyResourceCloudStorageClient: c.historyResourceCloudStorageClient,
            configManager: c.configManager
        })
    );

    const result = await container.migrateDocumentReferenceGridFsAttachmentsRunner.processAsync();
    const exitCode = exitCodeOf(result);
    if (exitCode === 0) {
        adminLogger.logInfo('Exiting process');
    } else {
        adminLogger.logError(
            'Exiting process with code 1: some documents failed. Run the same command again, without --startId if it was used. See the closing line above.'
        );
    }
    process.exit(exitCode);
}

/**
 * To run this (turn the DocumentReference cloud storage flag on first, so no new GridFS files appear):
 * nvm use
 * node src/admin/scripts/migrateDocumentReferenceGridFsAttachments.js --dryRun
 * node src/admin/scripts/migrateDocumentReferenceGridFsAttachments.js --collection live --startId <mongoObjectId> --endId <mongoObjectId>
 * node src/admin/scripts/migrateDocumentReferenceGridFsAttachments.js --collection history --fromDate 2024-01-01 --toDate 2024-06-01
 * node src/admin/scripts/migrateDocumentReferenceGridFsAttachments.js --ids <uuid1> <uuid2>
 *
 * From the admin-job GitHub Action the arguments are comma separated, without `=`: `--collection,live,--endId,<id>`.
 * Several ids are given as `--ids,<uuid1>,<uuid2>` or by repeating `--ids`.
 * `--collection` is live, history or both (default, live first). `--startId` is exclusive (resume after the last
 * processed _id), `--endId` inclusive; both need `--collection live` or `--collection history`, because the _id of a live and
 * of a history document are not comparable. Dates and `--count` apply to each collection that is walked.
 * To resume after a stop, run the same command again: attachments already moved have no `_file_id` and are skipped. The
 * `--startId` from the last `Processed ... batch` line only saves the scan of the part that is done.
 * `--thresholdKB` defaults to the server setting; pass the value of the environment that is being migrated.
 * `--concurrency` defaults to 3: an attachment of 100 MB takes about 0.4 GB while it moves.
 * The exit code is 1 when a document failed, and 0 otherwise. Documents that stay in GridFS for another reason
 * (key collision, too large, GridFS file missing, invalid lastUpdated, mixed attachment) are on the closing lines
 * and do not change it.
 */
if (require.main === module) {
    main().catch((reason) => {
        console.error(reason);
        process.exit(1);
    });
}

module.exports = { parseParameters };
