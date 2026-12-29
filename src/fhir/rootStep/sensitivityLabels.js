const { SENSITIVE_CATEGORY, AUTH_USER_TYPES } = require('../../constants');
const { isTrue } = require('../../utils/isTrue');
const { generateUUIDv5 } = require('../../utils/uid.util');

/**
 * The scopes that let a caller have the suppress header honoured: the wildcard access scope and
 * its SMART v2 form with every letter.
 */
const SUPPRESS_SCOPES = new Set(['access/*.*', 'access/*.cruds']);

/**
 * How the sensitivity labels of a write are decided, from its HTTP request.
 */
class SensitivityLabelOptions {
    /**
     * @param {Object} [params]
     * @param {boolean} [params.suppressUnclassifiedTag]
     * @param {boolean} [params.replaceSensitivityTags] an update keeps every sensitivity label of
     *   the stored resource in place of the ones it sends (delegated callers)
     */
    constructor ({ suppressUnclassifiedTag, replaceSensitivityTags = false } = {}) {
        /** @type {boolean} */
        this.suppressUnclassifiedTag = suppressUnclassifiedTag;
        /** @type {boolean} */
        this.replaceSensitivityTags = replaceSensitivityTags;
    }

    /**
     * The unclassified tag may be suppressed only by a non-user, non-delegated caller holding the
     * exact `access/*.*` scope or its SMART v2 form `access/*.cruds`.
     * @param {import('../../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
     * @returns {boolean}
     */
    static canSuppressUnclassifiedTag (requestInfo) {
        if (!isTrue(requestInfo.headers?.[SENSITIVE_CATEGORY.SUPPRESS_HEADER])) {
            return false;
        }
        if (requestInfo.isUser === true || requestInfo.userType === AUTH_USER_TYPES.delegatedUser) {
            return false;
        }
        return (
            typeof requestInfo.scope === 'string' &&
            requestInfo.scope.split(' ').some((scope) => SUPPRESS_SCOPES.has(scope))
        );
    }

    /**
     * Returns the options of a request, or the default options without one.
     * @param {import('../../utils/fhirRequestInfo').FhirRequestInfo} [requestInfo]
     * @returns {SensitivityLabelOptions}
     */
    static fromRequestInfo (requestInfo) {
        if (!requestInfo) {
            return new SensitivityLabelOptions();
        }
        return new SensitivityLabelOptions({
            suppressUnclassifiedTag: SensitivityLabelOptions.canSuppressUnclassifiedTag(requestInfo),
            replaceSensitivityTags: requestInfo.userType === AUTH_USER_TYPES.delegatedUser
        });
    }
}

/**
 * Returns whether a `meta.security` entry is in the sensitivity-category system, comparing the
 * system case-insensitively. A null entry or one whose system is not a string is not.
 * @param {Object|null} entry
 * @returns {boolean}
 */
const isSensitivityEntry = (entry) =>
    typeof entry?.system === 'string' &&
    entry.system.toLowerCase() === SENSITIVE_CATEGORY.SYSTEM.toLowerCase();

/**
 * Returns whether a sensitivity-category entry has the `unclassified` code.
 * @param {Object|null} entry
 * @returns {boolean}
 */
const isUnclassifiedEntry = (entry) =>
    isSensitivityEntry(entry) && entry.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE;

/**
 * Returns a new `unclassified` tag with its deterministic id.
 * @returns {{id: string, system: string, code: string}}
 */
const unclassifiedTag = () => ({
    id: generateUUIDv5(`${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`),
    system: SENSITIVE_CATEGORY.SYSTEM,
    code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
});

/**
 * Returns the entries with exactly one `unclassified` tag as their only sensitivity label, in the
 * place of the first label. Returns the same array, with the tag's id set, when that is already so.
 * These are the labels a save gives a resource of a tagged type when the suppress header is not
 * honoured.
 * @param {Array<Object|null>} security
 * @returns {Array<Object|null>}
 */
