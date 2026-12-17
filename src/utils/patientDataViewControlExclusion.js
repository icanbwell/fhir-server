const httpContext = require('express-http-context');
const { assertTypeEquals, assertIsValid } = require('./assertType');
const { ConfigManager } = require('./configManager');
const { PatientDataViewControlManager } = require('./patientDataViewController');
const { PatientScopeManager } = require('../operations/security/patientScopeManager');
const { ScopesManager } = require('../operations/security/scopesManager');
const { ForbiddenError } = require('./httpErrors');
const {
    recordViewControlOutcome,
    recordViewControlWriteBlocked,
    VIEW_CONTROL_OUTCOME,
    VIEW_CONTROL_SUBJECT,
    VIEW_CONTROL_FAIL_REASON
} = require('./metrics');
const { ParsedArgsItem } = require('../operations/query/parsedArgsItem');
const { QueryParameterValue } = require('../operations/query/queryParameterValue');
const { searchParameterQueries } = require('../searchParameters/searchParameters');
const { HTTP_CONTEXT_KEYS } = require('../constants');
const { ViewControlSubject } = require('./viewControlSubject');
const { createViewControlHiddenResourceMatcher } = require('./viewControlHiddenResourceMatcher');
const {
    buildBlockedIdSetByType,
    filterCompositionBlockedReferenceSections
} = require('./compositionSectionFilter');

/**
 * Builds the 403 a user's write gets for a stored resource their Consent hides. It carries a marker, so a
 * caller can tell it from a 403 the Consent lookup raises (the user's scopes can't search Consents).
 * (`ServerError` resets the prototype, so a subclass can't be told apart with `instanceof`.)
 * @param {string} message
 * @return {ForbiddenError}
 */
function createHiddenResourceForbiddenError (message) {
    return new ForbiddenError(message, { hiddenByViewControl: true });
}

/**
 * Whether the error is the 403 for a stored resource the user's Consent hides
 * @param {Error|undefined} error
 * @return {boolean}
 */
function isHiddenResourceForbiddenError (error) {
    return error?.hiddenByViewControl === true && error.statusCode === 403;
}

/**
 * Applies a Person's `dataConnectionViewControl` Consent to a read: the lookup every read path shares
 * (REST, GraphQL v1 and v2, $everything, /mcp), and the `_id:not` filter for the resources it hides.
 * It reuses PatientDataViewControlManager (enrollment gate + Consent lookup) and loads the Consent at
 * most once per subject per request.
 *
 * The subject Person is chosen by the caller (see ViewControlSubject). When a caller passes none, it
 * is the user in the token, so service and admin tokens are unaffected unless a caller opts in with
 * a URL Person. Subjects whose owner is not in configManager.clientsWithDataConnectionViewControl are
 * returned untouched.
 */
class PatientDataViewControlExclusion {
    /**
     * @param {ConfigManager} configManager
     * @param {PatientDataViewControlManager} patientDataViewControlManager
     * @param {PatientScopeManager} patientScopeManager
     * @param {ScopesManager} scopesManager
     */
    constructor({ configManager, patientDataViewControlManager, patientScopeManager, scopesManager }) {
        /** @type {ConfigManager} */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
        /** @type {PatientDataViewControlManager} */
        this.patientDataViewControlManager = patientDataViewControlManager;
        assertTypeEquals(patientDataViewControlManager, PatientDataViewControlManager);
        /** @type {PatientScopeManager} */
        this.patientScopeManager = patientScopeManager;
        assertTypeEquals(patientScopeManager, PatientScopeManager);
        /** @type {ScopesManager} */
        this.scopesManager = scopesManager;
        assertTypeEquals(scopesManager, ScopesManager);
    }

