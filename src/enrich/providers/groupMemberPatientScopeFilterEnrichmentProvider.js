const { EnrichmentProvider } = require('./enrichmentProvider');
const { filterGroupMembersForPatientIds } = require('../../utils/groupMemberPatientScopeFilter');

/**
 * Narrows Group.member (and Group.quantity) to the caller's own patients when the request's token
 * has a patient/ scope. The caller's patient ids come from EnrichmentContext.patientScopeIds; without
 * them the resources are returned untouched. Groups inside `contained` are narrowed too.
 */
class GroupMemberPatientScopeFilterEnrichmentProvider extends EnrichmentProvider {
    /**
     * @param {Object} params
     * @param {Resource[]} params.resources
     * @param {ParsedArgs} params.parsedArgs
     * @param {EnrichmentContext|undefined} params.enrichmentContext
     * @returns {Promise<Resource[]>}
     */
    async enrichAsync ({ resources, parsedArgs, enrichmentContext }) {
        const patientIds = this.getPatientIdSet(enrichmentContext);
        if (!patientIds) {
            return resources;
        }
        for (const resource of resources) {
            this.filterResource({ resource, patientIds });
        }
        return resources;
    }

    /**
     * @param {Object} params
     * @param {BundleEntry[]} params.entries
     * @param {ParsedArgs} params.parsedArgs
     * @param {EnrichmentContext|undefined} params.enrichmentContext
     * @returns {Promise<BundleEntry[]>}
     */
    async enrichBundleEntriesAsync ({ entries, parsedArgs, enrichmentContext }) {
        const patientIds = this.getPatientIdSet(enrichmentContext);
        if (!patientIds) {
            return entries;
        }
        for (const entry of entries) {
            if (entry?.resource) {
                this.filterResource({ resource: entry.resource, patientIds });
            }
        }
        return entries;
    }

    /**
     * @param {EnrichmentContext|undefined} enrichmentContext
     * @returns {Set<string>|null} null when the request is not patient-scoped
     */
    getPatientIdSet (enrichmentContext) {
        const patientScopeIds = enrichmentContext?.patientScopeIds;
        return Array.isArray(patientScopeIds) ? new Set(patientScopeIds) : null;
    }

    /**
     * @param {Object} params
     * @param {Resource} params.resource
     * @param {ReadonlySet<string>} params.patientIds
     */
    filterResource ({ resource, patientIds }) {
        if (!resource) {
            return;
        }
        filterGroupMembersForPatientIds({ group: resource, patientIds });
        if (Array.isArray(resource.contained)) {
            for (const containedResource of resource.contained) {
                this.filterResource({ resource: containedResource, patientIds });
            }
        }
    }
}

module.exports = {
    GroupMemberPatientScopeFilterEnrichmentProvider
};