function onlyUnclassified (security) {
    const labels = security.filter(isSensitivityEntry);
    const [first] = labels;
    if (!first) {
        return [...security, unclassifiedTag()];
    }
    if (
        labels.length === 1 &&
        first.system === SENSITIVE_CATEGORY.SYSTEM &&
        first.code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
    ) {
        first.id = unclassifiedTag().id;
        return security;
    }
    return security
        .filter((entry) => !isSensitivityEntry(entry) || entry === first)
        .map((entry) => (entry === first ? unclassifiedTag() : entry));
}

/**
 * Returns the entries as sent, without `unclassified` when another sensitivity label is
 * present, else with duplicate `unclassified` tags collapsed into the first, which gets the
 * deterministic id.
 * @param {Array<Object|null>} security
 * @returns {Array<Object|null>}
 */
function labelsAsSent (security) {
    const hasOtherLabel = security.some(
        (entry) => isSensitivityEntry(entry) && !isUnclassifiedEntry(entry)
    );
    if (hasOtherLabel) {
        return security.filter((entry) => !isUnclassifiedEntry(entry));
    }
    const first = security.find(isUnclassifiedEntry);
    if (!first) {
        return security;
    }
    first.id = unclassifiedTag().id;
    return security.filter((entry) => !isUnclassifiedEntry(entry) || entry === first);
}

/**
 * Returns whether a save replaces the sensitivity labels of a resource of this type with only
 * `unclassified`: the type is tagged on write and the suppress header is not honoured.
 * @param {Object} params
 * @param {string} params.resourceType
 * @param {SensitivityLabelOptions} [params.options]
 * @param {Set<string>} [params.resourceTypesForUnclassifiedTagging]
 * @returns {boolean}
 */
const labelsReplacedOnSave = ({ resourceType, options, resourceTypesForUnclassifiedTagging }) =>
    resourceTypesForUnclassifiedTagging?.has(resourceType) === true &&
    options?.suppressUnclassifiedTag !== true;

/**
 * Returns whether two lists of `meta.security` entries hold the same system and code pairs,
 * compared exactly and as a set.
 * @param {Object[]} left
 * @param {Object[]} right
 * @returns {boolean}
 */
const sameTagKeys = (left, right) => {
    const keyOf = (entry) => `${entry.system}|${entry.code}`;
    const leftKeys = new Set(left.map(keyOf));
    const rightKeys = new Set(right.map(keyOf));
    return leftKeys.size === rightKeys.size && [...leftKeys].every((key) => rightKeys.has(key));
};

/**
 * Gives the resource exactly one `unclassified` as its only sensitivity label when a save replaces
 * its labels (see `labelsReplacedOnSave`); otherwise leaves it as it is. `meta` is created when
 * absent, and a `meta.security` that is present but not an array is left alone. The root step
 * calls it on the document to save. An update calls it on a copy of the stored document before the
 * two are compared, so the labels are never a difference.
 * @param {Object} params
 * @param {Object} params.resource changed in place
 * @param {SensitivityLabelOptions} [params.options]
 * @param {Set<string>} [params.resourceTypesForUnclassifiedTagging]
 * @returns {Object} the same resource
 */
function applyReplacedLabels ({ resource, options, resourceTypesForUnclassifiedTagging }) {
    const security = resource.meta?.security;
    if (
        !labelsReplacedOnSave({
            resourceType: resource.resourceType,
            options,
            resourceTypesForUnclassifiedTagging
        }) ||
        (security !== undefined && security !== null && !Array.isArray(security))
    ) {
        return resource;
    }
    if (!resource.meta) {
        resource.meta = {};
    }
    resource.meta.security = onlyUnclassified(security ?? []);
    return resource;
}

