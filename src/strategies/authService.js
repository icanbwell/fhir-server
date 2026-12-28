const superagent = require('superagent');
const {LRUCache} = require('lru-cache');
const {
    EXTERNAL_REQUEST_RETRY_COUNT,
    DEFAULT_CACHE_EXPIRY_TIME,
    DEFAULT_CACHE_MAX_COUNT,
    USER_INFO_CACHE_EXPIRY_TIME,
    AUTH_USER_TYPES,
    DELEGATED_ACCESS
} = require('../constants');
const {logDebug, logError, logInfo, logWarn} = require('../operations/common/logging');
const {WellKnownConfigurationManager} = require('../utils/wellKnownConfiguration/wellKnownConfigurationManager');
const {assertTypeEquals} = require("../utils/assertType");
const {ConfigManager} = require("../utils/configManager");
const {DelegatedAccessRulesManager} = require('../utils/delegatedAccessRulesManager');
const {ReferenceParser} = require('../utils/referenceParser');
const {filterToV2LetterScopes} = require('../operations/security/smartScopeParser');
const {ForbiddenError} = require('../utils/httpErrors');
const {CallerPersonLoader} = require('../utils/callerPersonLoader');

/** Scope prefix of an all-tenant access scope, as in `access/*.*` or `access/*.read`. */
const ALL_TENANT_ACCESS_SCOPE_PREFIX = 'access/*.';

/**
 * @typedef {Object} UserInfo
 * @property {string} username - The username of the user.
 * @property {string} subject - The subject of the user.
 * @property {boolean} isUser - Indicates if the user is a regular user.
 * @property {string} scope - The scope of the user.
 * @property {string} clientId - The client ID of the user.
 */

class AuthService {
    /**
     * Cache for configuration data.
     * @type {LRUCache<{}, {}, any>}
     */
    static jwksCache;


    /**
     * Cache for user info data.
     * @type {LRUCache<{}, {}, any>}
     */
    static userInfoCache;

    /**
     * In-flight JWKS fetches, keyed by URL, used to coalesce concurrent cache-miss
     * requests for the same URL into a single outbound fetch (avoids a thundering
     * herd of duplicate external calls when the cache entry expires under load).
     * @type {Map<string, Promise<{keys: Object[]}>>}
     */
    static jwksFetchInFlight = new Map();

    /**
     * Constructor for the AuthService
     * @param {ConfigManager} configManager
     * @param {WellKnownConfigurationManager} wellKnownConfigurationManager
     * @param {DelegatedAccessRulesManager} delegatedAccessRulesManager
     * @param {CallerPersonLoader} callerPersonLoader
     */
    constructor({
                    configManager,
                    wellKnownConfigurationManager,
                    delegatedAccessRulesManager,
                    callerPersonLoader
                }) {
        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        /**
         * @type {WellKnownConfigurationManager}
         */
        this.wellKnownConfigurationManager = wellKnownConfigurationManager;
        assertTypeEquals(wellKnownConfigurationManager, WellKnownConfigurationManager);

        /**
         * @type {DelegatedAccessRulesManager}
         */
        this.delegatedAccessRulesManager = delegatedAccessRulesManager;
        assertTypeEquals(delegatedAccessRulesManager, DelegatedAccessRulesManager);

        /**
         * @type {CallerPersonLoader}
         */
        this.callerPersonLoader = callerPersonLoader;
        assertTypeEquals(callerPersonLoader, CallerPersonLoader);

        this.requestTimeout = (this.configManager.externalRequestTimeoutSec || 30) * 1000;
        this.requiredJWTFields = {
            clientFhirPersonId: 'clientFhirPersonId',
            clientFhirPatientId: 'clientFhirPatientId',
            bwellFhirPersonId: 'bwellFhirPersonId',
            bwellFhirPatientId: 'bwellFhirPatientId'
        };
        this.optionalJWTFields = {
            managingOrganization: 'managingOrganization'
        };
        this.allowedJWTUserTypes = [AUTH_USER_TYPES.cmsPartnerUser];
        this.cacheOptions = {
            max: DEFAULT_CACHE_MAX_COUNT,
            ttl: DEFAULT_CACHE_EXPIRY_TIME
        };
        this.requiredActorFields = {
            reference: 'reference',
            sub: 'sub'
        };

        /**
         * @type {string}
         */
        this.cidCheckIssuer = this.configManager.authCidCheckIssuer;

        /**
         * @type {string[]}
         */
        this.cidCheckClientIds = this.configManager.authCidCheckClientIds;

        /**
         * @type {string[]}
         */
        this.audienceWhitelist = this.configManager.authAudienceWhitelist;

        /**
         * Issuers, and `issuer|clientId` pairs, allowed to hold an all-tenant access scope. When both are
         * empty the restriction is off (backwards-compatible default); when either is set, a token
         * carrying an all-tenant access scope must match one of them.
         * @type {string[]}
         */
        this.allTenantAccessAllowedIssuers = this.configManager.authAllTenantAccessAllowedIssuers || [];

        /**
         * @type {string[]}
         */
        this.allTenantAccessAllowedClients = this.configManager.authAllTenantAccessAllowedClients || [];

        /**
         * @type {string[]}
         */
        this.issuerWhitelist = this.configManager.authIssuerWhitelist || [];

        /**
         * @type {string[]}
         */
        this.audienceBlacklist = this.configManager.authAudienceBlacklist;

        if (AuthService.jwksCache === undefined) {
            AuthService.jwksCache = new LRUCache(this.cacheOptions);
        }

        if (AuthService.userInfoCache === undefined) {
            AuthService.userInfoCache = new LRUCache({
                max: DEFAULT_CACHE_MAX_COUNT,
                ttl: USER_INFO_CACHE_EXPIRY_TIME
            });
        }
    }

