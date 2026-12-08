const { assertTypeEquals, assertIsValid } = require('./assertType');
const { ConfigManager } = require('./configManager');
const { DatabaseQueryFactory } = require('../dataLayer/databaseQueryFactory');
const { CustomTracer } = require('./customTracer');
const { MongoQuerySimplifier } = require('./mongoQuerySimplifier');
const { RethrownError } = require('./rethrownError');
const {
    SearchFilterFromReference
} = require('../operations/query/filters/searchFilterFromReference');
const { ReferenceParser } = require('./referenceParser');
const { QueryItem } = require('../operations/graph/queryItem');
const { ForbiddenError } = require('./httpErrors');
const {
    CONSENT_OF_LINKED_PERSON_INDEX,
    PERSON_PROXY_PREFIX,
    SENSITIVE_CATEGORY,
    CONSENT_CATEGORY,
    DELEGATED_ACCESS
} = require('../constants');
const { dateQueryBuilder } = require('./querybuilder.util');
const { isUuid, generateUUIDv5 } = require('./uid.util');
const { logWarn } = require('../operations/common/logging');
const { SecurityTagSystem } = require('./securityTagSystem');
const { CRUDS_LETTERS } = require('../operations/security/smartScopeParser');
const { allowDecision, refuseDecision, DELEGATED_ACCESS_REASON } = require('./delegatedAccessDecision');

/**
 * @typedef DelegatedAccessFilteringRules
 * @property {string} consentId - ID of the consent resource
 * @property {string} consentVersion - Version of the consent resource
 * @property {string | null} provisionPeriodStart - Start date of the provision period
 * @property {string | null} provisionPeriodEnd - End date of the provision period
 * @property {string[]} deniedSensitiveCategories - List of sensitive categories denied
 * @property {string[]} [permittedSensitiveCategories] - List of sensitive categories permitted.
 *  Only set when enableDelegatedConsentResourcePermissions is on.
 * @property {Map<string, string[]>} [resourcePermissions] - CRUDS letters the Consent permits,
 *  by resource type. A resource type without an entry is not permitted. Only set when
 *  enableDelegatedConsentResourcePermissions is on.
 */

/**
 * Wraps a single value in an array and turns a missing value into an empty array.
 * @param {*} value
 * @return {Array}
 */
function asArray(value) {
    if (Array.isArray(value)) {
        return value;
    }
    return value ? [value] : [];
}

/**
 * Returns the codes of the codings that belong to a code system. The system is matched
 * case-insensitively and codings without a code are skipped.
 * @param {Object} params
 * @param {Object[]} params.codings
 * @param {string} params.system
 * @return {string[]}
 */
function codesOfSystem({ codings, system }) {
    const lowerSystem = system.toLowerCase();
    return codings
        .filter((coding) => coding?.code && coding.system?.toLowerCase() === lowerSystem)
        .map((coding) => coding.code);
}

/**
 * Returns the sensitive category codes of the nested provisions of one type (permit or deny).
 * @param {Object} params
 * @param {Object[]} params.nestedProvisions
 * @param {'permit' | 'deny'} params.type
 * @return {string[]}
 */
function sensitiveCategoryCodes({ nestedProvisions, type }) {
    return nestedProvisions
        .filter((nestedProvision) => nestedProvision?.type === type)
        .flatMap((nestedProvision) =>
            codesOfSystem({
                codings: asArray(nestedProvision.securityLabel),
                system: SENSITIVE_CATEGORY.SYSTEM
            })
        );
}

/**
 * Defines a property that is left out of enumeration, so the rules do not show up in logs.
 * @param {Object} target
 * @param {string} name
 * @param {*} value
 */
function defineHiddenProperty(target, name, value) {
    Object.defineProperty(target, name, { value, enumerable: false });
}

