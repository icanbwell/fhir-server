const {ForbiddenError} = require('../../utils/httpErrors');
const {ServerError} = require('../../middleware/fhir/utils/server.error');
const {assertTypeEquals} = require('../../utils/assertType');
const {ScopesManager} = require('./scopesManager');
const {FhirLoggingManager} = require('../common/fhirLoggingManager');
const {ConfigManager} = require('../../utils/configManager');
const {PatientScopeManager} = require('./patientScopeManager');
const {PreSaveManager} = require('../../preSaveHandlers/preSave');
const {PreSaveOptions} = require('../../preSaveHandlers/preSaveOptions');
const {RESOURCE_RESTRICTION_TAG, AUTH_USER_TYPES} = require('../../constants');
const {DelegatedAccessScopeManager} = require('./delegatedAccessScopeManager');
const {logInfo} = require('../common/logging');
const {
    refuseDecision,
    allowDecision,
    delegatedOperationKind,
    DELEGATED_ACCESS_REASON
} = require('../../utils/delegatedAccessDecision');
const {recordDelegatedAccessDecision} = require('../../utils/delegatedAccessDecisionRecorder');
const {
    parseScopeToken,
    getRequiredCrudsForAccessRequested,
    isCrudsRequirementSatisfied,
    isReadOnlyAccessRequested,
    isV2Suffix
} = require('./smartScopeParser');

const LOG_VALUE_MAX_LENGTH = 200;
const LOG_ACCESS_CODES_MAX = 50;
const LOG_NO_VALUE = 'none';

/**
 * Token claims are logged as plain text: a missing value becomes 'none' so it still groups,
 * control characters are removed so a claim cannot add or split a log line, and the length is capped.
 * @param {*} value
 * @returns {string}
 */
function toLogSafeValue (value) {
    const text = value === undefined || value === null ? '' : String(value);
    const cleaned = Array.from(text)
        .filter((character) => character.charCodeAt(0) > 31 && character.charCodeAt(0) !== 127)
        .join('')
        .slice(0, LOG_VALUE_MAX_LENGTH);
    return cleaned.length > 0 ? cleaned : LOG_NO_VALUE;
}

class ScopesValidator {
    /**
     * constructor
     * @param {ScopesManager} scopesManager
     * @param {FhirLoggingManager} fhirLoggingManager
     * @param {ConfigManager} configManager
     * @param {PatientScopeManager} patientScopeManager
     * @param {PreSaveManager} preSaveManager
     * @param {DelegatedAccessScopeManager} delegatedAccessScopeManager
     */
    constructor({
                    scopesManager,
                    fhirLoggingManager,
                    configManager,
                    patientScopeManager,
                    preSaveManager,
                    delegatedAccessScopeManager
                }) {
        /**
         * @type {ScopesManager}
         */
        this.scopesManager = scopesManager;
        assertTypeEquals(scopesManager, ScopesManager);
        /**
         * @type {FhirLoggingManager}
         */
        this.fhirLoggingManager = fhirLoggingManager;
        assertTypeEquals(fhirLoggingManager, FhirLoggingManager);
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
         * @type {PreSaveManager}
         */
        this.preSaveManager = preSaveManager;
        assertTypeEquals(preSaveManager, PreSaveManager);
        /**
         * @type {DelegatedAccessScopeManager}
         */
        this.delegatedAccessScopeManager = delegatedAccessScopeManager;
        assertTypeEquals(delegatedAccessScopeManager, DelegatedAccessScopeManager);
    }