    /**
     * Clears the JWKS cache.
     */
    clearAuthCache() {
        if (AuthService.jwksCache) {
            AuthService.jwksCache.clear();
        }
        if (AuthService.userInfoCache) {
            AuthService.userInfoCache.clear();
        }
    }

    /**
     * Fetches JWKS from a given URL and caches the result.
     * @param {string} jwksUrl
     * @returns {Promise<{keys: Object[]}>}
     */
    async getJwksByUrlAsync(jwksUrl) {
        if (AuthService.jwksCache.has(jwksUrl)) {
            return AuthService.jwksCache.get(jwksUrl);
        }
        // Coalesce concurrent cache-miss requests for the same URL into a single fetch
        // instead of each caller independently hitting the external JWKS endpoint.
        const inFlightFetch = AuthService.jwksFetchInFlight.get(jwksUrl);
        if (inFlightFetch) {
            return inFlightFetch;
        }
        const fetchPromise = (async () => {
            try {
                const res = await superagent
                    .get(jwksUrl)
                    .set({Accept: 'application/json'})
                    .retry(EXTERNAL_REQUEST_RETRY_COUNT)
                    .timeout(this.requestTimeout);
                const jsonResponse = JSON.parse(res.text);
                AuthService.jwksCache.set(jwksUrl, jsonResponse);
                return jsonResponse;
            } catch (error) {
                logError(`Error fetching JWKS from ${jwksUrl}: ${error.message}`, {
                    error: error,
                    args: {jwksUrl}
                });
                // Do NOT return {keys: []} here: an empty keyset is indistinguishable
                // downstream from "this JWKS endpoint legitimately has no keys" (a
                // permanent condition), when the truth is "we couldn't reach it right
                // now" (transient infrastructure failure, e.g. Redis eviction/outage).
                // Mark the error as transient/retriable and rethrow so callers (and
                // ultimately the auth middleware) surface a 503, not a 401.
                error.isTransient = true;
                if (!error.statusCode) {
                    error.statusCode = 503;
                }
                throw error;
            } finally {
                AuthService.jwksFetchInFlight.delete(jwksUrl);
            }
        })();
        AuthService.jwksFetchInFlight.set(jwksUrl, fetchPromise);
        return fetchPromise;
    }

