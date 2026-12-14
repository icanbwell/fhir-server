const { FhirResourceWriteSerializer } = require('../../../fhir/fhirResourceWriteSerializer');
const { ALL_WRITE_ENRICHMENTS } = require('../../../fhir/writeEnrichments');
const { assertTypeEquals } = require('../../../utils/assertType');
const { OwnerColumnHandler } = require('../../../preSaveHandlers/handlers/ownerColumnHandler');
const {
    SourceAssigningAuthorityColumnHandler
} = require('../../../preSaveHandlers/handlers/sourceAssigningAuthorityColumnHandler');
const { SecurityTagSystem } = require('../../../utils/securityTagSystem');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../writeFailure');
const { WriteItem } = require('../writeItem');
const { WriteContext } = require('../writeContext');

/**
 * The `serialize` step, per item: replaces each body with its write-serialized form, in place,
 * with every reference given its `_uuid`, `_sourceId` and `_sourceAssigningAuthority`. It runs
 * after the meta check and before the access check, which reads the enriched references. Each
 * body first gets its `_sourceAssigningAuthority` from the owner and source assigning authority
 * handlers, in the order the preSave chain runs them, or from the stored document when it has no
 * tags. When the profile sets `itemErrorsFailItem`, an error the serialization throws fails only
 * that item at the `BUILD` stage; otherwise it rejects.
 */
class SerializeStep {
    /**
     * @param {OwnerColumnHandler} ownerColumnHandler
     * @param {SourceAssigningAuthorityColumnHandler} sourceAssigningAuthorityColumnHandler
     */
    constructor ({ ownerColumnHandler, sourceAssigningAuthorityColumnHandler }) {
        /**
         * @type {OwnerColumnHandler}
         */
        this.ownerColumnHandler = ownerColumnHandler;
        assertTypeEquals(ownerColumnHandler, OwnerColumnHandler);
        /**
         * @type {SourceAssigningAuthorityColumnHandler}
         */
        this.sourceAssigningAuthorityColumnHandler = sourceAssigningAuthorityColumnHandler;
        assertTypeEquals(sourceAssigningAuthorityColumnHandler, SourceAssigningAuthorityColumnHandler);
    }

    /**
     * Sets the body's `_sourceAssigningAuthority` from its `meta.security` tags, the way the
     * preSave chain does, so a value a client sent never decides it. A body with no tags (an update
     * by UUID id) takes the authority of the stored document, which is the one the merge would copy onto it.
     * @param {WriteItem} item
     * @returns {Promise<void>}
     */
    async deriveSourceAssigningAuthorityAsync ({ item }) {
        const body = item.incoming;
        await this.ownerColumnHandler.preSaveAsync({ resource: body });
        await this.sourceAssigningAuthorityColumnHandler.preSaveAsync({ resource: body });
        const hasTags = (body.meta?.security || []).some(
            (tag) => tag.system === SecurityTagSystem.sourceAssigningAuthority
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
        for (const item of items) {
            try {
                await this.deriveSourceAssigningAuthorityAsync({ item });
                item.incoming = FhirResourceWriteSerializer.serialize({
                    obj: item.incoming,
                    context: { enrich: ALL_WRITE_ENRICHMENTS }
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
