/**
 * @typedef {Object} EnrichmentContext
 * @property {string|undefined} userType
 * @property {import('../../utils/fhirRequestInfo').JwtActor|undefined|null} actor
 * @property {Readonly<{[resourceType: string]: ReadonlyArray<string>}>|undefined} [viewControlExcludeMap]
 *  ids the dataConnectionViewControl Consent hides, by resourceType; set only where view control applies
 * @property {string|undefined} [base_version]
 * @property {import('../../utils/fhirRequestInfo').FhirRequestInfo|undefined} [requestInfo]
 *  the request, for a provider that looks up request data only when it needs it (e.g. the caller's
 *  patient ids, when a Group is present)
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
