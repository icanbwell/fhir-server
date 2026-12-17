const { isTrue } = require('../utils/isTrue');
const { SENSITIVE_CATEGORY, AUTH_USER_TYPES } = require('../constants');

/**
 * The scopes that let a caller have the suppress header honoured: the wildcard access scope and
 * its SMART v2 form with every letter.
 */
const SUPPRESS_SCOPES = new Set(['access/*.*', 'access/*.cruds']);

/**
 * Options passed to preSave handlers from the HTTP request context
 */
class PreSaveOptions {
    /**
     * @param {Object} [params]
     * @param {boolean} [params.suppressUnclassifiedTag]
     * @param {boolean} [params.replaceSensitivityTags] an update keeps every sensitivity label of
     *   the stored resource in place of the ones it sends (delegated callers)
     * @param {boolean} [params.leaveSensitivityTags] leave the sensitivity labels as they are: the
     *   document is a stored copy being checked or merged, not the document to save
     */
    constructor ({ suppressUnclassifiedTag, replaceSensitivityTags = false, leaveSensitivityTags = false } = {}) {
        /** @type {boolean} */
        this.suppressUnclassifiedTag = suppressUnclassifiedTag;
        /** @type {boolean} */
        this.replaceSensitivityTags = replaceSensitivityTags;
        /** @type {boolean} */
        this.leaveSensitivityTags = leaveSensitivityTags;
    }

    /**
     * The unclassified tag may be suppressed only by a non-user, non-delegated caller holding the
     * exact `access/*.*` scope or its SMART v2 form `access/*.cruds`.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} requestInfo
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
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} [requestInfo]
     * @returns {PreSaveOptions}
     */
    static fromRequestInfo (requestInfo) {
        if (!requestInfo) {
            return new PreSaveOptions();
        }
        return new PreSaveOptions({
            suppressUnclassifiedTag: PreSaveOptions.canSuppressUnclassifiedTag(requestInfo),
            replaceSensitivityTags: requestInfo.userType === AUTH_USER_TYPES.delegatedUser
        });
    }

    /**
     * Returns the options of the request for a preSave run on an already stored document that is
     * not the document to save (an access check or the base of a merge): every handler runs, but
     * the sensitivity labels are left as stored.
     * @param {import('../utils/fhirRequestInfo').FhirRequestInfo} [requestInfo]
     * @returns {PreSaveOptions}
     */
    static forStoredCopy (requestInfo) {
        const options = PreSaveOptions.fromRequestInfo(requestInfo);
        return new PreSaveOptions({
            suppressUnclassifiedTag: options.suppressUnclassifiedTag,
            replaceSensitivityTags: options.replaceSensitivityTags,
            leaveSensitivityTags: true
        });
    }
}

module.exports = {
    PreSaveOptions
};