    /**
     * The caller's view-control Consent lookup: the hidden resource ids by resourceType, plus the
     * Consent queries and options (for debug output). This is the single lookup every read path
     * shares. Memoized per request: the promise is stored in the request-scoped httpContext, so
     * concurrent GraphQL resolvers share one lookup. The result is frozen because it is shared.
     *
     * With no subject (a service or admin token that didn't opt in, or a user token without a person
     * id), or no enrolled client, the result is empty and no lookup runs.
     * @param {import('./fhirRequestInfo').FhirRequestInfo|undefined} requestInfo
     * @param {string} base_version
     * @param {ViewControlSubject|null} [subject] defaults to the user in the token
     * @return {Promise<ViewControlConsentLookup>}
     */
    async getConsentLookupAsync({ requestInfo, base_version, subject = ViewControlSubject.fromToken(requestInfo) }) {
        if (!subject || this.configManager.clientsWithDataConnectionViewControl.length === 0) {
            return emptyLookup();
        }
        const cacheKey = `${HTTP_CONTEXT_KEYS.PATIENT_VIEW_CONTROL_EXCLUDE_PREFIX}${subject}`;
        let pending = httpContext.get(cacheKey);
        if (!pending) {
            pending = this.loadAsync({ requestInfo, base_version, subject });
            httpContext.set(cacheKey, pending);
            // never memoize a failure: the next call retries (and fails closed again if still broken)
            pending.catch(() => httpContext.set(cacheKey, undefined));
        }
        return pending;
    }

    /**
     * Resolves the lookup and records its outcome once (the caller memoizes per subject per request,
     * so this runs once for each). A failure is recorded as fail_closed and rethrown unchanged.
     * @private
     * @return {Promise<ViewControlConsentLookup>}
     */
    async loadAsync({ requestInfo, base_version, subject }) {
        const metricSubject = subject.isUrlPerson ? VIEW_CONTROL_SUBJECT.OPT_IN : VIEW_CONTROL_SUBJECT.USER;
        let resolved;
        try {
            resolved = await this.resolveLookupAsync({ requestInfo, base_version, subject });
        } catch (error) {
            recordViewControlOutcome(VIEW_CONTROL_OUTCOME.FAIL_CLOSED, metricSubject, failReasonOf(error));
            throw error;
        }
        recordViewControlOutcome(resolved.outcome, metricSubject);
        return resolved.lookup;
    }

    /**
     * @private
     * @return {Promise<{ lookup: ViewControlConsentLookup, outcome: string }>} the lookup and its
     *  VIEW_CONTROL_OUTCOME (never fail_closed: that is a throw)
     */
    async resolveLookupAsync({ requestInfo, base_version, subject }) {
        const person = subject.isUrlPerson
            ? await this.loadUrlPersonAsync({ requestInfo, base_version, subject })
            : await this.loadTokenPersonAsync({ requestInfo, base_version, subject });
        // The walk found no Person the token can see (e.g. not provisioned yet): the user is linked
        // to no Patient and has no Consent, so there is nothing to hide.
        if (!person) {
            return { lookup: emptyLookup(), outcome: VIEW_CONTROL_OUTCOME.NO_PERSON };
        }
        const { personId, owner } = person;
        // Every Person should have an owner tag (writes reject a resource without one), and enrollment
        // is decided by it. For a user, a Person without one is treated as enrolled by getConsentAsync
        // (the Consent is applied); only an opt-in on a URL Person refuses it, in loadUrlPersonAsync.
        const { viewControlResourceToExcludeMap, viewControlConsentQueries, viewControlConsentQueryOptions } =
            await this.patientDataViewControlManager.getConsentAsync({
                requestInfo,
                base_version,
                personId,
                owner
            });
        const lookup = freezeLookup({
            viewControlResourceToExcludeMap: viewControlResourceToExcludeMap || {},
            viewControlConsentQueries: viewControlConsentQueries || [],
            viewControlConsentQueryOptions: viewControlConsentQueryOptions || []
        });
        const notEnrolled = Boolean(owner) && !this.configManager.clientsWithDataConnectionViewControl.includes(owner);
        const hidesSomething = Object.keys(lookup.viewControlResourceToExcludeMap).length > 0;
        let outcome = VIEW_CONTROL_OUTCOME.NO_CONSENT;
        if (notEnrolled) {
            outcome = VIEW_CONTROL_OUTCOME.NOT_ENROLLED;
        } else if (hidesSomething) {
            outcome = VIEW_CONTROL_OUTCOME.HIDDEN;
        }
        return { lookup, outcome };
    }