    /**
     * Fetches external JWKS URLs and retrieves the keys from them.
     *
     * Uses Promise.allSettled (not a fail-fast aggregator like async.map) so that one
     * dead JWKS provider among several configured ones doesn't take down auth for
     * tokens signed by a different, healthy provider. Keys are collected from every
     * URL that succeeded; a transient/503 error is only thrown when EVERY URL failed,
     * i.e. there are truly zero usable external keys (an infrastructure
     * outage must not look like "no external keys configured").
     * @returns {Promise<Object[]>}
     */
    async getExternalJwksAsync() {
        if (this.configManager.externalAuthJwksUrls.length === 0 && this.configManager.externalAuthWellKnownUrls.length === 0) {
            return [];
        }
        let extJwksUrls = this.configManager.externalAuthJwksUrls;
        if (extJwksUrls.length === 0 && this.configManager.externalAuthWellKnownUrls.length > 0) {
            // getJwksUrlsAsync() throws a transient/503-marked error if EVERY configured
            // well-known URL failed to resolve -- let that propagate below
            // rather than treating a total well-known outage the same as "no well-known
            // URLs configured at all" (which legitimately resolves to []).
            extJwksUrls = await this.wellKnownConfigurationManager.getJwksUrlsAsync();
        }
        if (extJwksUrls.length > 0) {
            const results = await Promise.allSettled(
                extJwksUrls.map(
                    async (extJwksUrl) => (await this.getJwksByUrlAsync(extJwksUrl.trim())).keys
                )
            );
            const keysArray = [];
            const failures = [];
            results.forEach((result, index) => {
                if (result.status === 'fulfilled') {
                    keysArray.push(result.value);
                } else {
                    failures.push({url: extJwksUrls[index], error: result.reason});
                }
            });
            if (failures.length > 0) {
                logError(
                    `Failed to fetch keys from ${failures.length} of ${extJwksUrls.length} external jwk url(s)`,
                    {
                        args: {
                            failures: failures.map((f) => ({
                                url: f.url,
                                error: f.error && f.error.message
                            }))
                        }
                    }
                );
            }
            // Only treat this as a total outage (and surface 503) when every configured
            // URL failed. If at least one provider is healthy, use the keys it returned --
            // that redundancy is the whole point of allowing multiple configured providers.
            if (failures.length === extJwksUrls.length) {
                const error = failures[0].error instanceof Error
                    ? failures[0].error
                    : new Error('Failed to fetch keys from any external jwk url');
                error.isTransient = true;
                if (!error.statusCode) {
                    error.statusCode = 503;
                }
                throw error;
            }
            return keysArray.flat(2);
        }
        return [];
    }

    /**
     * Extracts the JWT token from the request.
     * @param {import('http').IncomingMessage} req
     * @returns {string|null}
     */
    cookieExtractor(req) {
        let token = null;
        if (req && req.cookies) {
            token = req.cookies.jwt;
            logDebug('Found cookie jwt', {user: '', args: {token}});
        } else {
            logDebug('No cookies found', {user: ''});
        }
        return token;
    }

