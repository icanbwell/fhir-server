const { assertIsValid } = require('./assertType');
const { isTrue } = require('./isTrue');

/**
 * @typedef {Object} JwtActor
 * @property {string} [sub] - The subject of the actor
 * @property {string} [reference] - A reference string that identifies the actor
 * @property {boolean} [isOrganizationActor] - true when `reference` is an Organization; set at authentication
 * @property {string|null} [consentPolicy] - Consent policy URI, set after consent validation
 * @property {string[]} [allowedConnectionTypes] - connectionType codes from the entitlement Consent's
 *   provision.securityLabel; unset = no connection-type restriction
 * @property {string[]} [entitlements] - the JWT `entitlements` claim of a RelatedPerson actor; set at authentication
 * @property {string} [unresolvedConsentReference] - the entitlement Consent reference that could not be found;
 *   set at authentication when the login is refused for it
 * @property {import('./delegatedAccessRulesManager').DelegatedAccessFilteringRules|null} [_filteringRules] - Cached filtering rules (request-scoped)
 */

/**
 * Store information about the HTTP request
 */
class FhirRequestInfo {
    /**
     * class that holds request info
     * @param {Object} params
     * @param {string | null} params.user
     * @param {string} params.alternateUserId
     * @param {string} params.scope
     * @param {string} params.protocol
     * @param {string|null} params.originalUrl
     * @param {string | null} params.remoteIpAddress
     * @param {string|null} params.requestId
     * @param {string|null} params.userRequestId
     * @param {string | null} params.path
     * @param {string | null} params.host
     * @param {Object | Object[] | null} params.body
     * @param {string | string[] | null} params.accept
     * @param {boolean | null} params.isUser
     * @param {string | null} params.userType
     * @param {string | null} [params.issuer] - JWT `iss`; for logging only
     * @param {string | null} [params.clientId] - client id of the token; for logging only
     * @param {string | null} params.personIdFromJwtToken
     * @param {string | null} params.masterPersonIdFromJwtToken
     * @param {string | null} params.managingOrganizationId
     * @param {Object} params.headers
     * @param {string} params.method
     * @param {import('content-type').ContentType|null} params.contentTypeFromHeader
     * @param {JwtActor|null} [params.actor]
     * @param {string[]|null} [params.purposeOfUse]
     * @param {boolean} [params.skipAttachmentScan] set only by an internal job that has no caller token (bulk
     *        import); the write is then not scanned for malware. Any other write without a token fails closed
     */
    constructor (
        {
            user,
            scope,
            remoteIpAddress,
            requestId,
            userRequestId,
            protocol,
            originalUrl,
            path,
            host,
            body,
            accept,
            isUser,
            userType,
            issuer,
            clientId,
            personIdFromJwtToken,
            masterPersonIdFromJwtToken,
            managingOrganizationId,
            headers,
            method,
            contentTypeFromHeader,
            alternateUserId,
            actor,
            purposeOfUse,
            skipAttachmentScan = false
        }
    ) {
        assertIsValid(!user || typeof user === 'string', `user is of type: ${typeof user} but should be string.`);
        /**
         * @type {string|null}
         */
        this.user = user;
        /**
         * @type {string}
         */
        this.scope = scope;
        /**
         * @type {string|null}
         */
        this.remoteIpAddress = remoteIpAddress;
        /**
         * @type {string|null}
         */
        this.requestId = requestId;
        /**
         * @type {string|null}
         */
        this.userRequestId = userRequestId;
        /**
         * @type {string}
         */
        this.protocol = protocol;
        /**
         * @type {string}
         */
        this.originalUrl = originalUrl;
        /**
         * @type {string|null}
         */
        this.path = path;
        /**
         * @type {string|null}
         */
        this.host = host;
        /**
         * @type {Object|Object[]|null}
         */
        this.body = body;
        /**
         * @type {string | string[] | null}
         */
        this.accept = accept;
        /**
         * @type {boolean}
         */
        this.isUser = isUser;
        /**
         * @type {string | null}
         */
        this.userType = userType;
        /**
         * @type {string | null}
         */
        this.issuer = issuer ?? null;
        /**
         * @type {string | null}
         */
        this.clientId = clientId ?? null;
        /**
         * @type {string | null}
         */
        this.alternateUserId = alternateUserId;
        /**
         * @type {string | null}
         */
        this.personIdFromJwtToken = personIdFromJwtToken;
        /**
         * @type {string | null}
         */
        this.masterPersonIdFromJwtToken = masterPersonIdFromJwtToken;
        /**
         * @type {string | null}
         */
        this.managingOrganizationId = managingOrganizationId;
        /**
         * @type {Object}
         */
        this.headers = headers;
        /**
         * @type {string}
         */
        this.method = method;
        /**
         * @type {boolean}
         */
        this.skipAttachmentScan = skipAttachmentScan === true;

        /**
         * @type {import('content-type').ContentType|null}
         */
        this.contentTypeFromHeader = contentTypeFromHeader;

        /**
         * @type {JwtActor|null}
         */
        this.actor = actor;

        /**
         * @type {string[]|null}
         */
        this.purposeOfUse = purposeOfUse ?? null;

        /**
         * whether the client wants to use global ids
         * @type {boolean}
         */
        this.preferGlobalId = headers.Prefer && isTrue(headers.Prefer.replace('global_id=', ''));

        /**
         * whether the request is from an external service (origin-service matched in filter config)
         * @type {string|undefined}
         */
        this.externalReqUrlPrefix = undefined;
    }

    /**
     * Check if the cached response can be returned
     * @returns {boolean}
     */
    skipCachedData() {
        return this.headers?.['cache-control'] === 'no-cache';
    }
}

module.exports = {
    FhirRequestInfo
};
