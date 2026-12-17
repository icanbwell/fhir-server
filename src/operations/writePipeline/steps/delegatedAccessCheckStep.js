const deepcopy = require('deepcopy');
const { assertTypeEquals } = require('../../../utils/assertType');
const { AUTH_USER_TYPES, SENSITIVE_CATEGORY } = require('../../../constants');
const { ForbiddenError } = require('../../../utils/httpErrors');
const { buildOperationOutcomeFromIssues } = require('../../../utils/operationOutcomeBuilder');
const { DelegatedAccessRulesManager } = require('../../../utils/delegatedAccessRulesManager');
const { ScopesValidator } = require('../../security/scopesValidator');
const {
    allowDecision,
    refuseDecision,
    DELEGATED_ACCESS_REASON,
    DELEGATED_ACCESS_REFUSAL_MESSAGE
} = require('../../../utils/delegatedAccessDecision');
const {
    recordDelegatedAccessDecision
} = require('../../../utils/delegatedAccessDecisionRecorder');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../writeFailure');
const { WriteItem } = require('../writeItem');
const { WriteContext } = require('../writeContext');
const { DelegatedWriteFilterGate } = require('./access/delegatedWriteFilterGate');

/**
 * The `delegatedAccessCheck` step, once for the batch. It does nothing for a request that is not
 * from a delegated user. For a delegated request it first removes the sensitivity labels the
 * delegate sent on each create (an item with no stored resource), so a delegate cannot choose the
 * labels of a new resource; an update keeps the stored labels through the resource merger. It then
 * gets the actor's Consent rules once and refuses each item whose stored resource carries a
 * sensitivity label the Consent does not permit (or `unclassified`), failing it at the `ACCESS`
 * stage with a 403. A stored resource is only decided when the caller may access it by the access
 * and patient scopes, checked on a copy; any other stored resource is left to the
 * `accessBeforeBuild` step, so the response never tells whether it exists or what labels it
 * carries. An item that writes the data-sharing access Consent that grants the delegate its
 * permissions, by its incoming or its accessible stored resource, is refused with
 * `own_consent_write` whatever the Consent grants. A write letter the Consent filters by patient
 * is also checked here: the stored resource must satisfy the filter, and so must the incoming
 * resource of an operation that takes a whole resource (create, PUT), checked on a copy that has
 * been through the pre-save handlers. A PATCH and a `$merge` have the built document checked by the
 * `accessOnResult` step instead. An item that passes is allowed. Every decision is recorded as a
 * log line and a metric.
 */
class DelegatedAccessCheckStep {
    /**
     * @param {DelegatedAccessRulesManager} delegatedAccessRulesManager
     * @param {ScopesValidator} scopesValidator
     * @param {DelegatedWriteFilterGate} delegatedWriteFilterGate
     */
    constructor ({ delegatedAccessRulesManager, scopesValidator, delegatedWriteFilterGate }) {
        /**
         * @type {DelegatedAccessRulesManager}
         */
        this.delegatedAccessRulesManager = delegatedAccessRulesManager;
        assertTypeEquals(delegatedAccessRulesManager, DelegatedAccessRulesManager);
        /**
         * @type {ScopesValidator}
         */
        this.scopesValidator = scopesValidator;
        assertTypeEquals(scopesValidator, ScopesValidator);
        /**
         * @type {DelegatedWriteFilterGate}
         */
        this.delegatedWriteFilterGate = delegatedWriteFilterGate;
        assertTypeEquals(delegatedWriteFilterGate, DelegatedWriteFilterGate);
    }

    /**
     * Removes the sensitivity labels of each create of a delegated request, then checks the items
     * against the actor's Consent and fails each refused item. When the actor has no Consent,
     * fails every item the caller may access. An item whose stored resource the caller may not
     * access stays active with no decision recorded. Does nothing for any other request.
     * @param {WriteItem[]} items
     * @param {WriteContext} context
     * @param {{accessRequested: string}} profile
     * @returns {Promise<void>}
     */
    async runAsync ({ items, context, profile }) {
        const { requestInfo } = context;
        if (requestInfo.userType !== AUTH_USER_TYPES.delegatedUser) {
            return;
        }
        for (const item of items) {
            if (!item.stored) {
                this._removeSensitivityLabels(item.incoming);
            }
        }
        const { filteringRules } = await this.delegatedAccessRulesManager.getFilteringRulesAsync({
            actor: requestInfo.actor,
            personIdFromJwtToken: requestInfo.personIdFromJwtToken,
            base_version: context.base_version
        });
        for (const item of items) {
            const storedIsAccessible = await this._isStoredAccessibleAsync({
                item,
                context,
                accessRequested: profile.accessRequested
            });
            const writesOwnConsent = this._writesOwnConsent({ item, storedIsAccessible });
            if (!writesOwnConsent && !storedIsAccessible) {
                continue;
            }
            const decision = writesOwnConsent
                ? refuseDecision(DELEGATED_ACCESS_REASON.OWN_CONSENT_WRITE)
                : await this._decideAsync({ filteringRules, item, context, profile });
            recordDelegatedAccessDecision({
                decision,
                resourceType: item.incoming.resourceType,
                accessRequested: profile.accessRequested,
                actor: requestInfo.actor
            });
            if (!decision.allowed) {
                item.fail({ failure: this._buildFailure(item) });
            }
        }
    }

