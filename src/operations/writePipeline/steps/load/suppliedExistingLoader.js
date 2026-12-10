/**
 * The existing-resource loader for the `findExisting` step of a write whose caller already holds
 * the stored document, or knows there is none, and puts it on the item's `stored` before the
 * pipeline runs. It does not look anything up, so the write adds no database read of its own.
 */
class SuppliedExistingLoader {
    /**
     * @param {import('../../writeItem').WriteItem[]} items
     * @param {import('../../writeContext').WriteContext} context
     * @returns {Promise<void>}
     */
    async loadAsync ({ items, context }) {
        return undefined;
    }
}

module.exports = {
    SuppliedExistingLoader
};
