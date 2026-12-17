/**
 * Implements enrich function that finds any registered enrichment providers for that resource and runs them
 */
const { RethrownError } = require('../utils/rethrownError');
const { assertTypeEquals, assertIsValid } = require('../utils/assertType');
const { ParsedArgs } = require('../operations/query/parsedArgs');
const { recordResourceHydrateDuration } = require('../utils/metrics');

class EnrichmentManager {
    /**
     * constructor
     * @param {EnrichmentProvider[]} enrichmentProviders
     */
    constructor ({ enrichmentProviders }) {
        /**
         * @type {EnrichmentProvider[]}
         */
        this.enrichmentProviders = enrichmentProviders;
    }

    /**
     * Runs any registered enrichment providers
     * @param {ParsedArgs} parsedArgs
     * @param {Resource[]} resources
     * @param {EnrichmentContext|undefined} enrichmentContext
     * @return {Promise<Resource[]>}
     */
    async enrichAsync ({ resources, parsedArgs, enrichmentContext }) {
        assertTypeEquals(parsedArgs, ParsedArgs);
        const hasComposition = resources?.some(r => r?.resourceType === 'Composition');
        const start = hasComposition ? process.hrtime.bigint() : undefined;
        try {
            for (const enrichmentProvider of this.enrichmentProviders) {
                resources = await enrichmentProvider.enrichAsync(
                    {
                        resources, parsedArgs, enrichmentContext
                    }
                );
            }
            if (hasComposition) {
                recordResourceHydrateDuration(
                    'Composition', 'enrich', Number(process.hrtime.bigint() - start) / 1e9
                );
            }
            return resources;
        } catch (e) {
            throw new RethrownError({
                    message: 'Error in enrichAsync()',
                    error: e,
                    args: { resourceRefs: resources?.map(r => ({ resourceType: r?.resourceType, id: r?.id })) }
                }
            );
        }
    }

    /**
     * Runs any registered enrichment providers
     * @param {ParsedArgs} parsedArgs
     * @param {BundleEntry[]} entries
     * @param {EnrichmentContext|undefined} enrichmentContext
     * @return {Promise<BundleEntry[]>}
     */
    async enrichBundleEntriesAsync ({ entries, parsedArgs, enrichmentContext }) {
        try {
            assertIsValid(entries !== null && entries !== undefined, 'entries is null');
            assertIsValid(Array.isArray(entries), 'entries is not an array');
            for (const /** @type {EnrichmentProvider} */ enrichmentProvider of this.enrichmentProviders) {
                entries = await enrichmentProvider.enrichBundleEntriesAsync(
                    {
                        entries, parsedArgs, enrichmentContext
                    }
                );
            }
            return entries;
        } catch (e) {
            throw new RethrownError({
                    message: 'Error in enrichBundleEntriesAsync()',
                    error: e,
                    args: { resourceRefs: entries?.map(e => ({ resourceType: e?.resource?.resourceType, id: e?.resource?.id })) }
                }
            );
        }
    }
}

module.exports = {
    EnrichmentManager
};