    /**
     * The user in the token: walking their Person records its owner in httpContext, as null for a
     * Person without an owner tag and as PERSON_NOT_FOUND_MARKER when the walk found no Person.
     * A walk that records nothing is a failure, not "not found": the lookup fails closed instead of
     * returning an empty lookup that would hide nothing.
     * @private
     * @return {Promise<{ personId: string, owner: string|null }|null>} null when the Person was not found
     */
    async loadTokenPersonAsync({ requestInfo, base_version, subject }) {
        await this.patientScopeManager.getPatientIdsFromScopeAsync({
            base_version,
            isUser: requestInfo.isUser,
            personIdFromJwtToken: subject.personId,
            addPersonOwnerToContext: true,
            requestInfo
        });
        const owner = httpContext.get(`${HTTP_CONTEXT_KEYS.PERSON_OWNER_PREFIX}${subject.personId}`);
        assertIsValid(
            owner !== undefined,
            'dataConnectionViewControl: the Person walk recorded neither the Person owner nor that the ' +
            'Person was not found, so the view control cannot be applied'
        );
        return owner === HTTP_CONTEXT_KEYS.PERSON_NOT_FOUND_MARKER ? null : { personId: subject.personId, owner };
    }

    /**
     * A Person named in the URL: read through the caller's access filter, so a Person the caller can't
     * see is a 404 like a missing one. The Consent is keyed on the Person's uuid, whatever id form the
     * URL used.
     *
     * The Consent is then searched through the same access filter, and a Consent the caller can't see
     * looks the same as no Consent. So for an enrolled owner, a caller whose access scopes don't cover
     * that owner is refused instead of getting an unfiltered record.
     * @private
     * @return {Promise<{ personId: string, owner: string|undefined }>}
     * @throws {AssertionError} when the Person has no owner tag
     * @throws {ForbiddenError} when the owner is enrolled and the caller can't search its Consents
     */
    async loadUrlPersonAsync({ requestInfo, base_version, subject }) {
        const { uuid, owner } = await this.patientDataViewControlManager.findPersonAsync({
            requestInfo,
            base_version,
            personId: subject.personId
        });
        // An opt-in names one Person on purpose, so a Person that can't be tied to an owner fails the
        // request rather than guessing: the owner decides enrollment and the scope check below.
        assertIsValid(
            owner,
            'dataConnectionViewControl: the Person has no owner tag, so client enrollment cannot be decided'
        );
        if (this.configManager.clientsWithDataConnectionViewControl.includes(owner)) {
            this.assertCallerCanSearchOwnerConsents({ requestInfo, owner });
        }
        return { personId: uuid, owner };
    }

    /**
     * @private
     * @param {import('./fhirRequestInfo').FhirRequestInfo} requestInfo
     * @param {string} owner
     * @throws {ForbiddenError} when the caller's access scopes for searching don't include the owner
     *   (or `*`). The message names no Person and no tenant other than the caller's own scopes.
     */
    assertCallerCanSearchOwnerConsents({ requestInfo, owner }) {
        // 's' is the access the Consent search itself is made with (SearchManager.fetchResourcesByArgsAsync)
        const accessCodes = this.scopesManager.getAccessCodesFromScopes('s', requestInfo.user, requestInfo.scope);
        if (accessCodes.length > 0 && !accessCodes.includes('*') && !accessCodes.includes(owner)) {
            throw new ForbiddenError(
                'The caller\'s access scopes do not cover the Person\'s owner, so its data view control ' +
                'cannot be applied'
            );
        }
    }