    /**
     * Whether any of the given (already prefix-filtered) scope strings authorizes resourceType
     * for the given accessRequested, with "does any single scope authorize this
     * resourceType+action" semantics, understanding both v1
     * (read/write/*) and v2 (CRUDS-letter) scope suffix grammar.
     * @typedef {Object} EvaluateResourceTypeScopeMatchParams
     * @property {string[]} scopes
     * @property {string} resourceType
     * @property {string} accessRequested legacy 'read'/'write' or a single v2 CRUDS letter
     *
     * @param {EvaluateResourceTypeScopeMatchParams}
     * @return {{success: boolean, error: Error|null}}
     */
    evaluateResourceTypeScopeMatch({scopes, resourceType, accessRequested}) {
        if (isV2Suffix(accessRequested) && accessRequested.length > 1) {
            const failure = accessRequested.split('').map(
                letter => this.evaluateResourceTypeScopeMatch({scopes, resourceType, accessRequested: letter})
            ).find(result => !result.success);
            return failure || {success: true, error: null};
        }
        const requiredCruds = getRequiredCrudsForAccessRequested(accessRequested);
        if (!requiredCruds) {
            return {success: false, error: new Error(`Invalid accessRequested: ${accessRequested}`)};
        }
        const success = (scopes || []).some((scopeToken) => {
            const parsed = parseScopeToken(scopeToken, this.configManager.enableSmartV2CrudsScopes);
            return !!parsed &&
                (parsed.resourceType === '*' || parsed.resourceType === resourceType) &&
                isCrudsRequirementSatisfied(parsed.cruds, requiredCruds);
        });
        return {
            success,
            error: success ? null : new Error('None of the provided scopes matched an allowed scope.')
        };
    }

