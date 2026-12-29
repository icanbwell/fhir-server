const { assertTypeEquals } = require('../../../../utils/assertType');
const { ConfigManager } = require('../../../../utils/configManager');
const { setAuthorityAndUuid } = require('../../../../fhir/rootStep/internalColumns');
const { isUuid } = require('../../../../utils/uid.util');
const { WriteFailure } = require('../../writeFailure');
const { WriteItem } = require('../../writeItem');

/**
 * The identity resolver for the `identify` step, per item: sets the body's `_uuid`, from a UUID id,
 * or else from the id and the source assigning authority.
 */
class SourceIdentityResolver {
    /**
     * @param {ConfigManager} configManager
     */
    constructor ({ configManager }) {
        /**
         * @type {ConfigManager}
         */
        this.configManager = configManager;
        assertTypeEquals(configManager, ConfigManager);
    }

    /**
     * Sets `_uuid` to the id when the id is a UUID; otherwise sets `_sourceAssigningAuthority`
     * from the security tags and `_uuid` from it and the id. Mutates `item.incoming` and returns
     * null; an error, such as an id with no source assigning authority, fails only this item.
     * @param {WriteItem} item
     * @returns {Promise<WriteFailure|null>}
     */
    async resolveAsync ({ item }) {
        if (isUuid(item.incoming.id)) {
            item.incoming._uuid = item.incoming.id;
            return null;
        }
        setAuthorityAndUuid({
            resource: item.incoming,
            configManager: this.configManager
        });
        return null;
    }
}

module.exports = {
    SourceIdentityResolver
};
