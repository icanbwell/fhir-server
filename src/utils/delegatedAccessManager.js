const { ForbiddenError } = require('./httpErrors');
const { AUTH_USER_TYPES, DELEGATED_ACCESS } = require('../constants');
const { FhirRequestInfo } = require('./fhirRequestInfo');
const { ConfigManager } = require('./configManager');
const { assertTypeEquals } = require('./assertType');
const { WritePipelineSwitch } = require('../operations/writePipeline/writePipelineSwitch');
const { DELEGATED_ACCESS_REASON, refuseDecision } = require('./delegatedAccessDecision');
const { recordDelegatedAccessDecision } = require('./delegatedAccessDecisionRecorder');
const { logWarn } = require('../operations/common/logging');

const ALLOWED_OPERATIONS = new Set(DELEGATED_ACCESS.ALLOWED_OPERATIONS);
const WRITE_OPERATIONS = new Set(DELEGATED_ACCESS.WRITE_OPERATIONS);
const CREATE_OPERATIONS = new Set(['create']);
const UPDATE_OPERATIONS = new Set(['update', 'patch', 'merge']);
const DELETE_OPERATIONS = new Set(['remove', 'remove_by_query']);

/**
 * Maps an operation and HTTP method to the scope letter the request needs, for the decision log
 * and metric: c, u, d, or r for anything that reads.
 * @param {string} operation
 * @param {string|undefined} method
 * @returns {string}
 */
function accessRequestedFor (operation, method) {
    if (CREATE_OPERATIONS.has(operation)) {
        return 'c';
    }
    if (UPDATE_OPERATIONS.has(operation)) {
        return 'u';
    }
    if (DELETE_OPERATIONS.has(operation) || method === 'DELETE') {
        return 'd';
    }
    return 'r';
}

/**
 * Manages access control for delegated users.
 *
 * For REST endpoints, each operation in fhirOperationsManager calls verifyAccess() with its
 * operation name (e.g. 'search', 'create'). The read operations in
 * DELEGATED_ACCESS.ALLOWED_OPERATIONS pass. The write operations in DELEGATED_ACCESS.WRITE_OPERATIONS
 * pass only when no refusal in verifyAccess's order applies: a DELETE method, delegated writes
 * disabled, the operation not on the write pipeline, or an Organization actor. An Organization
 * actor's other operations must also be on its allowlist.
 *
 * For GraphQL:
 * - Queries go through the same searchManager as REST search, so they are implicitly
 *   allowed (no separate operation name exists for GraphQL queries).
 * - Mutations are blocked via verifyAccess() with operation 'mutation' in the GraphQL v1
 *   dataSource (getResourcesForMutation). GraphQL v2 has no mutations.
 */
class DelegatedAccessManager {
    /**
     * @param {Object} params
     * @param {ConfigManager} params.configManager
     * @param {WritePipelineSwitch} params.writePipelineSwitch
     */
    constructor ({ configManager, writePipelineSwitch }) {
        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        /**
         * @type {WritePipelineSwitch}
         */
        this.writePipelineSwitch = writePipelineSwitch;
        assertTypeEquals(writePipelineSwitch, WritePipelineSwitch);
    }

    /**
     * Logs a warning naming each delegated flag that is on but ignored because
     * ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS is off, so an operator can see why it has no
     * effect. Does nothing when no flag is ignored.
     * @returns {void}
     */
    logIgnoredConfiguration () {
        const ignoredFlags = this.configManager.delegatedFlagsIgnoredWithoutConsentResourcePermissions;
        if (ignoredFlags.length > 0) {
            logWarn(
                'Delegated access flags are ignored because ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS is off',
                { ignoredFlags }
            );
        }
    }

    /**
     * Returns whether the given request is from a delegated access user
     * @param {FhirRequestInfo} requestInfo
     * @returns {boolean}
     */
    isDelegatedUser (requestInfo) {
        return requestInfo?.userType === AUTH_USER_TYPES.delegatedUser;
    }

