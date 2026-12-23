const { assertTypeEquals, assertIsValid } = require('./assertType');
const { ConfigManager } = require('./configManager');
const { DatabaseQueryFactory } = require('../dataLayer/databaseQueryFactory');
const { CustomTracer } = require('./customTracer');
const { ReferenceParser } = require('./referenceParser');
const { QueryItem } = require('../operations/graph/queryItem');
const {
    PERSON_PROXY_PREFIX,
    SENSITIVE_CATEGORY,
    CONSENT_CATEGORY,
    DELEGATED_ACCESS
} = require('../constants');
const { isUuid, generateUUIDv5 } = require('./uid.util');
const { logWarn, logError } = require('../operations/common/logging');
const { SecurityTagSystem } = require('./securityTagSystem');
const { CRUDS_LETTERS } = require('../operations/security/smartScopeParser');
const { allowDecision, refuseDecision, DELEGATED_ACCESS_REASON } = require('./delegatedAccessDecision');
const { ForbiddenError } = require('./httpErrors');
const {
    parseWriteFilter,
    mergeWriteFilterParses,
    DELEGATED_WRITE_FILTER_STATUS,
    DELEGATED_WRITE_FILTER_INVALID_REASON
} = require('./delegatedWriteFilterParser');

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
 * @property {Map<string, Map<string, import('./delegatedWriteFilterParser').DelegatedWriteFilter>>} [writeFilters] -
 *  the usable patient filter of a write letter (c or u), by resource type and letter. A letter
 *  without an entry is not filtered. Only set when enableDelegatedConsentResourcePermissions is on.
 */

/**
 * Why a delegated Consent was refused. Logged as `reason`; the response stays a plain 403.
 */
const DELEGATED_CONSENT_REFUSAL_REASON = Object.freeze({
    CONSENT_REFERENCE_MISSING: 'consent_reference_missing',
    CONSENT_REFERENCE_MULTIPLE: 'consent_reference_multiple',
    CONSENT_ID_NOT_UUID: 'consent_id_not_uuid',
    CONSENT_ID_HAS_AUTHORITY: 'consent_id_has_authority',
    CONSENT_NOT_FOUND: 'consent_not_found',
    CONSENT_AMBIGUOUS: 'consent_ambiguous',
    CONSENT_NOT_ACTIVE: 'consent_not_active',
    PROVISION_NOT_PERMIT: 'provision_not_permit',
    CATEGORY_NOT_ALLOWED: 'category_not_allowed',
    PERIOD_MISSING: 'period_missing',
    PERIOD_INVALID: 'period_invalid',
    PERIOD_NOT_STARTED: 'period_not_started',
    PERIOD_ENDED: 'period_ended',
    GRANTOR_MISMATCH: 'grantor_mismatch',
    ACTOR_MISMATCH: 'actor_mismatch'
});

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

const CREATE_LETTER = 'c';
const UPDATE_LETTER = 'u';
const DELETE_LETTER = 'd';
const WRITE_FILTER_LETTERS = Object.freeze([CREATE_LETTER, UPDATE_LETTER]);

/**
 * Whether a CRUDS letter is one a delegate's write can ask for, and so one a patient filter
 * applies to. A delegate never deletes, so the delete letter is not one of them.
 * @param {string} letter
 * @return {boolean}
 */
