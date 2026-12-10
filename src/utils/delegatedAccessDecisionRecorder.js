'use strict';

const { logInfo, logDebug } = require('../operations/common/logging');
const { recordDelegatedAccessDecisionCount } = require('./metrics');
const { delegatedOperationKind } = require('./delegatedAccessDecision');

const LOG_MESSAGE = 'Delegated access decision';

/**
 * Counts one delegated access decision and logs it: a refusal at info, an allow at debug. The log
 * line carries the decision, reason, resource type, operation and the actor's reference and
 * consent policy, never a token, scope or Consent content.
 * @param {Object} params
 * @param {{allowed: boolean, reason: string|null}} params.decision
 * @param {string|undefined} params.resourceType
 * @param {string} params.accessRequested scope letters, or the legacy 'read' / 'write'
 * @param {{reference?: string, consentPolicy?: string}|undefined} params.actor
 * @returns {void}
 */
function recordDelegatedAccessDecision ({ decision, resourceType, accessRequested, actor }) {
    const operation = delegatedOperationKind(accessRequested);
    const decisionLabel = decision.allowed ? 'allow' : 'refuse';
    recordDelegatedAccessDecisionCount(decisionLabel, decision.reason, resourceType, operation);
    const log = decision.allowed ? logDebug : logInfo;
    log(LOG_MESSAGE, {
        decision: decisionLabel,
        reason: decision.reason,
        resourceType,
        operation,
        accessRequested,
        actorReference: actor?.reference,
        consentPolicy: actor?.consentPolicy
    });
}

module.exports = {
    recordDelegatedAccessDecision
};