/**
 * Returns the CRUDS letters an access request stands for. The legacy 'read' is r and s, the legacy
 * 'write' is c and u, and anything else is read as a string of letters, one per character.
 * @param {string} accessRequested a CRUDS letter, an in-order letter combination, 'read' or 'write'
 * @return {string[]}
 */
function requestedLetters(accessRequested) {
    if (accessRequested === 'read') {
        return ['r', 's'];
    }
    if (accessRequested === 'write') {
        return ['c', 'u'];
    }
    return String(accessRequested || '').split('');
}

/**
 * Manager for handling filtering rules for delegated actors
 */
class DelegatedAccessRulesManager {
    /**
     * @param {Object} params
     * @param {ConfigManager} params.configManager
     * @param {DatabaseQueryFactory} params.databaseQueryFactory
     * @param {CustomTracer} params.customTracer
     */
    constructor({ configManager, databaseQueryFactory, customTracer }) {
        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);

        /**
         * @type {DatabaseQueryFactory}
         */
        this.databaseQueryFactory = databaseQueryFactory;
        assertTypeEquals(databaseQueryFactory, DatabaseQueryFactory);

        /**
         * @type {CustomTracer}
         */
        this.customTracer = customTracer;
        assertTypeEquals(customTracer, CustomTracer);
    }

    /**
     * Returns the filtering rules for a delegated actor.
     * filteringRules as null represents no consent found.
     *
     * @param {Object} params
     * @param {string} params.base_version
     * @param {import('./fhirRequestInfo').JwtActor} params.actor
     * @param {string} params.personIdFromJwtToken
     * @param {boolean} params._debug
     *
     * @return {Promise<{
     *  filteringRules: DelegatedAccessFilteringRules | null,
     *  actorConsentQueries: QueryItem[],
     *  actorConsentQueryOptions: import('mongodb').FindOptions<import('mongodb').DefaultSchema>[]
     * }>}
     */
    async getFilteringRulesAsync({
        actor,
        personIdFromJwtToken,
        base_version = '4_0_0',
        _debug = false
    }) {
        assertIsValid(actor, 'Actor must be provided to get filtering rules');
        assertIsValid(personIdFromJwtToken, 'personIdFromJwtToken must be provided to get filtering rules');

        // Cache filtering rules on the actor object (request-scoped, same instance throughout).
        // If _debug is enabled, force a fresh DB fetch (no cache read).
        if (!_debug && actor._filteringRules !== undefined) {
            return {
                filteringRules: actor._filteringRules,
                actorConsentQueries: [],
                actorConsentQueryOptions: []
            };
        }

        const actorReference = actor.reference;

        // An Organization actor's Consent is org-level (no `patient` field), so it can never
        // match the query below. Skip the lookup and trust the upstream mint-time check.
        if (actor.isOrganizationActor === true) {
            const filteringRules = {
                consentId: null,
                consentVersion: null,
                provisionPeriodStart: null,
                provisionPeriodEnd: null
            };
            Object.defineProperty(filteringRules, 'deniedSensitiveCategories', {
                value: [],
                enumerable: false
            });
            actor._filteringRules = filteringRules;
            return {
                filteringRules,
                actorConsentQueries: [],
                actorConsentQueryOptions: []
            };
        }

        const filteringRulesObj = await this.customTracer.trace({
            name: 'DelegatedAccessRulesManager.getFilteringRulesAsync',
            func: async () => {
                // Fetch Consent resources from database
                const { consentResources, queryItem, options } =
                    await this.fetchConsentResourcesAsync({
                        personIdFromJwtToken,
                        actorReference,
                        base_version,
                        _debug
                    });

                // No consent found - deny access
                if (consentResources.length === 0) {
                    return {
                        filteringRules: null,
                        actorConsentQueries: [queryItem],
                        actorConsentQueryOptions: [options]
                    };
                }

                // Multiple consents found - ambiguous, deny access for safety
                if (consentResources.length > 1) {
                    throw new ForbiddenError(
                        `ambiguous permissions found for the actor ${actorReference}`
                    );
                }

                // Parse the single consent resource to extract filtering rules
                const consent = consentResources[0];
                const filteringRules = this.parseConsentFilteringRules({ consent });
                return {
                    filteringRules,
                    actorConsentQueries: [queryItem],
                    actorConsentQueryOptions: [options]
                };
            }
        });

        actor._filteringRules = filteringRulesObj.filteringRules;

        return filteringRulesObj;
    }



    /**
     * Parses a Consent resource to extract filtering rules
     * @param {Object} params
     * @param {Object} params.consent - The Consent resource
     * @returns {DelegatedAccessFilteringRules}
     */
    parseConsentFilteringRules({ consent }) {
        const nestedProvisions = Array.isArray(consent.provision?.provision)
            ? consent.provision.provision
            : [];

        const rules = {
            consentId: consent._uuid,
            consentVersion: consent.meta?.versionId,
            provisionPeriodStart: consent.provision?.period?.start,
            provisionPeriodEnd: consent.provision?.period?.end
        };
        defineHiddenProperty(
            rules,
            'deniedSensitiveCategories',
            sensitiveCategoryCodes({ nestedProvisions, type: 'deny' })
        );
        if (this.configManager.enableDelegatedConsentResourcePermissions) {
            defineHiddenProperty(
                rules,
                'permittedSensitiveCategories',
                sensitiveCategoryCodes({ nestedProvisions, type: 'permit' })
            );
            defineHiddenProperty(
                rules,
                'resourcePermissions',
                this.parseResourcePermissions({ nestedProvisions })
            );
        }
        return rules;
    }

    /**
     * Decides whether the Consent's letters for a resource type contain every letter requested.
     * A resource type without an entry, a missing letter, or rules without resourcePermissions
     * (extraction is off) all refuse, so the check fails closed.
     * @param {Object} params
     * @param {DelegatedAccessFilteringRules|null} params.filteringRules
     * @param {string} params.resourceType
     * @param {string} params.accessRequested a CRUDS letter, an in-order letter combination,
     *  'read' (r and s) or 'write' (c and u)
     * @return {{allowed: boolean, reason: string|null}}
     */
    decideResourceAccess({ filteringRules, resourceType, accessRequested }) {
        const permissions = filteringRules?.resourcePermissions;
        const permitted = permissions instanceof Map ? permissions.get(resourceType) : undefined;
        const letters = requestedLetters(accessRequested);
        if (!permitted || letters.length === 0 || !letters.every((letter) => permitted.includes(letter))) {
            return refuseDecision(DELEGATED_ACCESS_REASON.RESOURCE_TYPE_NOT_PERMITTED);
        }
        return allowDecision();
    }

    /**
     * Returns whether the resource is a Consent of the data-sharing access category: a category
     * coding whose system is the consent-category system and whose code is one of the configured
     * data-sharing access codes. This is the Consent that grants a delegate its permissions, the
     * same definition the Consent lookup uses. Anything else, including a malformed resource,
     * is not.
     * @param {Object|null|undefined} resource
     * @return {boolean}
     */
    isDataSharingAccessConsent(resource) {
        if (resource?.resourceType !== 'Consent' || !Array.isArray(resource.category)) {
            return false;
        }
        const codes = this.configManager.dataSharingAccessCodes;
        return resource.category.some(
            (category) =>
                Array.isArray(category?.coding) &&
                category.coding.some(
                    (coding) =>
                        coding?.system === CONSENT_CATEGORY.DATA_SHARING_ACCESS.SYSTEM &&
                        codes.includes(coding.code)
                )
        );
    }

    /**
     * Decides whether a delegate may write onto a stored resource, from the sensitivity labels it
     * carries. The labels are the codes of its `meta.security` entries in the sensitivity-category
     * system. No label allows. For each label in turn, `unclassified` refuses with
     * `unclassified_stored`, a label the Consent denies refuses with `sensitive_label_denied`, and
     * a label the Consent does not permit (a missing permitted list counts as empty) refuses with
     * `sensitive_label_not_permitted`. The first refusing label decides. The resource type does
     * not matter: on a type that is not tagged `unclassified` on write the update keeps the stored
     * labels.
     * @param {Object} params
     * @param {DelegatedAccessFilteringRules} params.filteringRules
     * @param {Object} params.storedResource
     * @return {{allowed: boolean, reason: string|null}}
     */
    decideStoredLabels({ filteringRules, storedResource }) {
        const security = storedResource?.meta?.security;
        const labels = Array.isArray(security)
            ? security
                .filter(
                    (entry) =>
                        typeof entry?.system === 'string' &&
                        entry.system.toLowerCase() === SENSITIVE_CATEGORY.SYSTEM.toLowerCase() &&
                        typeof entry.code === 'string'
                )
                .map((entry) => entry.code)
            : [];
        const denied = filteringRules?.deniedSensitiveCategories ?? [];
        const permitted = filteringRules?.permittedSensitiveCategories ?? [];
        for (const label of labels) {
            if (label === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE) {
                return refuseDecision(DELEGATED_ACCESS_REASON.UNCLASSIFIED_STORED);
            }
            if (denied.includes(label)) {
                return refuseDecision(DELEGATED_ACCESS_REASON.SENSITIVE_LABEL_DENIED);
            }
            if (!permitted.includes(label)) {
                return refuseDecision(DELEGATED_ACCESS_REASON.SENSITIVE_LABEL_NOT_PERMITTED);
            }
        }
        return allowDecision();
    }

    /**
     * Reads the per-resource entries of a Consent: permit provisions whose `class` names a
     * resource type and whose `action` lists CRUDS permission letters. Entries that name the
     * same resource type are combined. Anything that is not a permit entry, a resource type of
     * the FHIR resource-types system or a letter of the permission system is ignored.
     * @param {Object} params
     * @param {Object[]} params.nestedProvisions - the `provision.provision` entries
     * @returns {Map<string, string[]>} CRUDS letters in c, r, u, d, s order by resource type
     */
    parseResourcePermissions({ nestedProvisions }) {
        /**
         * @type {Map<string, Set<string>>}
         */
        const lettersByResourceType = new Map();
        for (const nestedProvision of nestedProvisions) {
            if (nestedProvision?.type !== 'permit') {
                continue;
            }
            const letters = codesOfSystem({
                codings: asArray(nestedProvision.action).flatMap((action) => asArray(action?.coding)),
                system: DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS.PERMISSION_SYSTEM
            });
            const resourceTypes = codesOfSystem({
                codings: asArray(nestedProvision.class),
                system: DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS.RESOURCE_TYPE_SYSTEM
            });
            for (const resourceType of resourceTypes) {
                const permitted = lettersByResourceType.get(resourceType) ?? new Set();
                letters.forEach((letter) => permitted.add(letter));
                lettersByResourceType.set(resourceType, permitted);
            }
        }
        return new Map(
            [...lettersByResourceType]
                .map(([resourceType, permitted]) => [
                    resourceType,
                    CRUDS_LETTERS.filter((letter) => permitted.has(letter))
                ])
                .filter(([, letters]) => letters.length > 0)
        );
    }

    /**
     * Fetches active Consent resources for the delegated actor
     * @param {Object} params
     * @param {string} params.personIdFromJwtToken
     * @param {string} params.actorReference
     * @param {string} params.base_version
     * @param {boolean} params._debug
     * @returns {Promise<{
     *  consentResources: Object[],
     *  queryItem: QueryItem,
     *  options: import('mongodb').FindOptions<import('mongodb').DefaultSchema>
     * }>}
     */
    async fetchConsentResourcesAsync({
        personIdFromJwtToken,
        actorReference,
        base_version,
        _debug = false
    }) {
        try {
            // Build patient reference filter
            const patientReferenceFilter = SearchFilterFromReference.buildFilter(
                [{ id: `${PERSON_PROXY_PREFIX}${personIdFromJwtToken}`, resourceType: 'Patient' }],
                'patient'
            );

            // Parse actor reference and build actor reference filter
            const {
                id: actorId,
                resourceType: actorResourceType,
                sourceAssigningAuthority: actorSourceAssigningAuthority
            } = ReferenceParser.parseReference(actorReference);

            assertIsValid(actorId, 'Actor reference must have an ID');
            assertIsValid(actorResourceType, 'Actor reference must have a resource type');
            const actorReferenceFilter = SearchFilterFromReference.buildFilter(
                [
                    {
                        id: actorId,
                        resourceType: actorResourceType,
                        sourceAssigningAuthority: actorSourceAssigningAuthority
                    }
                ],
                'provision.actor.reference'
            );

            const currDate = new Date().toISOString();
            /**
             * @type {import('mongodb').Document}
             */
            const query = {
                $and: [
                    // Consent must be active
                    { status: 'active' },
                    { $or: patientReferenceFilter },
                    { $or: actorReferenceFilter },
                    // Provision type must be permit
                    { 'provision.type': 'permit' },
                    {
                        'category.coding': {
                            $elemMatch: {
                                system: CONSENT_CATEGORY.DATA_SHARING_ACCESS.SYSTEM,
                                code: { $in: this.configManager.dataSharingAccessCodes }
                            }
                        }
                    },
                    // At least one of start or end must exist (FHIR period requires at least one)
                    {
                        $or: [
                            { 'provision.period.start': { $exists: true } },
                            { 'provision.period.end': { $exists: true } }
                        ]
                    },
                    // Period start must not be in the future OR not exist
                    {
                        $or: [
                            {
                                'provision.period.start': dateQueryBuilder({
                                    date: `le${currDate}`,
                                    type: 'dateTime'
                                })
                            },
                            { 'provision.period.start': { $exists: false } }
                        ]
                    },
                    // Period end must be in the future OR not exist
                    {
                        $or: [
                            {
                                'provision.period.end': dateQueryBuilder({
                                    date: `ge${currDate}`,
                                    type: 'dateTime'
                                })
                            },
                            { 'provision.period.end': { $exists: false } }
                        ]
                    }
                ]
            };

            const options = {
                projection: { _id: 0 }
            };

            // Simplify and optimize the query
            const simplifiedQuery = MongoQuerySimplifier.simplifyFilter({ filter: query });

            const databaseQueryManager = this.databaseQueryFactory.createQuery({
                resourceType: 'Consent',
                base_version
            });

            const cursor = await databaseQueryManager.findAsync({
                query: simplifiedQuery,
                options
            });

            // Set MongoDB timeout
            const maxMongoTimeMS = this.configManager.mongoTimeout;
            cursor.maxTimeMS({ milliSecs: maxMongoTimeMS });
            // can use custom index of status and patient id
            cursor.hint({
                indexHint: CONSENT_OF_LINKED_PERSON_INDEX
            });

            const collectionName = cursor.getCollection();

            /**
             * @type {import('mongodb').Document[]}
             */
            const explanations = _debug ? await cursor.explainAsync() : [];

            const consentResources = await cursor.toArrayAsync();

            const queryItem = new QueryItem({
                query: simplifiedQuery,
                resourceType: 'Consent',
                collectionName,
                explanations
            });

            return {
                consentResources,
                queryItem,
                options
            };
        } catch (error) {
            throw new RethrownError({
                message: `Error while fetching Consent resources for delegated actor: ${error.message}`,
                error,
                source: 'DelegatedAccessRulesManager.fetchConsentResourcesAsync',
                args: {
                    personIdFromJwtToken,
                    actorReference
                }
            });
        }
    }

    /**
     * Checks if a valid consent exists for the delegated actor
     * It also sets the consentPolicy on the actor if valid consent is found,
     * which can be used later in the request processing pipeline
     * @param {import('./fhirRequestInfo').JwtActor} actor
     * @param {string} personIdFromJwtToken
     * @param {string} [base_version] the FHIR version of the resource being requested;
     *  falls back to getFilteringRulesAsync's default when not supplied by the caller
     * @returns {Promise<boolean>}
     */
    async hasValidConsentAsync({ actor, personIdFromJwtToken, base_version }) {
        const result = await this.getFilteringRulesAsync({
            actor,
            personIdFromJwtToken,
            base_version
        });
        const filteringRules = result.filteringRules;
        if (!filteringRules) {
            return false;
        }
        const { consentId, consentVersion } = filteringRules;
        // Only set when there's a real per-person Consent (Organization actors have none).
        if (consentId) {
            actor.consentPolicy = consentVersion
                ? `Consent/${consentId}?version=${consentVersion}`
                : `Consent/${consentId}`;
        }
        return true;
    }

    /**
     * Resolves `purposeOfEvent.coding.code` from a JWT `entitlements` claim: a bare
     * v3-ActReason code passes through unchanged; a `Consent/<id>` reference is dereferenced
     * into the Consent's `provision.purpose` codes.
     *
     * Returns `null` if a Consent reference can't be resolved (not found/ambiguous) -- callers
     * treat that as an auth failure. Rejects instead of returning `null` on a transient lookup
     * error (see resolveEntitlementConsentAsync); callers must let that propagate.
     *
     * When `actor` is an Organization actor and a Consent is resolved, sets `actor.allowedConnectionTypes` to the
     * union of the Consents' `connectionType` securityLabel codes. It is `[]` (no data) when no
     * Consent lists a connection type or any label is malformed.
     *
     * @param {Object} params
     * @param {string[]|null} [params.entitlements]
     * @param {string} [params.base_version]
     * @param {import('./fhirRequestInfo').JwtActor} [params.actor]
     * @return {Promise<string[]|null>}
     */
    async resolvePurposeOfEventCodesAsync({ entitlements, base_version = '4_0_0', actor }) {
        if (!Array.isArray(entitlements) || entitlements.length === 0) {
            return entitlements ?? null;
        }

        const resolvedCodes = [];
        /** @type {Set<string>|undefined} */
        let allowedConnectionTypes;
        let hasMalformedConnectionType = false;
        for (const entitlement of entitlements) {
            const { resourceType } = ReferenceParser.parseReference(entitlement);
            if (resourceType === 'Consent') {
                const resolved = await this.resolveEntitlementConsentAsync({
                    consentReference: entitlement,
                    base_version
                });
                if (resolved === null) {
                    return null;
                }
                resolvedCodes.push(...resolved.purposeCodes);
                allowedConnectionTypes ??= new Set();
                if (resolved.connectionTypes) {
                    resolved.connectionTypes.codes.forEach(code => allowedConnectionTypes.add(code));
                    hasMalformedConnectionType ||= resolved.connectionTypes.malformed;
                }
            } else {
                // Legacy shape: a bare v3-ActReason code, passed through unchanged.
                resolvedCodes.push(entitlement);
            }
        }
        // Connection-type restriction applies to Organization actors only.
        if (actor?.isOrganizationActor === true && allowedConnectionTypes) {
            actor.allowedConnectionTypes = hasMalformedConnectionType ? [] : [...allowedConnectionTypes];
        }
        return resolvedCodes;
    }

    /**
     * Extracts `provision.securityLabel` codings with the connectionType system.
     * `null` = the Consent doesn't restrict connection types. `malformed` = at least one
     * connectionType label has no usable code.
     *
     * @param {Object} params
     * @param {Object} params.consent
     * @return {{ codes: string[], malformed: boolean } | null}
     */
    parseConnectionTypeLabels({ consent }) {
        const securityLabel = consent.provision?.securityLabel;
        if (!securityLabel) {
            return null;
        }
        const labels = Array.isArray(securityLabel) ? securityLabel : [securityLabel];
        const connectionTypeSystem = SecurityTagSystem.connectionType.toLowerCase();
        const connectionTypeLabels = labels.filter(
            label => typeof label?.system === 'string' && label.system.toLowerCase() === connectionTypeSystem
        );
        if (connectionTypeLabels.length === 0) {
            return null;
        }
        const codes = connectionTypeLabels
            .map(label => label.code)
            .filter(code => typeof code === 'string' && code.length > 0);
        const malformed = codes.length !== connectionTypeLabels.length;
        if (malformed) {
            logWarn('Consent connectionType securityLabel is malformed; denying connection-typed access', {
                source: 'DelegatedAccessRulesManager.parseConnectionTypeLabels',
                args: { consentId: consent._uuid }
            });
        }
        return { codes, malformed };
    }

    /**
     * Dereferences a `Consent/<id>` reference and returns its `provision.purpose` codes and
     * `connectionType` securityLabels.
     *
     * `null` = can't resolve (not found, or ambiguous bare-id match) -- distinct from empty
     * `purposeCodes` (found, no purpose codes). Rethrows transient lookup errors (isTransient/503
     * convention) instead of conflating them with "not found".
     *
     * @param {Object} params
     * @param {string} params.consentReference
     * @param {string} params.base_version
     * @return {Promise<{ purposeCodes: string[], connectionTypes: { codes: string[], malformed: boolean } | null } | null>}
     */
    async resolveEntitlementConsentAsync({ consentReference, base_version }) {
        try {
            return await this.customTracer.trace({
                name: 'DelegatedAccessRulesManager.resolveEntitlementConsentAsync',
                func: async () => {
                    const { id, sourceAssigningAuthority } = ReferenceParser.parseReference(consentReference);
                    if (!id) {
                        return null;
                    }

                    let query;
                    if (isUuid(id)) {
                        query = { _uuid: id };
                    } else if (sourceAssigningAuthority) {
                        query = { _uuid: generateUUIDv5(`${id}|${sourceAssigningAuthority}`) };
                    } else {
                        query = { _sourceId: id };
                    }

                    const databaseQueryManager = this.databaseQueryFactory.createQuery({
                        resourceType: 'Consent',
                        base_version
                    });
                    const cursor = await databaseQueryManager.findAsync({ query });
                    cursor.maxTimeMS({ milliSecs: this.configManager.mongoTimeout });
                    const consents = await cursor.toArrayAsync();

                    if (consents.length === 0) {
                        logWarn(`Consent referenced by entitlements could not be resolved: ${consentReference}`, {
                            source: 'DelegatedAccessRulesManager.resolveEntitlementConsentAsync'
                        });
                        return null;
                    }

                    // Bare, authority-less id is ambiguous across tenants -- never substitute an
                    // arbitrary match's purpose codes; fail closed like getFilteringRulesAsync does.
                    if (consents.length > 1) {
                        logWarn(`Consent referenced by entitlements is ambiguous (${consents.length} matches): ${consentReference}`, {
                            source: 'DelegatedAccessRulesManager.resolveEntitlementConsentAsync'
                        });
                        return null;
                    }

                    const [consent] = consents;
                    const purposeCodings = consent.provision?.purpose;
                    return {
                        purposeCodes: Array.isArray(purposeCodings)
                            ? purposeCodings.map(coding => coding?.code).filter(Boolean)
                            : [],
                        connectionTypes: this.parseConnectionTypeLabels({ consent })
                    };
                }
            });
        } catch (error) {
            logWarn(`Error resolving Consent referenced by entitlements: ${consentReference}`, {
                source: 'DelegatedAccessRulesManager.resolveEntitlementConsentAsync',
                error
            });
            error.isTransient = true;
            if (!error.statusCode) {
                error.statusCode = 503;
            }
            throw error;
        }
    }
}

module.exports = {
    DelegatedAccessRulesManager,
    requestedLetters
};
