const { assertIsValid, assertTypeEquals } = require('../../../utils/assertType');
const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');
const { WRITE_ENRICHMENT, ROOT_STEP_ENRICHMENTS } = require('../../../fhir/writeEnrichments');
const { SensitivityLabelOptions } = require('../../../fhir/rootStep/sensitivityLabels');
const { ConfigManager } = require('../../../utils/configManager');
const { runInChunks } = require('../runInChunks');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../writeFailure');
const { WriteItem } = require('../writeItem');
const { WriteContext } = require('../writeContext');

/**
 * The enrichments the candidate of an update is serialized with. The dates are left out: every
 * builder builds the candidate from a stored document loaded with its dates in the string form and
 * a body the `serialize` step already put in that form (the PATCH builder converts the patched
 * values itself), so converting them again would change nothing.
 * @type {ReadonlyArray<string>}
 */
const CANDIDATE_ENRICHMENTS = Object.freeze([
    WRITE_ENRICHMENT.REFERENCES,
    WRITE_ENRICHMENT.CODING_IDS,
    ...ROOT_STEP_ENRICHMENTS
]);

/**
 * The `buildDocument` step, per item: has the builder build each item's new document from its
 * body, in parallel chunks of `mergeParallelChunkSize`. The body is already write-serialized by
 * the `serialize` step. The candidate of an update is write-serialized again once it is built,
 * with its references enriched, because the merge or the patch applies only the FHIR fields of the
 * body to the stored document, so a reference it adds has no `_uuid` yet and one it changes keeps
 * the old one, and because the internal columns and labels must follow the tags the merge left. A
 * failure the builder returns fails only that item, and an error it throws, or that the
 * serialization throws, fails only that item at the `BUILD` stage.
 */
class BuildDocumentStep {
    /**
     * @param {{buildAsync: function({item: WriteItem, context: WriteContext}): Promise<WriteFailure|null>}} builder
     * @param {ConfigManager} configManager
     */
    constructor ({ builder, configManager }) {
        /**
         * @type {{buildAsync: function}}
         */
        this.builder = builder;
        assertIsValid(builder, 'builder is required');
        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
    }

    /**
     * Builds the items in chunks.
     * @param {WriteItem[]} items
     * @param {WriteContext} context
     * @returns {Promise<void>}
     */
    async runAsync ({ items, context }) {
        await runInChunks({
            items,
            chunkSize: this.configManager.mergeParallelChunkSize,
            func: async (item) => await this.buildOneAsync({ item, context })
        });
    }

    /**
     * Builds one item, write-serializes the candidate of an update, and fails it with the
     * builder's failure, or at `BUILD` if the builder or the serialization throws.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @returns {Promise<void>}
     */
    async buildOneAsync ({ item, context }) {
        let failure;
        try {
            failure = await this.builder.buildAsync({ item, context });
            if (!failure && item.candidate && item.writeMode === 'update') {
                item.candidate = FhirResourceWriteSerializer.serialize({
                    obj: item.candidate,
                    context: {
                        enrich: CANDIDATE_ENRICHMENTS,
                        sensitivityLabelOptions: SensitivityLabelOptions.fromRequestInfo(context.requestInfo)
                    }
                });
            }
        } catch (error) {
            failure = new WriteFailure({
                stage: WRITE_FAILURE_STAGE.BUILD,
                subject: WriteFailure.subjectOf(item.incoming),
                error
            });
        }
        if (failure) {
            item.fail({ failure });
        }
    }
}

module.exports = {
    BuildDocumentStep
};
