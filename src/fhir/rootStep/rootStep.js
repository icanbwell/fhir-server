const { WRITE_ENRICHMENT, isWriteEnrichmentOn } = require('../writeEnrichments');
const { setInternalColumns } = require('./internalColumns');
const { applySensitivityLabels } = require('./sensitivityLabels');

/**
 * Prepares the top-level resource for a write, with the parts the caller asks for: `ROOT_COLUMNS`
 * sets the internal columns and the owner and sourceAssigningAuthority tags, and `SENSITIVITY_LABELS`
 * sets the sensitivity labels.
 * @param {Object} params
 * @param {Object} params.resource changed in place
 * @param {string[]} [params.enrich] the WRITE_ENRICHMENT names to run
 * @param {import('./sensitivityLabels').SensitivityLabelOptions} [params.sensitivityLabelOptions]
 * @param {import('../../utils/configManager').ConfigManager} [params.configManager] without one,
 *   no tag gets a coding id and no type is tagged unclassified
 */
function applyRootStep ({ resource, enrich, sensitivityLabelOptions, configManager }) {
    if (isWriteEnrichmentOn({ enrich }, WRITE_ENRICHMENT.ROOT_COLUMNS)) {
        setInternalColumns({ resource, configManager });
    }
    if (isWriteEnrichmentOn({ enrich }, WRITE_ENRICHMENT.SENSITIVITY_LABELS)) {
        applySensitivityLabels({
            resource,
            options: sensitivityLabelOptions,
            resourceTypesForUnclassifiedTagging: configManager?.resourceTypesForUnclassifiedTagging ?? new Set()
        });
    }
}

module.exports = { applyRootStep };