    /**
     * Parses user info from passed in JWT payload.
     * @param {string|undefined} username
     * @param {string|undefined}  subject
     * @param {boolean} isUser
     * @param {Object} jwt_payload
     * @param {import("passport-jwt").VerifiedCallback} done
     * @param {string} client_id
     * @param {string} scope
     * @return {Promise<void>}
     */
    async processUserInfo({username, subject, isUser, jwt_payload, done, client_id, scope}) {
        // A token that resolves to a completely empty scope (nothing on the JWT itself,
        // no groups, and userinfo enrichment -- if attempted -- found nothing either) is
        // authenticated but carries zero permissions; treat it as an auth failure (401),
        // not a successful login with an empty grant. Without this, such a token would
        // reach FHIR resource authorization normally and get a 403 there instead --
        // this codebase's convention (see create_without_access/remove_without_access
        // integration tests) is that a total absence of scope is 401, while a present
        // but insufficient/mismatched scope is 403.
        if (!scope) {
            logWarn('Auth rejected', {reason: 'no_scope', username, subject});
            done(null, false, {reason: 'no_scope'});
            return;
        }
        if (this.hasAllTenantAccessScope(scope) && !this.isAllowedToHoldAllTenantAccess({jwt_payload, client_id})) {
            logWarn('Auth rejected', {
                reason: 'all_tenant_access_not_allowed',
                issuer: jwt_payload.iss,
                clientId: client_id,
                subject
            });
            done(null, false, { reason: 'all_tenant_access_not_allowed' });
            return;
        }
        const context = {};
        // recorded for the patient-scope read log only; no access decision uses them
        if (jwt_payload.iss) {
            context.issuer = jwt_payload.iss;
        }
        if (client_id) {
            context.clientId = client_id;
        }
        if (username) {
            context.username = username;
        }
        if (subject) {
            context.subject = subject;
        }
        if (isUser) {
            context.isUser = isUser;
            const missingRequiredFields = Object.values(this.requiredJWTFields).filter(
                (field) => !jwt_payload[field]
            );
            if (missingRequiredFields.length > 0) {
                logWarn('Auth rejected', {
                    reason: 'missing_required_jwt_field',
                    missingRequiredFields,
                    username,
                    subject
                });
                done(null, false, { reason: 'missing_required_jwt_field' });
                return;
            }
            context.personIdFromJwtToken = jwt_payload[this.requiredJWTFields.clientFhirPersonId];
            context.masterPersonIdFromJwtToken = jwt_payload[this.requiredJWTFields.bwellFhirPersonId];
            context.managingOrganizationId = jwt_payload[this.optionalJWTFields.managingOrganization];

            context.subject = jwt_payload['sub'];
            context.username = context.personIdFromJwtToken;
            const isAllowedUserType = this.allowedJWTUserTypes.includes(jwt_payload.user_type);
            if (isAllowedUserType) {
                context.userType = jwt_payload.user_type;
                // Initialized empty object to attach the consent policy
                context.actor = {};
                if (Array.isArray(jwt_payload.entitlements)) {
                    context.purposeOfUse = jwt_payload.entitlements;
                }
                if (jwt_payload.act) {
                    logInfo('cms-partner token also carries an act claim; act claim is not used', {
                        reason: 'cms_partner_token_with_act_claim',
                        userType: jwt_payload.user_type
                    });
                }
            }
            if (this.configManager.enableDelegatedAccessDetection && jwt_payload.act && !context.userType) {
                const result = this.processForDelegatedActor({ jwt_payload });
                if (result.failure) {
                    done(null, false, { reason: 'delegated_actor_failure' });
                    return;
                } else if (result.actor) {
                    context.actor = result.actor;
                    context.userType = AUTH_USER_TYPES.delegatedUser;

                    if (this.configManager.enableDelegatedV2ScopesOnly && !context.actor.isOrganizationActor) {
                        scope = filterToV2LetterScopes(scope);
                        if (!this.hasPatientScope(scope)) {
                            logWarn('Auth rejected', {
                                reason: 'delegated_actor_no_v2_scope',
                                username,
                                subject
                            });
                            done(null, false, { reason: 'delegated_actor_no_v2_scope' });
                            return;
                        }
                    }

                    if (Array.isArray(jwt_payload.entitlements)) {
                        if (!result.actor.isOrganizationActor) {
                            // RelatedPerson: DelegatedAccessRulesManager.getFilteringRulesAsync reads
                            // the Consent named here and checks it on each request.
                            context.actor.entitlements = jwt_payload.entitlements;
                        }
                        context.purposeOfUse = jwt_payload.entitlements;
                        // Only take the async Consent-dereference path when entitlements
                        // actually names one -- bare codes stay fully synchronous.
                        const consentReferences = jwt_payload.entitlements.filter(
                            (entitlement) => DelegatedAccessRulesManager.isConsentReference(entitlement)
                        );
                        // RelatedPerson: read only the one reference the per-request check reads (a
                        // single uuid, no authority). It refuses every other shape without a read, so
                        // login skips the read too and records the token's bare codes and its reference.
                        const isReadSkipped = consentReferences.length > 0 && !result.actor.isOrganizationActor &&
                            DelegatedAccessRulesManager.getRelatedPersonConsentReference(jwt_payload.entitlements)
                                .refusalReason !== null;
                        if (isReadSkipped) {
                            context.purposeOfUse = jwt_payload.entitlements.filter(
                                (entitlement) => !DelegatedAccessRulesManager.isConsentReference(entitlement)
                            );
                            context.actor.consentPolicy = consentReferences[0];
                        } else if (consentReferences.length > 0) {
                            let resolvedPurposeOfUse;
                            try {
                                resolvedPurposeOfUse = await this.delegatedAccessRulesManager.resolvePurposeOfEventCodesAsync({
                                    entitlements: jwt_payload.entitlements,
                                    actor: context.actor
                                });
                            } catch (error) {
                                // Organization actor whose Consent no longer grants access: 403.
                                // The reason is kept for the AuditEvent and never sent to the caller.
                                // Matched by status: ServerError resets the prototype, so
                                // `instanceof ForbiddenError` is never true.
                                if (error.statusCode === 403 && !error.isTransient) {
                                    logWarn('Auth rejected', { reason: error.reason, username, subject });
                                    done(error);
                                    return;
                                }
                                throw error;
                            }
                            // null = Consent genuinely unresolvable -> fail closed. A transient
                            // lookup error rejects instead (503 via verify()'s catch).
                            if (resolvedPurposeOfUse === null) {
                                logWarn('Auth rejected', {
                                    reason: 'delegated_actor_consent_not_found',
                                    username,
                                    subject
                                });
                                const authFailureContext = {
                                    isUser: context.isUser,
                                    subject: context.subject,
                                    personIdFromJwtToken: context.personIdFromJwtToken,
                                    userType: AUTH_USER_TYPES.delegatedUser,
                                    actor: {
                                        reference: result.actor.reference,
                                        sub: result.actor.sub,
                                        consentPolicy: context.actor.unresolvedConsentReference ?? consentReferences[0]
                                    }
                                };
                                if (result.actor.isOrganizationActor) {
                                    done(null, false, { reason: 'delegated_actor_consent_not_found', authFailureContext });
                                } else {
                                    // RelatedPerson: 403, never 401.
                                    // The reason and context are kept for the AuditEvent and never sent to the caller.
                                    done(new ForbiddenError('User does not have valid permission for delegated access', {
                                        reason: 'delegated_actor_consent_not_found',
                                        authFailureContext
                                    }));
                                }
                                return;
                            }
                            context.purposeOfUse = resolvedPurposeOfUse;
                            // Surfaced as agent.policy on the AuditEvent -- see AuditLogger.buildAgents.
                            context.actor.consentPolicy = consentReferences[0];
                        }
                    }
                }
            }
        }
        if (context.userType) {
            if (!isUser) {
                logError(`userType ${context.userType} is not valid for non-patient token`, {
                    reason: 'invalid_user_type_for_non_patient_token',
                    username: context.username,
                    userType: context.userType
                });
                done(null, false, { reason: 'invalid_user_type_for_non_patient_token' });
                return;
            }
        }
        if (isUser) {
            let callerPerson;
            try {
                callerPerson = await this.callerPersonLoader.loadAsync({personId: context.personIdFromJwtToken});
            } catch (error) {
                logError(`Error while loading the caller Person: ${error.message}`, {
                    reason: 'person_lookup_error',
                    error
                });
                error.isTransient = true;
                error.statusCode = 503;
                done(error);
                return;
            }
            if (!callerPerson) {
                logWarn('Auth rejected', {reason: 'person_not_found', subject});
                const authFailureContext = {
                    isUser,
                    subject: context.subject,
                    personIdFromJwtToken: context.personIdFromJwtToken,
                    userType: context.userType,
                    actor: context.userType ? context.actor : undefined
                };
                done(null, false, {reason: 'person_not_found', authFailureContext});
                return;
            }
        }
        logDebug(`JWT payload`, {user: '', args: {jwt_payload}});
        const effectiveUsername = context.username || username;
        done(null, {id: client_id, isUser, name: effectiveUsername, username: effectiveUsername}, {scope, context});
    }

