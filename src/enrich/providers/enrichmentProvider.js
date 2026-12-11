/**
 * @typedef {Object} EnrichmentContext
 * @property {string|undefined} userType
 * @property {import('../../utils/fhirRequestInfo').JwtActor|undefined|null} actor
 * @property {Readonly<{[resourceType: string]: ReadonlyArray<string>}>|undefined} [viewControlExcludeMap]
 *  ids the dataConnectionViewControl Consent hides, by resourceType; set only where view control applies
 * @property {import('../../utils/fhirRequestInfo').FhirRequestInfo|undefined} [requestInfo]
 *  the request, for a provider whose output depends on the caller (e.g. whether the token has a
 *  patient/ scope)
 */

/**
 * Abstract base class for an enrichment provider.  Inherit from this to create a new enrichment provider
 */
class EnrichmentProvider {
    /**
     * enrich the specified resources
     * @param {Resource[]} resources
     * @param {ParsedArgs} parsedArgs
     * @param {EnrichmentContext|undefined} enrichmentContext
     * @return {Promise<Resource[]>}
     */

    async enrichAsync ({ resources, parsedArgs, enrichmentContext }) {
        throw Error('Not Implemented');
    }

    /**
     * Runs any registered enrichment providers
     * @param {ParsedArgs} parsedArgs
     * @param {BundleEntry[]} entries
     * @param {EnrichmentContext|undefined} enrichmentContext
     * @return {Promise<BundleEntry[]>}
     */

    async enrichBundleEntriesAsync ({ entries, parsedArgs, enrichmentContext }) {
        throw Error('Not Implemented');
    }
}

module.exports = {
    EnrichmentProvider
};
