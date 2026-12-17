'use strict';

/**
 * Why a delegated access check refused a request. These values are also the bounded `reason`
 * label of the delegated access decision metric.
 */
const DELEGATED_ACCESS_REASON = Object.freeze({
    WRITES_DISABLED: 'writes_disabled',
    OPERATION_NOT_ALLOWED: 'operation_not_allowed',
    DELETE_REFUSED: 'delete_refused',
    ORGANIZATION_ACTOR_WRITE: 'organization_actor_write',
    NO_CONSENT: 'no_consent',
    CONSENT_NOT_ACTIVE: 'consent_not_active',
    SCOPE_MISSING: 'scope_missing',
    RESOURCE_TYPE_NOT_PERMITTED: 'resource_type_not_permitted',
    SENSITIVE_LABEL_DENIED: 'sensitive_label_denied',
    SENSITIVE_LABEL_NOT_PERMITTED: 'sensitive_label_not_permitted',
    UNCLASSIFIED_STORED: 'unclassified_stored',
    OWN_CONSENT_WRITE: 'own_consent_write',
    WRITE_FILTER_NOT_SATISFIED: 'write_filter_not_satisfied'
});

/**
 * The message of the 403 a refused delegated write returns.
 */
const DELEGATED_ACCESS_REFUSAL_MESSAGE = 'User does not have valid permission for delegated access';

const WRITE_LETTERS = ['c', 'u', 'd'];

/**
 * The decision of a delegated access check that allows the request
 * @returns {{allowed: true, reason: null}}
 */
function allowDecision () {
    return Object.freeze({ allowed: true, reason: null });
}

/**
 * The decision of a delegated access check that refuses the request
 * @param {string} reason one of DELEGATED_ACCESS_REASON
 * @returns {{allowed: false, reason: string}}
 */
function refuseDecision (reason) {
    return Object.freeze({ allowed: false, reason });
}

/**
 * Whether the access requested is a read or a write. A scope letters string is a write when it
 * includes c, u or d; the legacy literal 'write' is a write; anything else is a read.
 * @param {string} accessRequested scope letters (e.g. 'rs', 'cu') or the legacy 'read' / 'write'
 * @returns {'read'|'write'}
 */
function delegatedOperationKind (accessRequested) {
    if (accessRequested === 'write') {
        return 'write';
    }
    if (accessRequested === 'read') {
        return 'read';
    }
    const letters = String(accessRequested || '');
    return WRITE_LETTERS.some((letter) => letters.includes(letter)) ? 'write' : 'read';
}

module.exports = {
    DELEGATED_ACCESS_REASON,
    DELEGATED_ACCESS_REFUSAL_MESSAGE,
    allowDecision,
    refuseDecision,
    delegatedOperationKind
};