    /**
     * Extracts properties from the JWT payload based on the provided property names.
     * @param {Object} jwt_payload
     * @param {string|string[]|undefined} propertyNames
     * @returns {string[]}
     */
    getPropertiesFromPayload({jwt_payload, propertyNames}) {
        if (propertyNames && typeof propertyNames === 'string') {
            propertyNames = propertyNames.split(',').map((s) => s.trim());
        }
        if (propertyNames && propertyNames.length > 0) {
            return propertyNames
                .map((propertyName) => {
                    if (jwt_payload[propertyName]) {
                        return Array.isArray(jwt_payload[propertyName])
                            ? jwt_payload[propertyName].join(' ')
                            : jwt_payload[propertyName];
                    }
                    return null;
                })
                .filter((property) => property !== null);
        }
        return [];
    }

    /**
     * Extracts the first property from the JWT payload based on the provided property names.
     * @param {Object} jwt_payload
     * @param {string|string[]|undefined} propertyNames
     * @returns {string|null}
     */
    getFirstPropertyFromPayload({jwt_payload, propertyNames}) {
        if (propertyNames && typeof propertyNames === 'string') {
            propertyNames = propertyNames.split(',').map((s) => s.trim());
        }
        if (propertyNames && propertyNames.length > 0) {
            for (const propertyName of propertyNames) {
                if (jwt_payload[propertyName]) {
                    return Array.isArray(jwt_payload[propertyName])
                        ? jwt_payload[propertyName].join(' ')
                        : jwt_payload[propertyName];
                }
            }
        }
        return null;
    }