    /**
     * Refuses a user's write to a stored resource its Consent hides, with a 403, so a write response can't
     * show a resource the user can't read. A 404 would read as "nothing is stored here", which is false for
     * a write that creates a missing id (a PUT or `$merge` of a missing id is a create). It is called
     * with the stored resource after it was found, never as a query filter: a filter would make a hidden
     * resource look missing, and a PUT would then create it. The stored `_uuid` and source id are matched the way
     * the read filter matches them, so every id form in the URL is covered. The message does not mention
     * the Consent.
     *
     * Only the user in the token is checked, so service and admin tokens, and users of clients that
     * are not enrolled, pass untouched. A failed lookup propagates (fail closed).
     * @param {import('./fhirRequestInfo').FhirRequestInfo|undefined} requestInfo
     * @param {string} base_version
     * @param {string} resourceType
     * @param {Object} resource the stored resource, as loaded for the write
     * @param {string} id the id the request used
     * @param {string} operation one of VIEW_CONTROL_WRITE_OPERATION
     * @return {Promise<void>}
     * @throws {ForbiddenError} when the Consent hides the resource
     */
    async assertNotHiddenAsync({ requestInfo, base_version, resourceType, resource, id, operation }) {
        const lookup = await this.getConsentLookupAsync({ requestInfo, base_version });
        const isHidden = lookup.hiddenMatcher();
        if (isHidden && isHidden({ ...resource, resourceType })) {
            recordViewControlWriteBlocked(operation);
            throw createHiddenResourceForbiddenError(`Access to ${resourceType}/${id} is forbidden`);
        }
    }

    /**
     * Drops the resources the user's Consent hides from the matches of a write's search, so a
     * hidden resource is neither counted nor named in the "multiple resources found" error, and a
     * lookup that finds only hidden resources reads as a missing one. Use it on a search's matches,
     * before they are counted; `assertNotHiddenAsync` is for a resource loaded by uuid. Any token
     * but a user's gets every match back. A failed lookup propagates (fail closed).
     * @param {import('./fhirRequestInfo').FhirRequestInfo|undefined} requestInfo
     * @param {string} base_version
     * @param {string} resourceType
     * @param {Object[]} resources the matches, as loaded for the write
     * @param {string} operation one of VIEW_CONTROL_WRITE_OPERATION
     * @return {Promise<Object[]>} the matches the user may see
     */
    async excludeHiddenAsync({ requestInfo, base_version, resourceType, resources, operation }) {
        // nothing matched, so there is nothing to hide: no Consent lookup
        if (resources.length === 0) {
            return resources;
        }
        const lookup = await this.getConsentLookupAsync({ requestInfo, base_version });
        const isHidden = lookup.hiddenMatcher();
        if (!isHidden) {
            return resources;
        }
        const visible = resources.filter((resource) => !isHidden({ ...resource, resourceType }));
        if (visible.length < resources.length) {
            recordViewControlWriteBlocked(operation);
        }
        return visible;
    }

    /**
     * Runs, before a write, the Consent lookup that `hideBlockedReferencesInWriteResponseAsync` will need
     * for the response, when the written resource holds a Composition. The lookup is memoized per
     * request, so the response reuses it. Without this, a create has no stored resource and so makes no
     * lookup before the write: a lookup that then fails after the document is stored gives the caller an
     * error for a write that happened. A failed lookup propagates (fail closed), so nothing is written.
     * Does nothing for a resource that holds no Composition.
     * @param {import('./fhirRequestInfo').FhirRequestInfo|undefined} requestInfo
     * @param {string} base_version
     * @param {Object} resource the resource about to be written
     * @return {Promise<void>}
     */
    async prepareWriteResponseAsync({ requestInfo, base_version, resource }) {
        if (holdsComposition(resource)) {
            await this.getConsentLookupAsync({ requestInfo, base_version });
        }
    }

