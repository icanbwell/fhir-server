const {assertTypeEquals} = require('../../utils/assertType');
const {ConfigManager} = require('../../utils/configManager');
const {DelegatedAccessRulesManager, requestedLetters} = require('../../utils/delegatedAccessRulesManager');
const {
    allowDecision,
    refuseDecision,
    DELEGATED_ACCESS_REASON
} = require('../../utils/delegatedAccessDecision');

const READ_LETTERS = ['r', 's'];

class DelegatedAccessScopeManager {
    /**
     * @param {Object} params
     * @param {DelegatedAccessRulesManager} params.delegatedAccessRulesManager
     * @param {ConfigManager} params.configManager
     */
    constructor({delegatedAccessRulesManager, configManager}) {
        /**
         * @type {DelegatedAccessRulesManager}
         */
        this.delegatedAccessRulesManager = delegatedAccessRulesManager;
        assertTypeEquals(delegatedAccessRulesManager, DelegatedAccessRulesManager);
        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
    }

    /**
     * Decides whether the delegated actor may make this request. The request needs a valid Consent
     * (no Consent is refused with no_consent). An Organization actor has no per-person Consent
     * and is allowed without the letters check. For any other actor a request that names no letter
     * is refused with resource_type_not_permitted, and otherwise the Consent's letters for
     * the resource type must contain every enforced requested letter: the write letters (c, u, d)
     * always, the read letters (r, s) only when the delegated read Consent flag is on.
     * @param {Object} params
     * @param {import('../../utils/fhirRequestInfo').JwtActor} params.actor
     * @param {string} params.personIdFromJwtToken
     * @param {string} [params.base_version] the FHIR version of the resource being requested
     * @param {string} params.resourceType the resource type being accessed
     * @param {string} params.accessRequested a CRUDS letter, an in-order letter combination,
     *  'read' or 'write'
     * @returns {Promise<{allowed: boolean, reason: string|null}>}
     */
    async decideAccessAsync({actor, personIdFromJwtToken, base_version, resourceType, accessRequested}) {
        if (!actor || !personIdFromJwtToken) {
            return refuseDecision(DELEGATED_ACCESS_REASON.NO_CONSENT);
        }
        const hasConsent = await this.delegatedAccessRulesManager.hasValidConsentAsync({
            actor,
            personIdFromJwtToken,
            base_version
        });
        if (!hasConsent) {
            return refuseDecision(DELEGATED_ACCESS_REASON.NO_CONSENT);
        }
        if (actor.isOrganizationActor === true) {
            return allowDecision();
        }
        if (requestedLetters(accessRequested).length === 0) {
            return refuseDecision(DELEGATED_ACCESS_REASON.RESOURCE_TYPE_NOT_PERMITTED);
        }
        const enforcedLetters = this.enforcedLetters(accessRequested);
        if (enforcedLetters.length === 0) {
            return allowDecision();
        }
        const {filteringRules} = await this.delegatedAccessRulesManager.getFilteringRulesAsync({
            actor,
            personIdFromJwtToken,
            base_version
        });
        return this.delegatedAccessRulesManager.decideResourceAccess({
            filteringRules,
            resourceType,
            accessRequested: enforcedLetters.join('')
        });
    }

    /**
     * The requested letters the Consent's letters are checked for: every write letter, and the
     * read letters only when the delegated read Consent flag is on.
     * @param {string} accessRequested
     * @returns {string[]}
     */
    enforcedLetters(accessRequested) {
        const letters = requestedLetters(accessRequested);
        if (this.configManager.enableDelegatedReadConsentResourcePermissions) {
            return letters;
        }
        return letters.filter((letter) => !READ_LETTERS.includes(letter));
    }
}

module.exports = {
    DelegatedAccessScopeManager
};
