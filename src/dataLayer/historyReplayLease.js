const LEASE_ID = 'history-fallback-replay';
const DUPLICATE_KEY_ERROR = 11000;

/**
 * A single-row lease in MongoDB so only one history replay runs at a time. The row holds the holder and an
 * expiry; a run that crashes loses the lease when the expiry passes. The row carries no tenant data.
 */
class HistoryReplayLease {
    /**
     * @param {Object} params
     * @param {{updateOne: Function, deleteOne: Function}} params.collection
     * @param {string} params.holderId unique per run
     * @param {number} params.ttlSeconds how long one acquire or renew keeps the lease
     * @param {() => Date} [params.now]
     */
    constructor ({ collection, holderId, ttlSeconds, now = () => new Date() }) {
        this.collection = collection;
        this.holderId = holderId;
        this.ttlSeconds = ttlSeconds;
        this.now = now;
    }

    /**
     * @returns {Promise<boolean>} true when this holder now has the lease
     */
    async acquireAsync () {
        const now = this.now();
        try {
            // Matches a free row, an expired one, or this holder's own. Any other row makes the upsert try
            // to insert the same `_id`, which fails with a duplicate key: the lease is held.
            await this.collection.updateOne(
                { _id: LEASE_ID, $or: [{ expiresAt: { $lte: now } }, { holder: this.holderId }] },
                { $set: { holder: this.holderId, expiresAt: new Date(now.getTime() + this.ttlSeconds * 1000) } },
                { upsert: true }
            );
            return true;
        } catch (error) {
            if (error?.code === DUPLICATE_KEY_ERROR) {
                return false;
            }
            throw error;
        }
    }

    /**
     * Extends the lease while this holder still has it.
     * @returns {Promise<boolean>} false when another holder took it over
     */
    async renewAsync () {
        return this.acquireAsync();
    }

    /**
     * Gives the lease up, only if this holder has it.
     * @returns {Promise<void>}
     */
    async releaseAsync () {
        await this.collection.deleteOne({ _id: LEASE_ID, holder: this.holderId });
    }
}

module.exports = { HistoryReplayLease };