    /**
     * Removes, in place, the Composition sections of a write response that reference a resource the
     * user's Consent hides, as the read paths do, so a write response can't show what a read hides.
     * Does nothing for a response that holds no Composition (no lookup is made), and for any token
     * but a user's. A failed lookup propagates (fail closed).
     * @param {import('./fhirRequestInfo').FhirRequestInfo|undefined} requestInfo
     * @param {string} base_version
     * @param {Object} resource the response resource, which the caller owns (not a stored copy others share)
     * @return {Promise<void>}
     */
    async hideBlockedReferencesInWriteResponseAsync({ requestInfo, base_version, resource }) {
        if (!holdsComposition(resource)) {
            return;
        }
        const { viewControlResourceToExcludeMap: excludeMap } = await this.getConsentLookupAsync({
            requestInfo, base_version
        });
        const blockedIdSetByType = buildBlockedIdSetByType(excludeMap);
        if (blockedIdSetByType.size > 0) {
            filterComposition(resource, blockedIdSetByType);
        }
    }

    /**
     * Adds the Consent-driven `_id:not` filter to parsedArgs (in place).
     * @param {import('../operations/query/parsedArgs').ParsedArgs} parsedArgs
     * @param {string} resourceType
     * @param {string} base_version
     * @param {import('./fhirRequestInfo').FhirRequestInfo|undefined} requestInfo
     * @param {ViewControlSubject|null} [subject] defaults to the user in the token
     * @return {Promise<import('../operations/query/parsedArgs').ParsedArgs>}
     */
    async applyAsync({ parsedArgs, resourceType, base_version, requestInfo, subject }) {
        const { viewControlResourceToExcludeMap: excludeMap } = await this.getConsentLookupAsync({
            requestInfo, base_version, subject
        });
        // recorded whatever the resourceType, so results can drop Composition sections that reference
        // a hidden resource of another type
        parsedArgs.viewControlExcludeMap = excludeMap;
        const consentExcludedIds = excludeMap?.[resourceType] || [];
        if (consentExcludedIds.length === 0) {
            return parsedArgs;
        }
        // Fold any `_id:not` / `id:not` the caller supplied into one `_id:not` item. ParsedArgs.add()
        // replaces the caller's `_id:not` item; the caller's `id:not` item is dropped here, or the
        // same ids would be excluded twice.
        const callerExcludedIds = parsedArgs.parsedArgItems
            .filter((a) => a.isIdExclusion)
            .flatMap((a) => a.queryParameterValue.values || []);
        parsedArgs.parsedArgItems = parsedArgs.parsedArgItems.filter(
            (a) => !(a.isIdExclusion && a.queryParameter === 'id')
        );
        parsedArgs.add(
            new ParsedArgsItem({
                queryParameter: '_id',
                queryParameterValue: new QueryParameterValue({
                    value: [...new Set([...consentExcludedIds, ...callerExcludedIds])],
                    // '$or': FilterById splits a mixed uuid/sourceId list into two sub-filters; '$and'
                    // would require one document to match both, so $nor would exclude nothing.
                    operator: '$or'
                }),
                propertyObj: searchParameterQueries['Resource']['_id'],
                modifiers: ['not']
            })
        );
        return parsedArgs;
    }
}

/**
 * @param {Object} resource
 * @return {boolean} whether the resource is a Composition or contains one
 */
function holdsComposition(resource) {
    return resource?.resourceType === 'Composition' || (resource?.contained || []).some(holdsComposition);
}

/**
 * Filters a Composition and any Composition among its contained resources, in place.
 * @param {Object} resource
 * @param {Map<string, Set<string>>} blockedIdSetByType
 */
function filterComposition(resource, blockedIdSetByType) {
    if (resource?.resourceType === 'Composition') {
        filterCompositionBlockedReferenceSections(resource, blockedIdSetByType);
    }
    for (const contained of resource?.contained || []) {
        filterComposition(contained, blockedIdSetByType);
    }
}

/**
 * @param {Error} error
 * @return {string} a VIEW_CONTROL_FAIL_REASON, so the metric label stays bounded
 */