    /**
     * Central scope validation — checks delegated actor consent + standard scopes.
     * @param {FhirRequestInfo} requestInfo
     * @param {string} resourceType
     * @param {string} accessRequested a CRUDS letter or an in-order letter combination such as
     *  'ds', used for both the resourceType scope match and the access/ tenant-code check; the
     *  legacy 'read' and 'write' literals are still accepted
     * @param {string} [action] the FHIR interaction being performed (e.g. 'create', 'searchById'),
     *  used for logging only
     * @param {string} [base_version] the FHIR version of the resource being requested,
     *  used to scope the delegated-actor consent check to the correct version
     * @returns {Promise<ForbiddenError|undefined>}
     */
    async isScopesValidAsync({requestInfo, resourceType, accessRequested, action, base_version}) {
        // eslint-disable-next-line no-useless-catch
        try {
            const isDelegatedRequest = !!(
                this.configManager.enableDelegatedAccessDetection &&
                requestInfo.userType === AUTH_USER_TYPES.delegatedUser
            );
            if (isDelegatedRequest) {
                let decision;
                try {
                    decision = await this.delegatedAccessScopeManager.decideAccessAsync({
                        actor: requestInfo.actor,
                        personIdFromJwtToken: requestInfo.personIdFromJwtToken,
                        base_version,
                        resourceType,
                        accessRequested
                    });
                } catch (error) {
                    if (error instanceof ServerError && error.statusCode === 403) {
                        recordDelegatedAccessDecision({
                            decision: refuseDecision(DELEGATED_ACCESS_REASON.NO_CONSENT),
                            resourceType,
                            accessRequested,
                            actor: requestInfo.actor
                        });
                    }
                    throw error;
                }
                if (!decision.allowed) {
                    recordDelegatedAccessDecision({
                        decision, resourceType, accessRequested, actor: requestInfo.actor
                    });
                    return new ForbiddenError(
                        'User does not have valid permission for delegated access'
                    );
                }
            }

            const {user, scope} = requestInfo;
            let errorMessage, forbiddenError;

            // http://www.hl7.org/fhir/smart-app-launch/scopes-and-launch-context/index.html
            if (scope) {
                /**
                 * @type {string[]}
                 */
                let scopes;
                const accessViaPatientScopes = this.scopesManager.isAccessAllowedByPatientScopes({
                    scope, resourceType
                });

                let error, success;
                if (accessViaPatientScopes) {
                    scopes = this.scopesManager.getPatientScopes({scope});
                    if (
                        isReadOnlyAccessRequested(accessRequested) ||
                        this.scopesManager.canWriteResourceTypeWithPatientScope({resourceType})
                    ) {
                        ({error, success} = this.evaluateResourceTypeScopeMatch({
                            scopes, resourceType, accessRequested
                        }));
                    } else {
                        // a patient scope can read this type (e.g. Group) but never write it
                        success = false;
                        error = `Write not allowed for ${resourceType} using patient scope`;
                    }
                } else {
                    // `user/` and SMART on FHIR v2 `system/` are evaluated TOGETHER here,
                    // deliberately in the same branch rather than as a sibling
                    // `else if (hasSystemScope)`. The patient-scope write restriction below and
                    // the access/ tenant gate that follows must apply identically to both,
                    // otherwise a `patient/*.* system/*.*` token would be a write path that the
                    // equivalent `patient/*.* user/*.*` token is not. See review.md §2 and
                    // docs/plans/smart-v2-system-scope.md §1.
                    scopes = this.scopesManager.getResourceTypeScopes({scope});
                    // if patient scopes are present then only a read-type interaction is allowed
                    // against non-patient resources -- 'read-type' now covers granular read/search
                    // letters (r, s), not just the legacy 'read' literal.
                    if (!this.scopesManager.hasPatientScope({scope}) || isReadOnlyAccessRequested(accessRequested)) {
                        ({error, success} = this.evaluateResourceTypeScopeMatch({
                            scopes, resourceType, accessRequested
                        }));
                    } else {
                        error = 'Write not allowed using user scopes if patient scope is present';
                    }
                }

                if (success) {
                    // add any access codes from scopes
                    const accessCodes = this.scopesManager.getAccessCodesFromScopes(accessRequested, user, scope);
                    // check if atleast one access code with requested access is present or patient scope is present
                    if (accessCodes.length > 0 || accessViaPatientScopes) {
                        if (isDelegatedRequest && delegatedOperationKind(accessRequested) === 'read') {
                            recordDelegatedAccessDecision({
                                decision: allowDecision(), resourceType, accessRequested, actor: requestInfo.actor
                            });
                        }
                        if (
                            !accessViaPatientScopes &&
                            this.configManager.logPatientScopeNonPatientResourceReads &&
                            this.scopesManager.hasPatientScope({scope})
                        ) {
                            // names the issuer, client and tenant access codes; never a user or the scope string
                            logInfo('Patient scoped token read a resource type with no patient filter', {
                                resourceType,
                                accessRequested,
                                action,
                                userType: requestInfo.userType,
                                issuer: toLogSafeValue(requestInfo.issuer),
                                clientId: toLogSafeValue(requestInfo.clientId),
                                accessCodes: accessCodes.slice(0, LOG_ACCESS_CODES_MAX).map(toLogSafeValue),
                                hasWildcardAccess: accessCodes.includes('*'),
                                hasPersonId: Boolean(requestInfo.personIdFromJwtToken)
                            });
                        }
                        return;
                    }
                }

                if (!success) {
                    logInfo('Scope check failed', {user, scope: scopes, resourceType, accessRequested, action, error: error.message || error});
                    errorMessage = 'user ' + user + ' does not have access to [' + resourceType + ']';
                    forbiddenError = new ForbiddenError((error.message || error) + ': ' + errorMessage);
                } else {
                    logInfo('No access scopes present', {user, scope, resourceType, accessRequested, action});
                    const errorMessage = 'user ' + user + ' does not have access to [' + resourceType + ']';
                    forbiddenError = new ForbiddenError(errorMessage);
                }
            } else {
                logInfo('No scopes present', {user, resourceType, accessRequested, action});
                errorMessage = 'user ' + user + ' does not have access to [' + resourceType + ']';
                forbiddenError = new ForbiddenError(errorMessage);
            }

            if (isDelegatedRequest) {
                recordDelegatedAccessDecision({
                    decision: refuseDecision(DELEGATED_ACCESS_REASON.SCOPE_MISSING),
                    resourceType,
                    accessRequested,
                    actor: requestInfo.actor
                });
            }
            return forbiddenError;
        } catch (err) {
            throw err;
        }
    }

