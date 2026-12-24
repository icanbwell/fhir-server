const { buildOperationOutcome } = require('../../utils/operationOutcomeBuilder');
const { recordCompositionSectionSearchWarning } = require('../../utils/metrics');

const SECTION_SEARCH_ARGS = ['section', 'entry'];

const WARNING_TEXT =
    'A search on section or entry cannot match a Composition whose section is held in cloud storage, ' +
    'so such Compositions are missing from this result.';

/**
 * Builds the warning that goes into the search Bundle (an entry with `search.mode = outcome`) when
 * the search uses a parameter that is evaluated on `Composition.section` while the offload is on:
 * the section of an offloaded Composition is not in the database document, so it can never match.
 * Counts the warning in `composition_section_search_warning_total`. Returns null for any other search.
 * @param {Object} params
 * @param {string} params.resourceType
 * @param {import('../query/parsedArgs').ParsedArgs} params.parsedArgs
 * @param {import('../../utils/configManager').ConfigManager} params.configManager
 * @returns {Object|null} an OperationOutcome
 */
function buildCompositionSectionSearchWarning ({ resourceType, parsedArgs, configManager }) {
    if (resourceType !== 'Composition' || !configManager.enableCompositionSectionOffload || !parsedArgs) {
        return null;
    }
    if (!SECTION_SEARCH_ARGS.some((name) => parsedArgs.get(name))) {
        return null;
    }
    recordCompositionSectionSearchWarning();
    return buildOperationOutcome({
        severity: 'warning',
        code: 'informational',
        details: { text: WARNING_TEXT }
    });
}

module.exports = {
    buildCompositionSectionSearchWarning,
    SECTION_SEARCH_ARGS
};