    /**
     * Extracts fields from the JWT payload.
     * @param {Object} jwt_payload
     * @returns {{scope: string, isUser: boolean, username: string|undefined, subject: string|undefined, clientId: string|undefined}}
     */
    getFieldsFromToken(jwt_payload) {
        /**
         * @type {string|undefined}
         */
        let scope = jwt_payload.scope
            ? jwt_payload.scope
            : this.getPropertiesFromPayload({
                jwt_payload,
                propertyNames: this.configManager.authCustomScope
            }).join(' ');

        /**
         * @type {string[]}
         */
        const groups = this.getPropertiesFromPayload({
            jwt_payload,
            propertyNames: this.configManager.authCustomGroup
        });
        logDebug(`JWT groups`, {user: '', args: {groups}});

        if (groups.length > 0) {
            scope = scope ? scope + ' ' + groups.join(' ') : groups.join(' ');
        }

        /**
         * @type {string[]}
         */
        let scopes = scope ? scope.split(' ') : [];
        // ignore defined prefixes
        /**
         * @type {string[]}
         */
        const authRemoveScopePrefixes = this.configManager.authRemoveScopePrefixes;
        if (authRemoveScopePrefixes && authRemoveScopePrefixes.length > 0) {
            scopes = scopes.map(
                (s) => {
                    for (const prefix of authRemoveScopePrefixes) {
                        if (s.startsWith(prefix)) {
                            return s.substring(prefix.length);
                        }
                    }
                    return s;
                }
            );
            scope = scopes.join(' ');
        }

        const isUser = scopes.some((s) => s.toLowerCase().startsWith('patient/'));

        const username = jwt_payload.username
            ? jwt_payload.username
            : this.getFirstPropertyFromPayload({
                jwt_payload,
                propertyNames: this.configManager.authCustomUserName
            });

        const subject = jwt_payload.subject
            ? jwt_payload.subject
            : this.getFirstPropertyFromPayload({
                jwt_payload,
                propertyNames: this.configManager.authCustomSubject
            });

        const clientId = jwt_payload.client_id
            ? jwt_payload.client_id
            : this.getFirstPropertyFromPayload({
                jwt_payload,
                propertyNames: this.configManager.authCustomClientId
            });

        return {scope, isUser, username, subject, clientId};
    }

    /**
     * fetches the user info from the userInfo endpoint
     * @param {Object} jwt_payload
     * @param {string} token
     * @returns {Promise<UserInfo|undefined>}
     */
    async getUserInfoFromUserInfoEndpoint({ jwt_payload, token }) {
        const cacheKey = jwt_payload.iss && jwt_payload.sub && jwt_payload.cid ? `${jwt_payload.iss}-${jwt_payload.cid}-${jwt_payload.sub}` : null;
        if (cacheKey && AuthService.userInfoCache.has(cacheKey)) {
            return AuthService.userInfoCache.get(cacheKey);
        }
        const wellKnownConfig = await this.wellKnownConfigurationManager.getWellKnownConfigurationForIssuerAsync(
            jwt_payload.iss
        );
        if (wellKnownConfig && wellKnownConfig.userinfo_endpoint) {
            const userInfoResponse = await superagent
                .get(wellKnownConfig.userinfo_endpoint)
                .set({
                    Accept: 'application/json',
                    Authorization: `Bearer ${token}`
                })
                .retry(EXTERNAL_REQUEST_RETRY_COUNT)
                .timeout(this.requestTimeout);
            if (userInfoResponse && userInfoResponse.body) {
                jwt_payload = userInfoResponse.body;
                const userInfo = this.getFieldsFromToken(jwt_payload);
                if (cacheKey) {
                    AuthService.userInfoCache.set(cacheKey, userInfo);
                }
                return userInfo;
            }
        }
        return jwt_payload;
    }