    /**
     * Verifies that a delegated access user performs only an allowed operation. A read operation
     * is always allowed here; create, update, patch and merge are allowed only when delegated
     * writes are enabled, the operation runs on the write pipeline and the actor is not an
     * Organization. Every other operation, and any request with the DELETE method, is refused.
     * An Organization actor's operation that is not on its allowlist is refused too. A refusal is
     * recorded and thrown as a ForbiddenError; a non-delegated user is never refused.
     * @param {FhirRequestInfo} requestInfo
     * @param {string} resourceType
     * @param {string} operation
     */
    verifyAccess ({ requestInfo, resourceType, operation }) {
        if (!this.isDelegatedUser(requestInfo)) {
            return;
        }

        const refusalReason = this._operationRefusalReason({ requestInfo, operation });
        if (refusalReason) {
            recordDelegatedAccessDecision({
                decision: refuseDecision(refusalReason),
                resourceType,
                accessRequested: accessRequestedFor(operation, requestInfo.method),
                actor: requestInfo.actor
            });
            throw new ForbiddenError(
                `User does not have access to ${operation.toUpperCase()} method`
            );
        }

        if (this.isOrganizationActor(requestInfo) &&
            !this.isOrganizationActorOperationAllowed({ resourceType, operation })) {
            recordDelegatedAccessDecision({
                decision: refuseDecision(DELEGATED_ACCESS_REASON.OPERATION_NOT_ALLOWED),
                resourceType,
                accessRequested: accessRequestedFor(operation, requestInfo.method),
                actor: requestInfo.actor
            });
            throw new ForbiddenError(
                `Organization actor does not have access to ${resourceType} ${operation}`
            );
        }
    }

    /**
     * Returns why a delegated user's operation is refused, or null when the operation gate lets it
     * through. The first matching reason wins.
     * @param {Object} params
     * @param {FhirRequestInfo} params.requestInfo
     * @param {string} params.operation
     * @returns {string|null} one of DELEGATED_ACCESS_REASON
     */
    _operationRefusalReason ({ requestInfo, operation }) {
        const isWrite = WRITE_OPERATIONS.has(operation);
        if (!ALLOWED_OPERATIONS.has(operation) && !isWrite) {
            return DELEGATED_ACCESS_REASON.OPERATION_NOT_ALLOWED;
        }
        if (requestInfo.method === 'DELETE') {
            return DELEGATED_ACCESS_REASON.DELETE_REFUSED;
        }
        if (!isWrite) {
            return null;
        }
        if (!this.configManager.enableDelegatedAccessWrites) {
            return DELEGATED_ACCESS_REASON.WRITES_DISABLED;
        }
        if (!this.writePipelineSwitch.useNewPathFor(operation)) {
            return DELEGATED_ACCESS_REASON.PIPELINE_NOT_ENABLED;
        }
        if (this.isOrganizationActor(requestInfo)) {
            return DELEGATED_ACCESS_REASON.ORGANIZATION_ACTOR_WRITE;
        }
        return null;
    }

    /**
     * @param {Object} params
     * @param {string} params.resourceType
     * @param {string} params.operation
     * @returns {boolean}
     */
    isOrganizationActorOperationAllowed ({ resourceType, operation }) {
        const allowed = this.configManager.delegatedOrganizationActorAllowedOperations;
        return allowed.has(`${resourceType}:${operation}`) || allowed.has(`*:${operation}`);
    }

    /**
     * Returns whether the request is from a delegated user whose actor is an Organization
     * @param {FhirRequestInfo} requestInfo
     * @returns {boolean}
     */
    isOrganizationActor (requestInfo) {
        return this.isDelegatedUser(requestInfo) && requestInfo.actor?.isOrganizationActor === true;
    }
}

module.exports = { DelegatedAccessManager };