/**
 * Keeps the stored resource's sensitivity labels on an update. Nothing is changed when the
 * suppress header is honoured, as the labels are then kept as sent, or when a save replaces them:
 * the root step that follows does that, and moving the tag here would only change its position,
 * which an in-order comparison sees.
 *
 * For a delegated caller every sensitivity label of the update is governed; for any other caller,
 * or without options, only the `unclassified` tag is. When the governed labels of the update
 * already match the stored ones `meta.security` is left as sent, so an unchanged body stays
 * unchanged. Otherwise they are removed and copies of the stored ones are put where the first
 * removed one was, or at the end. Every other entry is kept as sent, and a `meta.security` that is
 * present but not an array is left alone.
 * @param {Object} params
 * @param {Object} params.stored
 * @param {Object} params.resource the update, which has a `meta`; changed in place
 * @param {SensitivityLabelOptions} [params.options]
 * @param {Set<string>} [params.resourceTypesForUnclassifiedTagging]
 */
function carryStoredLabels ({ stored, resource, options, resourceTypesForUnclassifiedTagging }) {
    if (
        options?.suppressUnclassifiedTag === true ||
        labelsReplacedOnSave({
            resourceType: stored.resourceType,
            options,
            resourceTypesForUnclassifiedTagging
        })
    ) {
        return;
    }
    const isCarried =
        options?.replaceSensitivityTags === true ? isSensitivityEntry : isUnclassifiedEntry;
    const storedSecurity = stored.meta?.security;
    const storedLabels = Array.isArray(storedSecurity)
        ? storedSecurity.filter(isCarried).map((entry) => ({ ...entry }))
        : [];
    const sent = resource.meta.security;
    if (sent === undefined || sent === null) {
        if (storedLabels.length > 0) {
            resource.meta.security = storedLabels;
        }
        return;
    }
    if (!Array.isArray(sent) || sameTagKeys(sent.filter(isCarried), storedLabels)) {
        return;
    }
    const first = sent.find(isCarried);
    resource.meta.security = first
        ? sent.flatMap((entry) => {
            if (entry === first) {
                return storedLabels;
            }
            return isCarried(entry) ? [] : [entry];
        })
        : [...sent, ...storedLabels];
}

/**
 * Removes every sensitivity label from the resource's `meta.security` when it is an array; every
 * other entry is kept.
 * @param {Object} resource changed in place
 */
function removeSensitivityLabels (resource) {
    if (Array.isArray(resource?.meta?.security)) {
        resource.meta.security = resource.meta.security.filter((entry) => !isSensitivityEntry(entry));
    }
}

/**
 * Sets the sensitivity-category labels of a resource whose type is tagged `unclassified` on
 * write; any other type is left as it is.
 *
 * Unless the suppress header is honoured, the saved labels are exactly one `unclassified` tag with
 * the deterministic id, whatever the resource carried: every other sensitivity-category entry is
 * removed and the tag takes the place of the first one removed (or goes last), and `meta` and
 * `meta.security` are created when absent. A resource whose only label is already that tag keeps
 * its `meta.security` as it is, apart from the tag's id, so an unchanged write stays unchanged.
 *
 * When the header is honoured the labels are kept as sent and nothing is added, except that
 * `unclassified` never sits next to another label (it is removed when one is present) and
 * duplicate `unclassified` tags collapse into the first, which gets the deterministic id.
 *
 * Entries of other systems, null entries and entries whose system is not a string are kept. A
 * `meta.security` that is present but not an array is left alone.
 * @param {Object} params
 * @param {Object} params.resource changed in place
 * @param {SensitivityLabelOptions} [params.options]
 * @param {Set<string>} params.resourceTypesForUnclassifiedTagging
 */
function applySensitivityLabels ({ resource, options, resourceTypesForUnclassifiedTagging }) {
    if (!resourceTypesForUnclassifiedTagging.has(resource.resourceType)) {
        return;
    }
    if (options?.suppressUnclassifiedTag !== true) {
        applyReplacedLabels({ resource, options, resourceTypesForUnclassifiedTagging });
        return;
    }
    if (Array.isArray(resource.meta?.security)) {
        resource.meta.security = labelsAsSent(resource.meta.security);
    }
}

module.exports = {
    SensitivityLabelOptions,
    applySensitivityLabels,
    applyReplacedLabels,
    carryStoredLabels,
    removeSensitivityLabels
};
