const { ConfigManager } = require('../../utils/configManager');
const { PatientScopeManager } = require('./patientScopeManager');
const { PatientFilterManager } = require('../../fhir/patientFilterManager');
const { assertTypeEquals } = require('../../utils/assertType');
const { buildOperationOutcome } = require('../../utils/operationOutcomeBuilder');
const { logWarn } = require('../common/logging');
const { ReferenceParser } = require('../../utils/referenceParser');
const { PERSON_PROXY_PREFIX } = require('../../constants');

/**
 * The restrictions a write must meet on the patient references it saves, each behind its own flag.
 */
class PatientWriteRestrictions {
    /**
     * @param {ConfigManager} configManager
     * @param {PatientScopeManager} patientScopeManager
     * @param {PatientFilterManager} patientFilterManager
     */
    constructor ({ configManager, patientScopeManager, patientFilterManager }) {
        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
        /**
         * @type {PatientScopeManager}
         */
        this.patientScopeManager = patientScopeManager;
        assertTypeEquals(patientScopeManager, PatientScopeManager);
        /**
         * @type {PatientFilterManager}
         */
        this.patientFilterManager = patientFilterManager;
        assertTypeEquals(patientFilterManager, PatientFilterManager);
    }

    /**
     * Returns the outcome of the first enforced restriction the resulting resource breaks, or null.
     * A broken restriction whose flag is off is only logged.
     * @param {Object} resource the resource as it would be saved
     * @param {Object|null|undefined} currentResource the stored resource, absent for an insert
     * @param {FhirRequestInfo} requestInfo
     * @param {string} base_version
     * @returns {Promise<Object|null>}
     */
    async validateAsync ({ resource, currentResource, requestInfo, base_version }) {
        const rules = [
            {
                rule: 'personCreate',
                enforced: () => this.configManager.blockPatientScopePersonCreate,
                text: 'A patient scope cannot create a Person',
                isBrokenAsync: async () => Boolean(requestInfo.isUser) &&
                    resource.resourceType === 'Person' && !currentResource
            },
            {
                rule: 'proxyPersonLink',
                enforced: () => this.configManager.blockProxyPatientPersonLink,
                text: 'Person.link cannot reference a proxy patient',
                isBrokenAsync: async () => this.addsProxyPatientLink({ resource, currentResource })
            },
            {
                rule: 'allPatientReferences',
                enforced: () => this.configManager.enforcePatientScopeAllPatientReferences,
                text: 'A patient scope can only add or remove references to patients it can access',
                isBrokenAsync: () => this.changesInaccessiblePatientReferenceAsync({
                    resource, currentResource, requestInfo, base_version
                })
            }
        ];
        for (const { rule, enforced, text, isBrokenAsync } of rules) {
            if (!(await isBrokenAsync())) {
                continue;
            }
            if (enforced()) {
                return buildOperationOutcome({ severity: 'error', code: 'invalid', details: { text } });
            }
            logWarn('Patient write restriction not enforced', { rule, resourceType: resource.resourceType });
        }
        return null;
    }

    /**
     * Whether a Person gains a link to a proxy patient that the stored Person does not hold.
     * @param {Object} resource
     * @param {Object|null|undefined} currentResource
     * @returns {boolean}
     */
    addsProxyPatientLink ({ resource, currentResource }) {
        if (resource.resourceType !== 'Person') {
            return false;
        }
        const stored = this.getProxyPatientLinkIds(currentResource);
        return this.getProxyPatientLinkIds(resource).some((id) => !stored.includes(id));
    }

    /**
     * The ids of the proxy patients a Person links to
     * @param {Object|null|undefined} person
     * @returns {string[]}
     */
    getProxyPatientLinkIds (person) {
        return (person?.link || [])
            .map(({ target }) => {
                const { resourceType = target?.type, id } = ReferenceParser.parseReference(target?.reference || '');
                return resourceType === 'Patient' && id.startsWith(PERSON_PROXY_PREFIX) ? id : null;
            })
            .filter(Boolean);
    }

    /**
     * Whether a patient token adds or removes, in the resource's patient field, a reference to a
     * patient it can't access. Such references that the stored resource already holds can stay.
     * @param {Object} resource
     * @param {Object|null|undefined} currentResource
     * @param {FhirRequestInfo} requestInfo
     * @param {string} base_version
     * @returns {Promise<boolean>}
     */
    async changesInaccessiblePatientReferenceAsync ({ resource, currentResource, requestInfo, base_version }) {
        const { resourceType } = resource;
        const { isUser, user, scope, personIdFromJwtToken } = requestInfo;
        if (!isUser || !this.patientFilterManager.canWriteResourceWithPatientScope({ resourceType })) {
            return false;
        }
        const saved = this.getPatientFieldIds(resource);
        const stored = currentResource ? this.getPatientFieldIds(currentResource) : [];
        const changed = [
            ...saved.filter((patientId) => !stored.includes(patientId)),
            ...stored.filter((patientId) => !saved.includes(patientId))
        ];
        if (changed.length === 0) {
            return false;
        }
        const accessible = await this.patientScopeManager.getPatientIdsFromScopeAsync({
            base_version, isUser, personIdFromJwtToken, requestInfo: { user, scope }
        });
        return changed.some((patientId) => !accessible.includes(patientId));
    }

    /**
     * The patient ids a resource references in its patient field
     * @param {Object} resource
     * @returns {string[]}
     */
    getPatientFieldIds (resource) {
        const { resourceType } = resource;
        const property = this.patientFilterManager.getPatientPropertyForResource({ resourceType }) ||
            this.patientFilterManager.getPatientPropertyForPersonScopedResource({ resourceType });
        return (this.patientScopeManager.getValueOfPropertyFromResource({ resource, property }) || [])
            .filter(Boolean);
    }
}

module.exports = {
    PatientWriteRestrictions
};
