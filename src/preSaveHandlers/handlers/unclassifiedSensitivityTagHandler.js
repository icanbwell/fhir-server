const { PreSaveHandler } = require('./preSaveHandler');
const { SENSITIVE_CATEGORY } = require('../../constants');
const { generateUUIDv5 } = require('../../utils/uid.util');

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
 * Decides the sensitivity-category labels saved on the resource types tagged `unclassified` on
 * write (`resourceTypesForUnclassifiedTagging`); any other type is left as it is.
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
 * `meta.security` that is present but not an array is left alone, and so is every resource when
 * the options say to leave the labels (a stored copy that is checked or merged, not saved).
 */
class UnclassifiedSensitivityTagHandler extends PreSaveHandler {
    /**
     * @param {Object} params
     * @param {import('../../utils/configManager').ConfigManager} params.configManager
     */
    constructor ({ configManager }) {
        super();
        this.configManager = configManager;
    }

    /**
     * Sets the sensitivity-category labels of a resource of a tagged type; returns the resource.
     * @param {Object} params
     * @param {Object} params.resource
     * @param {import('../preSaveOptions').PreSaveOptions} [params.options]
     * @returns {Promise<Object>}
     */
    async preSaveAsync ({ resource, options }) {
        if (options?.leaveSensitivityTags === true) {
            return resource;
        }
        if (!this.configManager.resourceTypesForUnclassifiedTagging.has(resource.resourceType)) {
            return resource;
        }
        const security = resource.meta?.security;
        if (security !== undefined && security !== null && !Array.isArray(security)) {
            return resource;
        }

        if (options?.suppressUnclassifiedTag === true) {
            if (Array.isArray(security)) {
                resource.meta.security = this._labelsAsSent(security);
            }
            return resource;
        }

        if (!resource.meta) {
            resource.meta = {};
        }
        resource.meta.security = UnclassifiedSensitivityTagHandler.onlyUnclassified(security ?? []);
        return resource;
    }

    /**
     * Returns the entries with exactly one `unclassified` tag as their only sensitivity label.
     * Returns the same array, with the tag's id set, when that is already so. These are the labels
     * a save gives a resource of a tagged type when the suppress header is not honoured.
     * @param {Array<Object|null>} security
     * @returns {Array<Object|null>}
     */
    static onlyUnclassified (security) {
        const labels = security.filter(isSensitivityEntry);
        if (
            labels.length === 1 &&
            labels[0].system === SENSITIVE_CATEGORY.SYSTEM &&
            labels[0].code === SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
        ) {
            labels[0].id = this._unclassifiedId();
            return security;
        }
        const result = [];
        let tagPlaced = false;
        for (const entry of security) {
            if (!isSensitivityEntry(entry)) {
                result.push(entry);
            } else if (!tagPlaced) {
                result.push(this._unclassifiedTag());
                tagPlaced = true;
            }
        }
        if (!tagPlaced) {
            result.push(this._unclassifiedTag());
        }
        return result;
    }

    /**
     * Returns the entries as sent, without `unclassified` when another sensitivity label is
     * present, else with duplicate `unclassified` tags collapsed into the first, which gets the
     * deterministic id.
     * @param {Array<Object|null>} security
     * @returns {Array<Object|null>}
     */
    _labelsAsSent (security) {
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
        first.id = UnclassifiedSensitivityTagHandler._unclassifiedId();
        return security.filter((entry) => !isUnclassifiedEntry(entry) || entry === first);
    }

    /**
     * Returns a new `unclassified` tag with the deterministic id.
     * @returns {{id: string, system: string, code: string}}
     */
    static _unclassifiedTag () {
        return {
            id: this._unclassifiedId(),
            system: SENSITIVE_CATEGORY.SYSTEM,
            code: SENSITIVE_CATEGORY.UNCLASSIFIED_CODE
        };
    }

    /**
     * Returns the deterministic id of the `unclassified` tag.
     * @returns {string}
     */
    static _unclassifiedId () {
        return generateUUIDv5(`${SENSITIVE_CATEGORY.SYSTEM}|${SENSITIVE_CATEGORY.UNCLASSIFIED_CODE}`);
    }
}

module.exports = {
    UnclassifiedSensitivityTagHandler
};
