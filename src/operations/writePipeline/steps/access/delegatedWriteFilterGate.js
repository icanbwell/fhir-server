const deepcopy = require('deepcopy');
const { assertTypeEquals } = require('../../../../utils/assertType');
const { DelegatedAccessRulesManager } = require('../../../../utils/delegatedAccessRulesManager');
const { allowDecision } = require('../../../../utils/delegatedAccessDecision');
const { PreSaveManager } = require('../../../../preSaveHandlers/preSave');
const { PreSaveOptions } = require('../../../../preSaveHandlers/preSaveOptions');
const { NestedPropertyReader } = require('../../../../utils/nestedPropertyReader');
const { ID_FIELD, patientValueOf } = require('../../../../utils/delegatedWriteFilterParser');

/**
 * Checks a resource a delegate writes, or is about to write over, against the patient filter its
 * Consent puts on the write letters. It is the one place that reads the resource's patients and
 * compares them with the filter, for the `delegatedAccessCheck` step (the incoming resource of a
 * create or an update and the stored resource) and the `accessOnResult` checker (the built
 * document of a PATCH or a `$merge`). Both sides are read with `patientValueOf`, so a filter value
 * and a reference on the resource become the same patient only when they name the same one. A
 * write that has no filter is allowed without reading the resource.
 */
class DelegatedWriteFilterGate {
    /**
     * @param {DelegatedAccessRulesManager} delegatedAccessRulesManager
     * @param {PreSaveManager} preSaveManager
     */
    constructor ({ delegatedAccessRulesManager, preSaveManager }) {
        /**
         * @type {DelegatedAccessRulesManager}
         */
        this.delegatedAccessRulesManager = delegatedAccessRulesManager;
        assertTypeEquals(delegatedAccessRulesManager, DelegatedAccessRulesManager);
        /**
         * @type {PreSaveManager}
         */
        this.preSaveManager = preSaveManager;
        assertTypeEquals(preSaveManager, PreSaveManager);
    }

    /**
     * Decides whether the resource satisfies the filters of the write letters. `preSave` is for a
     * resource that has not been through the pre-save handlers (the incoming resource of a create
     * or an update): it runs on a copy, so the references have their `_uuid` and the resource
     * passed in is not changed.
     * @param {Object} params
     * @param {Object|null} params.filteringRules
     * @param {import('../../../../utils/fhirRequestInfo').FhirRequestInfo} params.requestInfo
     * @param {Object} params.resource
     * @param {string} params.accessRequested
     * @param {boolean} params.isCreate whether this write creates the resource
     * @param {boolean} params.preSave
     * @returns {Promise<{allowed: boolean, reason: string|null}>}
     */
    async decideAsync ({ filteringRules, requestInfo, resource, accessRequested, isCreate, preSave }) {
        const filters = this.delegatedAccessRulesManager.getWriteFilters({
            filteringRules,
            resourceType: resource.resourceType,
            accessRequested,
            isCreate
        });
        if (filters.length === 0) {
            return allowDecision();
        }
        const readable = preSave
            ? await this.preSaveManager.preSaveAsync({
                resource: deepcopy(resource),
                options: PreSaveOptions.forStoredCopy(requestInfo)
            })
            : resource;
        return this.delegatedAccessRulesManager.decideWriteFilter({
            filters,
            patientValues: this._patientsOf({ resource: readable, field: filters[0].field })
        });
    }

    /**
     * The patients the resource names on the field the filter is checked on. A reference field
     * prefers the `_uuid` the pre-save handlers write and falls back to the reference as sent, and
     * an id field is the resource's own `_uuid`. A reference of any resource type other than
     * Patient is left out, as `Appointment.participant.actor` naming a practitioner is, so a
     * resource whose only reference is of another type, a misspelled `Patients/<uuid>` among them,
     * names no patient here and cannot satisfy a filter. That keeps the delegate from writing a
     * reference it could not read back.
     * @param {Object} params
     * @param {Object} params.resource
     * @param {string} params.field
     * @returns {string[]}
     */
    _patientsOf ({ resource, field }) {
        if (field === ID_FIELD) {
            return resource._uuid ? [resource._uuid] : [];
        }
        const stored = NestedPropertyReader.getNestedProperty({
            obj: resource,
            path: field.replace('.reference', '._uuid')
        });
        const value = !stored || stored.length === 0
            ? NestedPropertyReader.getNestedProperty({ obj: resource, path: field })
            : stored;
        const references = Array.isArray(value) ? value : (value ? [value] : []);
        return references
            .map((reference) => patientValueOf(reference))
            .filter((patient) => patient !== null);
    }
}

module.exports = {
    DelegatedWriteFilterGate
};