function isWriteLetter(letter) {
    return WRITE_FILTER_LETTERS.includes(letter);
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
     * Whether a JWT `entitlements` entry is a `Consent/<id>` reference. A non-string entry is not.
     * @param {*} entitlement
     * @return {boolean}
     */
    static isConsentReference(entitlement) {
        return typeof entitlement === 'string' &&
            ReferenceParser.parseReference(entitlement).resourceType === 'Consent';
    }

    /**
     * The Consent a RelatedPerson token names: `entitlements` must hold exactly one
     * `Consent/<uuid>` entry, with no authority. Anything else is refused without a read.
     * @param {*} entitlements
     * @return {{ consentReference: string|null, refusalReason: string|null }}
     */
    static getRelatedPersonConsentReference(entitlements) {
        const consentReferences = (Array.isArray(entitlements) ? entitlements : []).filter(
            (entitlement) => DelegatedAccessRulesManager.isConsentReference(entitlement)
        );
        if (consentReferences.length !== 1) {
            return {
                consentReference: null,
                refusalReason: consentReferences.length === 0
                    ? DELEGATED_CONSENT_REFUSAL_REASON.CONSENT_REFERENCE_MISSING
                    : DELEGATED_CONSENT_REFUSAL_REASON.CONSENT_REFERENCE_MULTIPLE
            };
        }
        const [consentReference] = consentReferences;
        const { id, sourceAssigningAuthority } = ReferenceParser.parseReference(consentReference);
        if (!isUuid(id)) {
            return { consentReference, refusalReason: DELEGATED_CONSENT_REFUSAL_REASON.CONSENT_ID_NOT_UUID };
        }
        if (sourceAssigningAuthority) {
            return { consentReference, refusalReason: DELEGATED_CONSENT_REFUSAL_REASON.CONSENT_ID_HAS_AUTHORITY };
        }
        return { consentReference, refusalReason: null };
    }

    /**
     * Returns the filtering rules for a delegated actor. For a RelatedPerson actor, reads the
     * Consent named in its `entitlements` by id and checks it against the token.
     * filteringRules as null means the Consent was refused.
     *
     * @param {Object} params
     * @param {string} params.base_version
     * @param {import('./fhirRequestInfo').JwtActor} params.actor
     * @param {string} params.personIdFromJwtToken
     * @param {boolean} params._debug
     *
     * @return {Promise<{
     *  filteringRules: DelegatedAccessFilteringRules | null,
     *  actorConsentQueries: QueryItem[]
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
                actorConsentQueries: []
            };
        }

        // An Organization actor's Consent is org-level (no `patient` field), so it can never
        // pass the grantor check below. Skip the lookup: authentication already read and checked
        // it for this request (resolvePurposeOfEventCodesAsync).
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
                actorConsentQueries: []
            };
        }

        // A RelatedPerson actor's Consent is the one named in its `entitlements`. Any failed
        // check is logged with its reason and returns `filteringRules: null`.
        const refuse = ({ reason, consentReference, actorConsentQueries = [] }) => {
            logWarn('Delegated Consent refused', {
                source: 'DelegatedAccessRulesManager.getFilteringRulesAsync',
                reason,
                args: { consentReference }
            });
            return { filteringRules: null, actorConsentQueries };
        };

        const filteringRulesObj = await this.customTracer.trace({
            name: 'DelegatedAccessRulesManager.getFilteringRulesAsync',
            func: async () => {
                const { consentReference, refusalReason } =
                    DelegatedAccessRulesManager.getRelatedPersonConsentReference(actor.entitlements);
                if (refusalReason) {
                    return refuse({ reason: refusalReason, consentReference });
                }

                const { consents, queryItem } = await this.findConsentByReferenceAsync({
                    consentReference,
                    base_version,
                    _debug
                });
                const actorConsentQueries = queryItem ? [queryItem] : [];

                if (consents.length !== 1) {
                    return refuse({
                        reason: consents.length === 0
                            ? DELEGATED_CONSENT_REFUSAL_REASON.CONSENT_NOT_FOUND
                            : DELEGATED_CONSENT_REFUSAL_REASON.CONSENT_AMBIGUOUS,
                        consentReference,
                        actorConsentQueries
                    });
                }

                const [consent] = consents;
                // consentGrantsAccess logs the reason of the check that failed.
                if (!this.consentGrantsAccess({
                    consent,
                    actorReference: actor.reference,
                    personIdFromJwtToken,
                    now: new Date()
                })) {
                    return { filteringRules: null, actorConsentQueries };
                }

                return {
                    filteringRules: this.parseConsentFilteringRules({ consent }),
                    actorConsentQueries
                };
            }
        });

        actor._filteringRules = filteringRulesObj.filteringRules;

        return filteringRulesObj;
    }

    /**
     * Whether a stored (server-enriched) reference points at `reference`. Matches the same
     * fields SearchFilterFromReference.buildFilter queries: `_uuid` for a uuid id,
     * `_sourceId` + `_sourceAssigningAuthority` for an id with an authority, else `_sourceId`.
     * @param {Object|undefined} storedReference
     * @param {string} reference
     * @return {boolean}
     */
    static referenceMatches(storedReference, reference) {
        if (!storedReference || typeof reference !== 'string') {
            return false;
        }
        const { id, resourceType, sourceAssigningAuthority } = ReferenceParser.parseReference(reference);
        if (!id || !resourceType) {
            return false;
        }
        const typedId = `${resourceType}/${id}`;
        if (isUuid(id)) {
            return storedReference._uuid === typedId;
        }
        if (sourceAssigningAuthority) {
            return storedReference._sourceId === typedId &&
                storedReference._sourceAssigningAuthority === sourceAssigningAuthority;
        }
        return storedReference._sourceId === typedId;
    }

    /**
     * Checks a Consent against the delegated token. Returns true when the Consent grants
     * access; otherwise logs the reason of the first failed check and returns false.
     * An unparseable period date fails its check.
     * @param {Object} params
     * @param {Object} params.consent
     * @param {string} params.actorReference - `act.reference` from the token
     * @param {string} params.personIdFromJwtToken - the grantor (`clientFhirPersonId`)
     * @param {Date} params.now
     * @return {boolean}
     */
    consentGrantsAccess({ consent, actorReference, personIdFromJwtToken, now }) {
        const deny = (reason) => {
            logWarn('Delegated Consent refused', {
                source: 'DelegatedAccessRulesManager.consentGrantsAccess',
                reason,
                args: { consentReference: `Consent/${consent._uuid}` }
            });
            return false;
        };
        const provisionRefusalReason = DelegatedAccessRulesManager.getProvisionRefusalReason({
            consent,
            actorReference,
            now,
            isPeriodRequired: true
        });
        if (provisionRefusalReason) {
            return deny(provisionRefusalReason);
        }
        const allowedCategoryCodes = this.configManager.dataSharingAccessCodes;
        const hasAllowedCategory = (consent.category || []).some(
            (category) => (category?.coding || []).some(
                (coding) => coding?.system === CONSENT_CATEGORY.DATA_SHARING_ACCESS.SYSTEM &&
                    allowedCategoryCodes.includes(coding.code)
            )
        );
        if (!hasAllowedCategory) {
            return deny(DELEGATED_CONSENT_REFUSAL_REASON.CATEGORY_NOT_ALLOWED);
        }
        if (!DelegatedAccessRulesManager.referenceMatches(
            consent.patient,
            `Patient/${PERSON_PROXY_PREFIX}${personIdFromJwtToken}`
        )) {
            return deny(DELEGATED_CONSENT_REFUSAL_REASON.GRANTOR_MISMATCH);
        }
        return true;
    }

    /**
     * Why a Consent's provision does not grant the token's actor access now, or null when it does:
     * the checks a RelatedPerson's Consent and an Organization's attestation share, in order
     * status, `provision.type`, `provision.period` and `provision.actor`.
     * @param {Object} params
     * @param {Object} params.consent
     * @param {string} params.actorReference - `act.reference` from the token
     * @param {Date} params.now
     * @param {boolean} params.isPeriodRequired
     * @return {string|null}
     */
    static getProvisionRefusalReason({ consent, actorReference, now, isPeriodRequired }) {
        if (consent.status !== 'active') {
            return DELEGATED_CONSENT_REFUSAL_REASON.CONSENT_NOT_ACTIVE;
        }
        if (consent.provision?.type !== 'permit') {
            return DELEGATED_CONSENT_REFUSAL_REASON.PROVISION_NOT_PERMIT;
        }
        const periodRefusalReason = DelegatedAccessRulesManager.getPeriodRefusalReason({
            period: consent.provision.period,
            now,
            isPeriodRequired
        });
        if (periodRefusalReason) {
            return periodRefusalReason;
        }
        const consentActors = Array.isArray(consent.provision.actor) ? consent.provision.actor : [];
        if (!consentActors.some(
            (consentActor) => DelegatedAccessRulesManager.referenceMatches(consentActor?.reference, actorReference)
        )) {
            return DELEGATED_CONSENT_REFUSAL_REASON.ACTOR_MISMATCH;
        }
        return null;
    }

    /**
     * Why a Consent's `provision.period` does not cover `now`, or null when it does. A present but
     * empty or unparseable date fails, as the old `$exists` query did. A missing period is refused
     * only when `isPeriodRequired`; otherwise it is unbounded.
     * @param {Object} params
     * @param {{start?: string, end?: string}|undefined} params.period
     * @param {Date} params.now
     * @param {boolean} params.isPeriodRequired
     * @return {string|null}
     */
    static getPeriodRefusalReason({ period, now, isPeriodRequired }) {
        const { start, end } = period || {};
        if (start === undefined && end === undefined) {
            return isPeriodRequired ? DELEGATED_CONSENT_REFUSAL_REASON.PERIOD_MISSING : null;
        }
        const startTime = start === undefined ? undefined : Date.parse(start);
        const endTime = end === undefined ? undefined : Date.parse(end);
        if (Number.isNaN(startTime) || Number.isNaN(endTime)) {
            return DELEGATED_CONSENT_REFUSAL_REASON.PERIOD_INVALID;
        }
        if (startTime !== undefined && startTime > now.getTime()) {
            return DELEGATED_CONSENT_REFUSAL_REASON.PERIOD_NOT_STARTED;
        }
        if (endTime !== undefined && endTime < now.getTime()) {
            return DELEGATED_CONSENT_REFUSAL_REASON.PERIOD_ENDED;
        }
        return null;
    }

    /**
     * Why an Organization actor's attestation Consent no longer grants access, or null when it
     * does. The token was minted against this Consent, so this re-checks only what can change
     * after minting. There is no grantor check: the attestation is org-level and has no `patient`.
     * A missing period is unbounded, as the identity gateway treats it.
     * @param {Object} params
     * @param {Object} params.consent
     * @param {string} params.actorReference - `act.reference` from the token
     * @param {Date} params.now
     * @return {string|null}
     */
    getOrganizationConsentRefusalReason({ consent, actorReference, now }) {
        return DelegatedAccessRulesManager.getProvisionRefusalReason({
            consent,
            actorReference,
            now,
            isPeriodRequired: false
        });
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
            const { resourcePermissions, writeFilters } = this.parseResourceAccess({
                nestedProvisions,
                consentId: consent._uuid
            });
            defineHiddenProperty(rules, 'resourcePermissions', resourcePermissions);
            defineHiddenProperty(rules, 'writeFilters', writeFilters);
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
     * the FHIR resource-types system or a letter of the permission system is ignored, and so is
     * the delete letter, which a delegate is never granted. A write letter whose filter extension
     * is unusable is left out, so it is not permitted.
     * @param {Object} params
     * @param {Object[]} params.nestedProvisions - the `provision.provision` entries
     * @returns {Map<string, string[]>} CRUDS letters in c, r, u, s order by resource type
     */
    parseResourcePermissions({ nestedProvisions }) {
        return this.parseResourceAccess({ nestedProvisions }).resourcePermissions;
    }

    /**
     * Reads the per-resource entries of a Consent into the letters it permits and the patient
     * filters of its write letters. A write letter (c or u) named by an `action` that carries a
     * filter extension is filtered by it. The letter is not permitted, and the reason is logged,
     * when the resource type is one a delegate cannot write, when the extension is unusable, when
     * the letter is named by both a filtered and an unfiltered `action`, or when its filters
     * differ. Filters on the read letters are not read, and the delete letter is read neither as a
     * permission nor as a filter.
     * @param {Object} params
     * @param {Object[]} params.nestedProvisions - the `provision.provision` entries
     * @param {string} [params.consentId] - the Consent id, for the log line
     * @returns {{
     *  resourcePermissions: Map<string, string[]>,
     *  writeFilters: Map<string, Map<string, import('./delegatedWriteFilterParser').DelegatedWriteFilter>>
     * }}
     */
    parseResourceAccess({ nestedProvisions, consentId }) {
        /**
         * @type {Map<string, Set<string>>}
         */
        const lettersByResourceType = new Map();
        /**
         * @type {Map<string, Map<string, import('./delegatedWriteFilterParser').DelegatedWriteFilterParse>>}
         */
        const parsesByResourceType = new Map();
        for (const nestedProvision of nestedProvisions) {
            if (nestedProvision?.type !== 'permit') {
                continue;
            }
            const resourceTypes = codesOfSystem({
                codings: asArray(nestedProvision.class),
                system: DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS.RESOURCE_TYPE_SYSTEM
            });
            for (const resourceType of resourceTypes) {
                const permitted = lettersByResourceType.get(resourceType) ?? new Set();
                lettersByResourceType.set(resourceType, permitted);
                const parses = parsesByResourceType.get(resourceType) ?? new Map();
                parsesByResourceType.set(resourceType, parses);
                for (const action of asArray(nestedProvision.action)) {
                    const letters = codesOfSystem({
                        codings: asArray(action?.coding),
                        system: DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS.PERMISSION_SYSTEM
                    }).filter((letter) => letter !== DELETE_LETTER);
                    letters.forEach((letter) => permitted.add(letter));
                    const writeLetters = letters.filter(isWriteLetter);
                    if (writeLetters.length === 0) {
                        continue;
                    }
                    const parse = parseWriteFilter({ resourceType, action });
                    writeLetters.forEach((letter) => {
                        parses.set(letter, mergeWriteFilterParses(parses.get(letter), parse));
                    });
                }
            }
        }
        /**
         * @type {Map<string, Map<string, import('./delegatedWriteFilterParser').DelegatedWriteFilter>>}
         */
        const writeFilters = new Map();
        for (const [resourceType, parses] of parsesByResourceType) {
            for (const [letter, parse] of parses) {
                if (parse.status === DELEGATED_WRITE_FILTER_STATUS.INVALID) {
                    lettersByResourceType.get(resourceType).delete(letter);
                    const log =
                        parse.reason === DELEGATED_WRITE_FILTER_INVALID_REASON.RESOURCE_TYPE_NOT_SUPPORTED
                            ? logWarn
                            : logError;
                    log('Delegated Consent write letter is not usable, the letter is not permitted', {
                        consentId,
                        resourceType,
                        letter,
                        reason: parse.reason
                    });
                } else if (parse.status === DELEGATED_WRITE_FILTER_STATUS.VALID) {
                    const filtersByLetter = writeFilters.get(resourceType) ?? new Map();
                    writeFilters.set(resourceType, filtersByLetter);
                    filtersByLetter.set(letter, parse.filter);
                }
            }
        }
        const resourcePermissions = new Map(
            [...lettersByResourceType]
                .map(([resourceType, permitted]) => [
                    resourceType,
                    CRUDS_LETTERS.filter((letter) => permitted.has(letter))
                ])
                .filter(([, letters]) => letters.length > 0)
        );
        return { resourcePermissions, writeFilters };
    }

    /**
     * Returns the patient filters the Consent puts on a write of a resource type, without repeats.
     * They are the filters of the write letters (c and u) the operation asked for, and of `c` as
     * well when the write creates the resource, because a create through an operation that asks
     * only for `u` (PUT, `$merge`) is still a create. Empty means the write is not filtered.
     * @param {Object} params
     * @param {DelegatedAccessFilteringRules|null} params.filteringRules
     * @param {string} params.resourceType
     * @param {string} params.accessRequested the access the operation asked for
     * @param {boolean} params.isCreate whether the write creates the resource
     * @returns {import('./delegatedWriteFilterParser').DelegatedWriteFilter[]}
     */
    getWriteFilters({ filteringRules, resourceType, accessRequested, isCreate }) {
        const filtersByLetter = filteringRules?.writeFilters?.get(resourceType);
        if (!filtersByLetter) {
            return [];
        }
        const letters = requestedLetters(accessRequested).filter(isWriteLetter);
        if (isCreate) {
            letters.push(CREATE_LETTER);
        }
        return [...new Set(letters.map((letter) => filtersByLetter.get(letter)).filter(Boolean))];
    }

    /**
     * Decides whether a resource's patient references satisfy the filters. Every reference must be
     * in each filter's list, and there must be at least one, so a resource that names a patient
     * the filter does not list, or none, is refused with `write_filter_not_satisfied`. No filter
     * allows. The comparison is literal, which is what the `exact` modifier the filter must carry
     * means: a proxy patient is neither expanded into the patients its person links to nor reached
     * from one of them, and no link is followed on either side.
     * @param {Object} params
     * @param {import('./delegatedWriteFilterParser').DelegatedWriteFilter[]} params.filters
     * @param {string[]} params.patientValues the patients the resource names at the filter's field
     * @return {{allowed: boolean, reason: string|null}}
     */
    decideWriteFilter({ filters, patientValues }) {
        if (filters.length === 0) {
            return allowDecision();
        }
        const satisfied =
            patientValues.length > 0 &&
            filters.every((filter) => patientValues.every((value) => filter.values.has(value)));
        return satisfied ? allowDecision() : refuseDecision(DELEGATED_ACCESS_REASON.WRITE_FILTER_NOT_SATISFIED);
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
     * treat that as an auth failure -- and sets `actor.unresolvedConsentReference` to that reference
     * when `actor` is given. Rejects instead of returning `null` on a transient lookup
     * error (see resolveEntitlementConsentAsync); callers must let that propagate.
     *
     * When `actor` is an Organization actor and a Consent is resolved, sets `actor.allowedConnectionTypes` to the
     * union of the Consents' `connectionType` securityLabel codes. It is `[]` (no data) when no
     * Consent lists a connection type or any label is malformed. Each Consent must also still
     * grant the Organization access (see getOrganizationConsentRefusalReason); otherwise rejects
     * with a ForbiddenError whose `reason` is the refusal reason.
     *
     * @param {Object} params
     * @param {string[]|null} [params.entitlements]
     * @param {string} [params.base_version]
     * @param {import('./fhirRequestInfo').JwtActor} [params.actor]
     * @return {Promise<string[]|null>}
     * @throws {ForbiddenError} when an Organization actor's Consent no longer grants access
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
            if (DelegatedAccessRulesManager.isConsentReference(entitlement)) {
                const resolved = await this.resolveEntitlementConsentAsync({
                    consentReference: entitlement,
                    base_version,
                    actor
                });
                if (resolved === null) {
                    if (actor) {
                        actor.unresolvedConsentReference = entitlement;
                    }
                    return null;
                }
                if (resolved.refusalReason) {
                    throw new ForbiddenError('User does not have valid permission for delegated access', {
                        reason: resolved.refusalReason
                    });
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
     * `connectionType` securityLabels. For an Organization actor, `refusalReason` says why the
     * Consent no longer grants access (logged here), or is null when it does.
     *
     * `null` = can't resolve (not found, or ambiguous bare-id match) -- distinct from empty
     * `purposeCodes` (found, no purpose codes). Rethrows transient lookup errors (isTransient/503
     * convention) instead of conflating them with "not found".
     *
     * @param {Object} params
     * @param {string} params.consentReference
     * @param {string} params.base_version
     * @param {import('./fhirRequestInfo').JwtActor} [params.actor]
     * @return {Promise<{
     *  purposeCodes: string[],
     *  connectionTypes: { codes: string[], malformed: boolean } | null,
     *  refusalReason: string|null
     * } | null>}
     */
    async resolveEntitlementConsentAsync({ consentReference, base_version, actor }) {
        return await this.customTracer.trace({
            name: 'DelegatedAccessRulesManager.resolveEntitlementConsentAsync',
            func: async () => {
                const { consents } = await this.findConsentByReferenceAsync({
                    consentReference,
                    base_version
                });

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
                const refusalReason = actor?.isOrganizationActor === true
                    ? this.getOrganizationConsentRefusalReason({
                        consent,
                        actorReference: actor.reference,
                        now: new Date()
                    })
                    : null;
                if (refusalReason) {
                    logWarn('Delegated Consent refused', {
                        source: 'DelegatedAccessRulesManager.resolveEntitlementConsentAsync',
                        reason: refusalReason,
                        args: { consentReference }
                    });
                }
                const purposeCodings = consent.provision?.purpose;
                return {
                    purposeCodes: Array.isArray(purposeCodings)
                        ? purposeCodings.map(coding => coding?.code).filter(Boolean)
                        : [],
                    connectionTypes: this.parseConnectionTypeLabels({ consent }),
                    refusalReason
                };
            }
        });
    }

    /**
     * Reads the Consent a `Consent/<id>` reference names: a uuid id by `_uuid`, an id with a
     * sourceAssigningAuthority by its deterministic uuid, any other id by `_sourceId` (which
     * can match more than one tenant's Consent). A reference with no id matches nothing.
     *
     * Rethrows a lookup error marked transient (isTransient, statusCode 503 unless already
     * set) so callers surface a 503 instead of treating it as "not found".
     *
     * @param {Object} params
     * @param {string} params.consentReference
     * @param {string} params.base_version
     * @param {boolean} [params._debug] include the query plan in the returned QueryItem
     * @return {Promise<{ consents: Object[], queryItem: QueryItem|null }>}
     */
    async findConsentByReferenceAsync({ consentReference, base_version, _debug = false }) {
        const { id, sourceAssigningAuthority } = ReferenceParser.parseReference(consentReference);
        if (!id) {
            return { consents: [], queryItem: null };
        }

        let query;
        if (isUuid(id)) {
            query = { _uuid: id };
        } else if (sourceAssigningAuthority) {
            query = { _uuid: generateUUIDv5(`${id}|${sourceAssigningAuthority}`) };
        } else {
            query = { _sourceId: id };
        }

        try {
            const databaseQueryManager = this.databaseQueryFactory.createQuery({
                resourceType: 'Consent',
                base_version
            });
            const cursor = await databaseQueryManager.findAsync({ query });
            cursor.maxTimeMS({ milliSecs: this.configManager.mongoTimeout });
            const explanations = _debug ? await cursor.explainAsync() : [];
            const consents = await cursor.toArrayAsync();
            const queryItem = new QueryItem({
                query,
                resourceType: 'Consent',
                collectionName: cursor.getCollection?.(),
                explanations
            });
            return { consents, queryItem };
        } catch (error) {
            logWarn(`Error resolving Consent referenced by entitlements: ${consentReference}`, {
                source: 'DelegatedAccessRulesManager.findConsentByReferenceAsync',
                error
            });
            // A new error with a generic message: the REST error handler sends a non-500 message
            // to the caller, and the driver's text must not reach it. The data layer wraps driver
            // errors in RethrownError, which defaults to 500; a lookup failure is retriable, so
            // surface 503. A specific status (e.g. 429) stays.
            const transientError = new Error('Consent lookup temporarily unavailable', { cause: error });
            transientError.isTransient = true;
            transientError.statusCode =
                !error.statusCode || error.statusCode === 500 ? 503 : error.statusCode;
            throw transientError;
        }
    }
}

module.exports = {
    DelegatedAccessRulesManager,
    DELEGATED_CONSENT_REFUSAL_REASON,
    requestedLetters
};
