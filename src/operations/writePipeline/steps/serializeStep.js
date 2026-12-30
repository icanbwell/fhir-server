const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');
const { ALL_WRITE_ENRICHMENTS } = require('../../../fhir/writeEnrichments');
const { SensitivityLabelOptions } = require('../../../fhir/rootStep/sensitivityLabels');
const { SecurityTagSystem } = require('../../../utils/securityTagSystem');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../writeFailure');
const { WriteItem } = require('../writeItem');
const { WriteContext } = require('../writeContext');

/**
 * The `serialize` step, per item: replaces each body with its write-serialized form, in place, with
 * every enrichment: the internal columns, the owner and source assigning authority tags, the
 * sensitivity labels, the dates, and the `_uuid`, `_sourceId` and `_sourceAssigningAuthority` of every
 * reference. It runs after the meta check and before the access check, which reads the enriched
 * references. A body with no tags gets the authority of the stored document. When the
 * profile sets `itemErrorsFailItem`, an error the serialization throws fails only that item at
 * `BUILD`, otherwise it rejects.
 */
class SerializeStep {
    /**
     * Gives a body with no source assigning authority or owner tag (an update by UUID id) the
     * authority of the stored document, which is the one the merge would copy onto it. The
     * serializer replaces it when the body's tags give one.
     * @param {WriteItem} item
     * @returns {void}
     */
    useStoredSourceAssigningAuthority ({ item }) {
        const body = item.incoming;
        const hasTags = (body.meta?.security || []).some(
            (tag) =>
                tag.system === SecurityTagSystem.sourceAssigningAuthority ||
                tag.system === SecurityTagSystem.owner
        );
        if (!hasTags && item.stored?._sourceAssigningAuthority) {
            body._sourceAssigningAuthority = item.stored._sourceAssigningAuthority;
        }
    }

    /**
     * Serializes each item's body, one item at a time.
     * @param {WriteItem[]} items
     * @param {WriteContext} context
     * @param {{itemErrorsFailItem?: boolean}} profile
     * @returns {Promise<void>}
     */
    async runAsync ({ items, context, profile }) {
        const sensitivityLabelOptions = SensitivityLabelOptions.fromRequestInfo(context.requestInfo);
        for (const item of items) {
            try {
                this.useStoredSourceAssigningAuthority({ item });
                item.incoming = FhirResourceWriteSerializer.serialize({
                    obj: item.incoming,
                    context: {
                        enrich: ALL_WRITE_ENRICHMENTS,
                        sensitivityLabelOptions
                    }
                });
            } catch (error) {
                if (profile?.itemErrorsFailItem !== true) {
                    throw error;
                }
                item.fail({
                    failure: new WriteFailure({
                        stage: WRITE_FAILURE_STAGE.BUILD,
                        subject: WriteFailure.subjectOf(item.incoming),
                        error
                    })
                });
            }
        }
    }
}

module.exports = {
    SerializeStep
};
