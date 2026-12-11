const { EnrichmentProvider } = require('./enrichmentProvider');

/**
 * Removes Group.member and Group.quantity when the request's token has a patient/ scope
 * (EnrichmentContext.requestInfo.isUser), so a patient-scoped caller does not see who else is in a
 * Group or how many members it has. Groups inside `contained` are handled too. For any other token
 * the resources are returned untouched.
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
        if (!this.isPatientScoped(enrichmentContext)) {
            return resources;
        }
        for (const resource of resources) {
            this.removeMembers(resource);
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
        if (!this.isPatientScoped(enrichmentContext)) {
            return entries;
        }
        for (const entry of entries) {
            this.removeMembers(entry?.resource);
        }
        return entries;
    }

    /**
     * @param {EnrichmentContext|undefined} enrichmentContext
     * @returns {boolean}
     */
    isPatientScoped (enrichmentContext) {
        return enrichmentContext?.requestInfo?.isUser === true;
    }

    /**
     * Removes member and quantity from a Group, and from every Group in its contained, in place.
     * @param {Resource|undefined} resource
     */
    removeMembers (resource) {
        if (!resource) {
            return;
        }
        if (resource.resourceType === 'Group') {
            delete resource.member;
            delete resource.quantity;
        }
        if (Array.isArray(resource.contained)) {
            for (const containedResource of resource.contained) {
                this.removeMembers(containedResource);
            }
        }
    }
}

module.exports = {
    GroupMemberPatientScopeFilterEnrichmentProvider
};