    /**
     * Removes the sensitivity-category entries, compared case-insensitively, from the resource's
     * `meta.security` when it is an array; every other entry is kept.
     * @param {Object} resource
     */
    _removeSensitivityLabels (resource) {
        if (!Array.isArray(resource?.meta?.security)) {
            return;
        }
        const sensitivitySystem = SENSITIVE_CATEGORY.SYSTEM.toLowerCase();
        resource.meta.security = resource.meta.security.filter(
            (s) => typeof s?.system !== 'string' || s.system.toLowerCase() !== sensitivitySystem
        );
    }

    /**
     * Returns whether the caller may access the item's stored resource by the access and patient
     * scopes, or true when there is none. The check runs preSave on the resource it is given, so
     * it gets a deep copy and the item's stored resource is never changed. Throws an error that is
     * not a 403.
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @param {string} accessRequested
     * @returns {Promise<boolean>}
     */
    async _isStoredAccessibleAsync ({ item, context, accessRequested }) {
        if (!item.stored) {
            return true;
        }
        try {
            await this.scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes({
                requestInfo: context.requestInfo,
                resource: deepcopy(item.stored),
                base_version: context.base_version,
                accessRequested
            });
            return true;
        } catch (error) {
            if (error.statusCode !== 403) {
                throw error;
            }
            return false;
        }
    }

    /**
     * Returns whether the item writes the data-sharing access Consent that grants the delegate its
     * permissions: its incoming resource is one (a create, an update or a `$merge`), or its stored
     * resource is one and the caller may access it. A stored resource the caller may not access is
     * not looked at, so the response never tells what it is. A PATCH body is not a resource and a
     * smart `$merge` combines elements: the built document of those two is checked by the
     * `accessOnResult` step.
     * @param {WriteItem} item
     * @param {boolean} storedIsAccessible
     * @returns {boolean}
     */
    _writesOwnConsent ({ item, storedIsAccessible }) {
        return (
            this.delegatedAccessRulesManager.isDataSharingAccessConsent(item.incoming) ||
            (storedIsAccessible &&
                this.delegatedAccessRulesManager.isDataSharingAccessConsent(item.stored))
        );
    }

    /**
     * Returns the decision for one item: a refusal for no Consent, else the rules manager's decision
     * on the stored resource's labels, then the patient filter of the write letters.
     * @param {Object|null} filteringRules
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @param {{accessRequested: string, off?: string[]}} profile
     * @returns {Promise<{allowed: boolean, reason: string|null}>}
     */
    async _decideAsync ({ filteringRules, item, context, profile }) {
        if (!filteringRules) {
            return refuseDecision(DELEGATED_ACCESS_REASON.NO_CONSENT);
        }
        if (item.stored) {
            const labelsDecision = this.delegatedAccessRulesManager.decideStoredLabels({
                filteringRules,
                storedResource: item.stored
            });
            if (!labelsDecision.allowed) {
                return labelsDecision;
            }
        }
        return await this._decideWriteFilterAsync({ filteringRules, item, context, profile });
    }

    /**
     * Returns the decision of the patient filter on the write letters for the item: the stored
     * resource is checked as an update of it, and the incoming resource, when the profile has no
     * `accessOnResult` step to check the built document, as a create when there is no stored
     * resource.
     * @param {Object} filteringRules
     * @param {WriteItem} item
     * @param {WriteContext} context
     * @param {{accessRequested: string, off?: string[]}} profile
     * @returns {Promise<{allowed: boolean, reason: string|null}>}
     */
    async _decideWriteFilterAsync ({ filteringRules, item, context, profile }) {
        const { requestInfo } = context;
        const { accessRequested } = profile;
        if (item.stored) {
            const storedDecision = await this.delegatedWriteFilterGate.decideAsync({
                filteringRules,
                requestInfo,
                resource: item.stored,
                accessRequested,
                isCreate: false,
                preSave: false,
                storedSourceAssigningAuthority: item.stored._sourceAssigningAuthority
            });
            if (!storedDecision.allowed) {
                return storedDecision;
            }
        }
        if (!(profile.off ?? []).includes('accessOnResult')) {
            return allowDecision();
        }
        return await this.delegatedWriteFilterGate.decideAsync({
            filteringRules,
            requestInfo,
            resource: item.incoming,
            accessRequested,
            isCreate: !item.stored,
            preSave: true,
            storedSourceAssigningAuthority: item.stored?._sourceAssigningAuthority
        });
    }

    /**
     * Builds the `ACCESS` failure with a forbidden OperationOutcome for a refused item.
     * @param {WriteItem} item
     * @returns {WriteFailure}
     */
    _buildFailure (item) {
        return new WriteFailure({
            stage: WRITE_FAILURE_STAGE.ACCESS,
            subject: WriteFailure.subjectOf(item.incoming),
            operationOutcome: buildOperationOutcomeFromIssues(new ForbiddenError(DELEGATED_ACCESS_REFUSAL_MESSAGE).issue)
        });
    }
}

module.exports = {
    DelegatedAccessCheckStep
};