    /**
     * Throws an error if no scope is valid for this request
     * @param {FhirRequestInfo} requestInfo
     * @param {ParsedArgs} parsedArgs
     * @param {string} resourceType
     * @param {number|null} startTime
     * @param {string} action
     * @param {("read"|"write")} accessRequested (can be either 'read' or 'write')
     */
    async verifyHasValidScopesAsync(
        {
            requestInfo,
            parsedArgs,
            resourceType,
            startTime,
            action,
            accessRequested
        }
    ) {
        // eslint-disable-next-line no-useless-catch
        try {
            // Verify if scopes are valid
            const forbiddenError = await this.isScopesValidAsync({
                requestInfo, resourceType, accessRequested, action, base_version: parsedArgs?.base_version
            });

            if (forbiddenError) {
                await this.fhirLoggingManager.logOperationFailureAsync({
                    requestInfo,
                    args: parsedArgs?.getRawArgs(),
                    resourceType,
                    startTime,
                    action,
                    error: forbiddenError
                });
                throw forbiddenError;
            }
        } catch (e) {
            throw e;
        }
    }

    /**
     * Returns whether the scopes allow access to this resource
     * @param {FhirRequestInfo} requestInfo
     * @param {ParsedArgs} parsedArgs
     * @param {string} resourceType
     * @param {number|null} startTime
     * @param {string} action
     * @param {("read"|"write")} accessRequested (can be either 'read' or 'write')
     * @returns {Promise<boolean>}
     */
    async hasValidScopesAsync(
        {
            requestInfo,
            parsedArgs,
            resourceType,
            startTime,
            action,
            accessRequested
        }
    ) {
        const forbiddenError = await this.isScopesValidAsync({
            requestInfo, resourceType, accessRequested, action, base_version: parsedArgs?.base_version
        });
        return !forbiddenError;
    }


    /**
     * Throws forbidden error when access through access scope is not allowed
     * @typedef {Object} IsAccessToResourceAllowedByAccessScopesParams
     * @property {import('../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @property {Resource} resource
     * @property {string} accessRequested
     *
     * @param {IsAccessToResourceAllowedByAccessScopesParams}
     */
    isAccessToResourceAllowedByAccessScopes({requestInfo, resource, accessRequested = 'write'}) {
        // eslint-disable-next-line no-useless-catch
        try {
            const {user, scope} = requestInfo;
            if (
                !this.scopesManager.isAccessToResourceAllowedBySecurityTags({
                    resource,
                    user,
                    scope,
                    accessRequested
                })
            ) {
                logInfo('Access scope check failed', {
                    user, scope, accessRequested, resourceType: resource.resourceType, resourceId: resource.id
                });
                throw new ForbiddenError(
                    `user ${user} has no access to resource ${resource.resourceType} with id ${resource.id}`
                );
            }
        } catch (e) {
            throw e;
        }
    }

    /**
     * Throws forbidden error when the caller is not allowed to make this change to the resource's access
     * tags: a caller with write access to a resource via one access tag must not be able
     * to add or remove a *different* access tag it isn't itself authorized for, since that silently
     * changes who else can see/write the resource without that other tenant's authorization ever being
     * checked.
     * @typedef {Object} IsAccessTagChangeAllowedByAccessScopesParams
     * @property {import('../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @property {Resource|null} currentResource resource as currently stored, null/undefined when being created
     * @property {Resource} updatedResource resource as it will be stored
     * @property {boolean} [ignoreRemovals] set when the calling write path can only append access tags
     * @property {string} [accessRequested] legacy 'read'/'write' or a single v2 CRUDS letter, default 'write'
     *
     * @param {IsAccessTagChangeAllowedByAccessScopesParams}
     */
    isAccessTagChangeAllowedByAccessScopes ({ requestInfo, currentResource, updatedResource, ignoreRemovals = false, accessRequested = 'write' }) {
        const { user, scope } = requestInfo;
        if (
            !this.scopesManager.isAccessTagChangeAllowedByScopes({
                oldAccessCodes: this.scopesManager.getAccessTagCodes(currentResource),
                newAccessCodes: this.scopesManager.getAccessTagCodes(updatedResource),
                resourceType: updatedResource.resourceType,
                user,
                scope,
                isCreate: !currentResource,
                ignoreRemovals,
                accessRequested
            })
        ) {
            logInfo('Access tag change check failed', {
                user, scope, accessRequested, resourceType: updatedResource.resourceType, resourceId: updatedResource.id
            });
            throw new ForbiddenError(
                `user ${user} can only add or remove access tags it has write access to, ` +
                `for resource ${updatedResource.resourceType} with id ${updatedResource.id}`
            );
        }
    }