function failReasonOf(error) {
    // by statusCode: ServerError resets its prototype, so instanceof can't tell the subclasses apart
    switch (error?.statusCode) {
        case 404:
            return VIEW_CONTROL_FAIL_REASON.NOT_FOUND;
        case 403:
            return VIEW_CONTROL_FAIL_REASON.FORBIDDEN;
        case 400:
            return VIEW_CONTROL_FAIL_REASON.BAD_REQUEST;
        default:
            return VIEW_CONTROL_FAIL_REASON.ERROR;
    }
}

/**
 * @typedef {Object} ViewControlConsentLookup
 * @property {Readonly<{[resourceType: string]: ReadonlyArray<string>}>} viewControlResourceToExcludeMap
 * @property {ReadonlyArray<Object>} viewControlConsentQueries Consent queries run (debug output only)
 * @property {ReadonlyArray<Object>} viewControlConsentQueryOptions their options (debug output only)
 * @property {function(): (function(Object): boolean)|null} hiddenMatcher not enumerable: the predicate for a
 *  resource the Consent hides (see createViewControlHiddenResourceMatcher), built once per lookup, or null when
 *  nothing is hidden
 */

/** @return {ViewControlConsentLookup} */
function emptyLookup() {
    return freezeLookup({
        viewControlResourceToExcludeMap: {},
        viewControlConsentQueries: [],
        viewControlConsentQueryOptions: []
    });
}

/**
 * The lookup is shared by every consumer in the request, so freeze the containers and id lists: a
 * consumer that changed them (appending its own ids, or replacing or removing blocked ones) would
 * otherwise change another consumer's filter. A change is never applied: array methods such as
 * push throw, and plain assignment throws in strict mode and is silently ignored otherwise (most of
 * this codebase is not strict). The query objects themselves are left as is (they are only read,
 * for debug output).
 * @param {ViewControlConsentLookup} lookup
 * @return {ViewControlConsentLookup}
 */
function freezeLookup(lookup) {
    for (const ids of Object.values(lookup.viewControlResourceToExcludeMap)) {
        Object.freeze(ids);
    }
    // The hidden-resource matcher is built on first use and then shared by every write of the request,
    // so a `$merge` of many entries does not rebuild it per entry. Not enumerable, so the lookup still
    // compares and serialises as its three data fields.
    let hiddenMatcher;
    let hiddenMatcherBuilt = false;
    Object.defineProperty(lookup, 'hiddenMatcher', {
        value: () => {
            if (!hiddenMatcherBuilt) {
                hiddenMatcher = createViewControlHiddenResourceMatcher(lookup.viewControlResourceToExcludeMap);
                hiddenMatcherBuilt = true;
            }
            return hiddenMatcher;
        }
    });
    Object.freeze(lookup.viewControlResourceToExcludeMap);
    Object.freeze(lookup.viewControlConsentQueries);
    Object.freeze(lookup.viewControlConsentQueryOptions);
    return Object.freeze(lookup);
}

/**
 * The exclude map of the user in the token, for a read that applies it to the results rather than to
 * a query (Composition sections, cached replays). Undefined for any other token, so those reads leave
 * the results alone. The lookup is memoized per request.
 * @param {PatientDataViewControlExclusion} exclusion
 * @param {import('./fhirRequestInfo').FhirRequestInfo} requestInfo
 * @param {string} base_version
 * @return {Promise<ViewControlConsentLookup['viewControlResourceToExcludeMap']|undefined>}
 */
async function getUserViewControlExcludeMapAsync({ exclusion, requestInfo, base_version }) {
    if (!requestInfo.isUser) {
        return undefined;
    }
    return (await exclusion.getConsentLookupAsync({ requestInfo, base_version }))
        .viewControlResourceToExcludeMap;
}

module.exports = { PatientDataViewControlExclusion, createHiddenResourceForbiddenError, isHiddenResourceForbiddenError, getUserViewControlExcludeMapAsync };