    /**
     * Whether a space-separated scope string holds a patient/ scope. The match is case-insensitive
     * and the string is split on a single space, the same rule getFieldsFromToken uses for isUser.
     * @param {string} scope
     * @returns {boolean}
     */
    hasPatientScope(scope) {
        return scope.split(' ').some((token) => token.toLowerCase().startsWith('patient/'));
    }

    /**
     * Whether a space-separated scope string holds an all-tenant access scope (`access/*.<cruds>`).
     * Tenant-scoped access codes such as `access/client.*` are not all-tenant. This must flag at least
     * every scope that ScopesManager.getAccessCodesFromScopes turns into the '*' code (it may flag a
     * malformed `access/*.<junk>` too, which fails closed); a unit test pins the two together.
     * @param {string} scope
     * @returns {boolean}
     */
    hasAllTenantAccessScope(scope) {
        return scope.split(' ').some((token) => token.startsWith(ALL_TENANT_ACCESS_SCOPE_PREFIX));
    }

    /**
     * Whether the token may hold an all-tenant access scope. Always true while the restriction is
     * off; otherwise the token's issuer or client id must be on the allowlist.
     * @param {Object} jwt_payload
     * @param {string|undefined} client_id
     * @returns {boolean}
     */
    isAllowedToHoldAllTenantAccess({jwt_payload, client_id}) {
        if (this.allTenantAccessAllowedIssuers.length === 0 && this.allTenantAccessAllowedClients.length === 0) {
            return true;
        }
        return this.allTenantAccessAllowedIssuers.includes(jwt_payload.iss) ||
            this.allTenantAccessAllowedClients.includes(`${jwt_payload.iss}|${client_id}`);
    }

    /**
     * Extracts delegated actor information from the JWT act claim.
     * @param {Object} params
     * @param {Object} params.jwt_payload
     * @returns {{actor: import('../utils/fhirRequestInfo').JwtActor|null, failure: boolean}} Response object containing the actor information and failure status
     */
    processForDelegatedActor({ jwt_payload }) {
        const act = jwt_payload.act;
        const response = {
            actor: null,
            failure: false
        };
        // TODO: handle string act claims (future format)
        if (typeof act === 'string') {
            logInfo('Skipping act claim: string format not yet supported', { act });
            return response;
        }

        let isValidInput = true;
        const actorResourceType = typeof act[this.requiredActorFields.reference] === 'string'
            ? ReferenceParser.parseReference(act[this.requiredActorFields.reference]).resourceType
            : undefined;
        // validate reference: human delegate (RelatedPerson) or client (Organization)
        isValidInput &&= DELEGATED_ACCESS.ALLOWED_ACTOR_RESOURCE_TYPES.includes(actorResourceType);
        // validate sub
        isValidInput &&= typeof act[this.requiredActorFields.sub] === 'string';

        if (!isValidInput) {
            logInfo('Invalid act claim: missing or invalid reference field or sub field', {
                reason: 'delegated_actor_failure',
                act
            });
            response.failure = true;
            return response;
        }

        response.actor = {
            reference: act[this.requiredActorFields.reference],
            sub: act[this.requiredActorFields.sub],
            isOrganizationActor: actorResourceType === 'Organization'
        };
        return response;
    }

