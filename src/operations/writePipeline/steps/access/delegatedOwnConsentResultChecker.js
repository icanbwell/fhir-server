const { assertTypeEquals } = require('../../../../utils/assertType');
const { AUTH_USER_TYPES } = require('../../../../constants');
const { ForbiddenError } = require('../../../../utils/httpErrors');
const { buildOperationOutcomeFromIssues } = require('../../../../utils/operationOutcomeBuilder');
const { DelegatedAccessRulesManager } = require('../../../../utils/delegatedAccessRulesManager');
const {
    refuseDecision,
    DELEGATED_ACCESS_REASON,
    DELEGATED_ACCESS_REFUSAL_MESSAGE
} = require('../../../../utils/delegatedAccessDecision');
const {
    recordDelegatedAccessDecision
} = require('../../../../utils/delegatedAccessDecisionRecorder');
const { WriteFailure, WRITE_FAILURE_STAGE } = require('../../writeFailure');
const { WriteItem } = require('../../writeItem');
const { WriteContext } = require('../../writeContext');
const { AccessTagChangeChecker } = require('./accessTagChangeChecker');

/**
 * The access checker for the `accessOnResult` step. For a delegated request it fails each item
 * whose write touches the data-sharing access Consent that grants the delegate its permissions: a
 * stored document or a built document of that category, so a delegate can neither create such a
 * Consent, change one, nor turn another Consent into one, whatever letters its own Consent
 * grants for `Consent`. The built document is checked, so it catches what the incoming resource
 * does not show: a patch body is not a resource, and a smart merge combines the elements of the
 * stored and the incoming document. It runs for PATCH and `$merge` only (the other operations turn
 * `accessOnResult` off); the `delegatedAccessCheck` step checks a create and an update from the
 * incoming resource. An item whose built document is `null` is a no-op and is left alone. Each
 * refusal is recorded as a delegated access decision. Every other item, and every item of a
 * request that is not delegated, goes to the access-tag change checker, when there is one, and
 * otherwise is allowed. PATCH runs it with the access-tag change checker; `$merge`, whose
 * access-tag change is checked before the build, runs it alone.
 */
class DelegatedOwnConsentResultChecker {
    /**
     * @param {DelegatedAccessRulesManager} delegatedAccessRulesManager
     * @param {AccessTagChangeChecker} [accessTagChangeChecker] checks the access-tag change of the
     *  items this checker does not refuse; none means those items are allowed
     */
    constructor ({ delegatedAccessRulesManager, accessTagChangeChecker = null }) {
        /**
         * @type {DelegatedAccessRulesManager}
         */
        this.delegatedAccessRulesManager = delegatedAccessRulesManager;
        assertTypeEquals(delegatedAccessRulesManager, DelegatedAccessRulesManager);
        /**
         * @type {AccessTagChangeChecker|null}
         */
        this.accessTagChangeChecker = accessTagChangeChecker;
        if (accessTagChangeChecker) {
            assertTypeEquals(accessTagChangeChecker, AccessTagChangeChecker);
        }
    }

    /**
     * Returns one entry per item, in item order: an `ACCESS` failure with a forbidden
     * OperationOutcome for an item that writes the delegate's own Consent, else the entry of the
     * access-tag change checker.
     * @param {WriteItem[]} items
     * @param {WriteContext} context
     * @param {string} accessRequested the SMART scope letter the check requires
     * @returns {Promise<(WriteFailure|null)[]>}
     */
    async checkAsync ({ items, context, accessRequested }) {
        const { requestInfo } = context;
        if (requestInfo.userType !== AUTH_USER_TYPES.delegatedUser) {
            return await this._checkAccessTagChangeAsync({ items, context, accessRequested });
        }
        const refusals = items.map((item) => this._isOwnConsentWrite(item) ? this._buildFailure(item) : null);
        refusals.forEach((failure, index) => {
            if (failure) {
                recordDelegatedAccessDecision({
                    decision: refuseDecision(DELEGATED_ACCESS_REASON.OWN_CONSENT_WRITE),
                    resourceType: items[index].incoming.resourceType,
                    accessRequested,
                    actor: requestInfo.actor
                });
            }
        });
        const remaining = items.filter((_, index) => !refusals[index]);
        const remainingFailures = await this._checkAccessTagChangeAsync({
            items: remaining,
            context,
            accessRequested
        });
        let next = 0;
        return refusals.map((failure) => failure ?? remainingFailures[next++]);
    }

    /**
     * Returns the access-tag change checker's entry for each item, or null for each when there is
     * no such checker.
     * @param {WriteItem[]} items
     * @param {WriteContext} context
     * @param {string} accessRequested
     * @returns {Promise<(WriteFailure|null)[]>}
     */
    async _checkAccessTagChangeAsync ({ items, context, accessRequested }) {
        if (!this.accessTagChangeChecker) {
            return items.map(() => null);
        }
        return await this.accessTagChangeChecker.checkAsync({ items, context, accessRequested });
    }

    /**
     * Returns whether the item writes a data-sharing access Consent: it has a built document, and
     * its stored document or its built document is one.
     * @param {WriteItem} item
     * @returns {boolean}
     */
    _isOwnConsentWrite (item) {
        if (item.candidate === null) {
            return false;
        }
        return (
            this.delegatedAccessRulesManager.isDataSharingAccessConsent(item.stored) ||
            this.delegatedAccessRulesManager.isDataSharingAccessConsent(item.candidate)
        );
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
            operationOutcome: buildOperationOutcomeFromIssues(
                new ForbiddenError(DELEGATED_ACCESS_REFUSAL_MESSAGE).issue
            )
        });
    }
}

module.exports = {
    DelegatedOwnConsentResultChecker
};
