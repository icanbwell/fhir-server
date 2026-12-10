const { EnrichmentProvider } = require('./enrichmentProvider');
const { PatientScopeManager } = require('../../operations/security/patientScopeManager');
const { assertTypeEquals } = require('../../utils/assertType');
const { filterGroupMembersForPatientIds } = require('../../utils/groupMemberPatientScopeFilter');

/**
 * Narrows Group.member (and Group.quantity) to the caller's own patients when the request's token
 * has a patient/ scope. Groups inside `contained` are narrowed too. The caller's patient ids are
 * looked up only when a Group is present, from EnrichmentContext.base_version and requestInfo;
 * without them, or for a token without a patient/ scope, the resources are returned untouched.
 */
class GroupMemberPatientScopeFilterEnrichmentProvider extends EnrichmentProvider {
    /**
     * @param {Object} params
     * @param {PatientScopeManager} params.patientScopeManager
     */
    constructor ({ patientScopeManager }) {
        super();
        /**
         * @type {PatientScopeManager}
         */
        this.patientScopeManager = patientScopeManager;
        assertTypeEquals(patientScopeManager, PatientScopeManager);
    }

    /**
     * @param {Object} params
     * @param {Resource[]} params.resources
     * @param {ParsedArgs} params.parsedArgs
     * @param {EnrichmentContext|undefined} params.enrichmentContext
     * @returns {Promise<Resource[]>}
     */
    async enrichAsync ({ resources, parsedArgs, enrichmentContext }) {
        if (!resources.some((resource) => this.hasGroup(resource))) {
            return resources;
        }
        const patientIds = await this.getPatientIdSetAsync(enrichmentContext);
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
        if (!entries.some((entry) => this.hasGroup(entry?.resource))) {
            return entries;
        }
        const patientIds = await this.getPatientIdSetAsync(enrichmentContext);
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
     * @param {Resource|undefined} resource
     * @returns {boolean} whether the resource is a Group or contains one
     */
    hasGroup (resource) {
        if (!resource) {
            return false;
        }
        return resource.resourceType === 'Group' ||
            (Array.isArray(resource.contained) && resource.contained.some((contained) => this.hasGroup(contained)));
    }

    /**
     * @param {EnrichmentContext|undefined} enrichmentContext
     * @returns {Promise<Set<string>|null>} null when the request is not patient-scoped
     */
    async getPatientIdSetAsync (enrichmentContext) {
        const { base_version, requestInfo } = enrichmentContext || {};
        if (!base_version || !requestInfo) {
            return null;
        }
        const patientScopeIds = await this.patientScopeManager.getPatientScopeIdsForRequestAsync({
            base_version,
            requestInfo
        });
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