    /**
     * extracts the client_id and scope from the decoded token
     * @typedef {object} verifyParams
     * @property {import('http').IncomingMessage} request
     * @property {Object} jwt_payload
     * @property {string} token
     * @property {import("passport-jwt").VerifiedCallback} done
     *
     * @param {verifyParams} params
     * @return {void}
     */
    verify({request, jwt_payload, token, done}) {
        if (jwt_payload) {
            request.jwtPayload = jwt_payload;
            // Signature verification only proves the token was signed by a trusted key. When an
            // issuer allowlist is configured, also require the token's iss to be on it.
            if (this.issuerWhitelist.length > 0 && !this.issuerWhitelist.includes(jwt_payload.iss)) {
                logInfo('Issuer is not allowed', {
                    reason: 'issuer_not_allowed',
                    issuer: jwt_payload.iss,
                    userClaim: jwt_payload.sub
                });
                return done(null, false, { reason: 'issuer_not_allowed' });
            }
            if (this.audienceBlacklist.length > 0) {
                const tokenAudiences = Array.isArray(jwt_payload.aud) ? jwt_payload.aud : [jwt_payload.aud];
                if (tokenAudiences.some((aud) => this.audienceBlacklist.includes(aud))) {
                    logInfo(`Audience ${jwt_payload.aud} is denied`, {
                        reason: 'audience_denied',
                        userClaim: jwt_payload.sub
                    });
                    return done(null, false, { reason: 'audience_denied' });
                }
            }
            if (this.audienceWhitelist.length > 0) {
                const tokenAudiences = Array.isArray(jwt_payload.aud) ? jwt_payload.aud : [jwt_payload.aud];
                if (!tokenAudiences.some((aud) => this.audienceWhitelist.includes(aud))) {
                    logInfo(`Audience ${jwt_payload.aud} is not allowed`, {
                        reason: 'audience_not_allowed',
                        userClaim: jwt_payload.sub
                    });
                    return done(null, false, { reason: 'audience_not_allowed' });
                }
            }
            if (this.cidCheckIssuer && jwt_payload.iss === this.cidCheckIssuer) {
                if (!this.cidCheckClientIds.includes(jwt_payload.cid)) {
                    logInfo(`Client ID ${jwt_payload.cid} is not allowed from issuer ${jwt_payload.iss}`, {
                        reason: 'client_id_not_allowed_for_issuer',
                        userClaim: jwt_payload.sub
                    });
                    return done(null, false, { reason: 'client_id_not_allowed_for_issuer' });
                }
            }

            let {scope, isUser, username, subject, clientId} = this.getFieldsFromToken(jwt_payload);

            // if there are no scopes try to get the userInfo from userInfo endpoint
            if (!scope && jwt_payload.iss) {
                this.getUserInfoFromUserInfoEndpoint(
                    {jwt_payload, token}
                ).then((userInfo) => {
                    if (userInfo) {
                        const {
                            scope: scope1,
                            isUser: isUser1,
                            username: username1,
                            subject: subject1,
                            clientId: clientId1
                        } = userInfo;
                        return this.processUserInfo({
                            username: username1 || username,
                            subject: subject1 || subject,
                            isUser: isUser1 || isUser,
                            jwt_payload,
                            done,
                            client_id: clientId1 || clientId,
                            scope: scope1 || scope
                        });
                    } else {
                        return this.processUserInfo({
                            username: username,
                            subject: subject,
                            isUser,
                            jwt_payload,
                            done,
                            client_id: clientId,
                            scope
                        });
                    }

                }).catch((error) => {
                    logError(`Error while fetching user info: ${error.message}`, {
                        reason: 'userinfo_endpoint_error',
                        error: error
                    });
                    // A failure to reach the userinfo endpoint is an infrastructure
                    // problem, not proof the token is invalid. Pass it through passport's
                    // done(err) signature (-> self.error() -> real error, not a fail())
                    // so it surfaces as a 503, not a 401.
                    error.isTransient = true;
                    if (!error.statusCode) {
                        error.statusCode = 503;
                    }
                    done(error);
                });
            } else {
                logDebug(`JWT result`, {
                    user: '', args: {
                        result: {
                            username: username,
                            subject: subject,
                            isUser,
                            jwt_payload,
                            done,
                            client_id: clientId,
                            scope
                        }
                    }
                });
                this.processUserInfo({
                    username: username,
                    subject: subject,
                    isUser,
                    jwt_payload,
                    done,
                    client_id: clientId,
                    scope
                }).catch((error) => {
                    // processUserInfo is async now (may await a Consent lookup) -- catch here
                    // too, so a rejection doesn't become an unhandled rejection.
                    logError(`Error while processing user info: ${error.message}`, {
                        reason: 'process_user_info_error',
                        error
                    });
                    done(error);
                });
            }
        } else {
            logWarn('Auth rejected', { reason: 'missing_jwt_payload' });
            done(null, false, { reason: 'missing_jwt_payload' });
        }
    }

}

module.exports = {
    AuthService
};