    /**
     * Throws forbidden error when access through patient scope is not allowed
     * @typedef {Object} IsAccessToResourceAllowedByPatientScopesParams
     * @property {import('../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @property {Resource} resource
     * @property {string} base_version
     *
     * @param {IsAccessToResourceAllowedByPatientScopesParams}
     */
    async isAccessToResourceAllowedByPatientScopes({requestInfo, resource, base_version}) {
        // eslint-disable-next-line no-useless-catch
        try {
            if (
                !(await this.patientScopeManager.canWriteResourceAsync({
                    resource,
                    ...requestInfo,
                    base_version
                }))
            ) {
                throw new ForbiddenError(
                    `The current patient scope and person id in the JWT token do not allow writing the ${resource.resourceType} resource.`
                );
            }
        } catch (e) {
            throw e;
        }
    }

    /**
     * Throws forbidden error when access through patient scope and resource is restricted
     * @typedef {Object} IsAccessToResourceRestrictedForPatientScopeParams
     * @property {import('../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @property {Resource} resource
     * @property {string} accessRequested
     *
     * @param {IsAccessToResourceRestrictedForPatientScopeParams}
     */
    isAccessToResourceRestrictedForPatientScope({requestInfo, resource, accessRequested = 'write'}) {
        const {isUser, user, scope} = requestInfo
        if (
            isUser &&
            resource.meta?.security?.some(
                (s) =>
                    s.system === RESOURCE_RESTRICTION_TAG.SYSTEM &&
                    s.code === RESOURCE_RESTRICTION_TAG.CODE
            )
        ) {
            logInfo('Resource restricted for patient scope', {
                user, scope, accessRequested, resourceType: resource.resourceType, resourceId: resource.id
            });
            throw new ForbiddenError(
                `user ${user} has no access to resource ${resource.resourceType} with id ${resource.id}`
            );
        }
    }

    /**
     * Throws forbidden error when access through patient scope or access scope is not allowed
     * @typedef {Object} IsAccessToResourceAllowedByAccessAndPatientScopesParams
     * @property {import('../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @property {Resource} resource
     * @property {string} base_version
     * @property {string} accessRequested
     *
     * @param {IsAccessToResourceAllowedByAccessAndPatientScopesParams}
     */
    async isAccessToResourceAllowedByAccessAndPatientScopes({
                                                                requestInfo,
                                                                resource,
                                                                base_version,
                                                                accessRequested = 'write'
                                                            }) {
        // eslint-disable-next-line no-useless-catch
        try {
            // Run preSave to generate _uuid values for references and resource
            const preSaveOptions = PreSaveOptions.forStoredCopy(requestInfo);
            resource = await this.preSaveManager.preSaveAsync({resource, options: preSaveOptions});
            // validate access scopes for resource
            this.isAccessToResourceAllowedByAccessScopes({requestInfo, resource, accessRequested});
            // validate if resource being accessed is restricted for patient
            this.isAccessToResourceRestrictedForPatientScope({requestInfo, resource, accessRequested});
            // validate patient scopes for resource
            await this.isAccessToResourceAllowedByPatientScopes({requestInfo, resource, base_version});
        } catch (e) {
            throw e;
        }
    }

    /**
     * Returns whether the given scope string carries an admin scope broad enough to unlock
     * _explain/_debug/_setIndexHint.
     *
     * Deliberately stricter than admin.js's own "any admin/ scope" check (a separate,
     * pre-existing pattern this does not touch): _explain/_debug/_setIndexHint are a
     * cross-cutting, not-resource-scoped capability (query-plan disclosure and index
     * selection apply to every resource type), so a caller holding a narrow admin grant for
     * one specific capability (e.g. admin/AuditEvent.write) should not thereby unlock it. The
     * scope's resource segment must be a wildcard, e.g. admin/*.read or admin/*.*.
     * @param {string|null} scope
     * @return {boolean}
     */
    isAdminScope({scope}) {
        return this.scopesManager.getAdminScopes({scope}).some(
            (adminScope) => adminScope.split('/')[1]?.split('.')[0] === '*'
        );
    }
}

module.exports = {
    ScopesValidator
};
