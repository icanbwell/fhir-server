class SaturatedError extends Error {
    constructor () {
        super('Too many attachment scans are running');
        this.name = 'SaturatedError';
    }
}

/**
 * Bounds how many scans run at once in this process, and how many of them one key (a user) may hold.
 * A call that finds no free slot fails at once, or, when it is given a wait, waits in line for a
 * slot to free and fails only if none does in time. The line is bounded too.
 */
class ConcurrencyLimiter {
    /**
     * @param {Object} params
     * @param {number} params.max scans in flight at once
     * @param {number} [params.maxPerKey] scans in flight for one key (a user); defaults to max
     * @param {number} [params.maxQueued] calls that may wait for a slot at once
     * @param {number} [params.maxQueuedPerKey] calls one key may have waiting; defaults to maxPerKey, so one
     *        user cannot fill the line and starve the others
     */
    constructor ({ max, maxPerKey = max, maxQueued = 100, maxQueuedPerKey = maxPerKey }) {
        this.max = max;
        this.maxPerKey = maxPerKey;
        this.maxQueued = maxQueued;
        this.maxQueuedPerKey = maxQueuedPerKey;
        this.running = 0;
        /** @type {Map<string, number>} */
        this.runningByKey = new Map();
        /** @type {Array<{key: (string|undefined), resolve: function(): void, timer: NodeJS.Timeout}>} */
        this.waiters = [];
    }

    /**
     * @template T
     * @param {function(): Promise<T>} fn
     * @param {string} [key] whose scan this is; one key cannot hold more than `maxPerKey` slots
     * @param {number} [waitMs] how long to wait for a slot; without it a full limiter fails at once
     * @returns {Promise<T>}
     */
    async run (fn, key, waitMs = 0) {
        if (this._canRun(key)) {
            this._take(key);
        } else {
            if (waitMs <= 0 || this.waiters.length >= this.maxQueued || this._queuedFor(key) >= this.maxQueuedPerKey) {
                throw new SaturatedError();
            }
            await this._waitForSlot(key, waitMs);
        }
        try {
            return await fn();
        } finally {
            this._release(key);
            this._wakeWaiters();
        }
    }

    _canRun (key) {
        if (this.running >= this.max) {
            return false;
        }
        return !this._isKeyed(key) || (this.runningByKey.get(key) ?? 0) < this.maxPerKey;
    }

    _queuedFor (key) {
        return this._isKeyed(key) ? this.waiters.filter((waiter) => waiter.key === key).length : 0;
    }

    _isKeyed (key) {
        return key !== undefined && key !== null;
    }

    _take (key) {
        this.running += 1;
        if (this._isKeyed(key)) {
            this.runningByKey.set(key, (this.runningByKey.get(key) ?? 0) + 1);
        }
    }

    _release (key) {
        this.running -= 1;
        if (this._isKeyed(key)) {
            const left = this.runningByKey.get(key) - 1;
            if (left > 0) {
                this.runningByKey.set(key, left);
            } else {
                this.runningByKey.delete(key);
            }
        }
    }

    /**
     * Resolves once a slot has been reserved for the caller; rejects with SaturatedError on timeout.
     * @returns {Promise<void>}
     */
    _waitForSlot (key, waitMs) {
        return new Promise((resolve, reject) => {
            const waiter = {
                key,
                resolve,
                timer: setTimeout(() => {
                    this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
                    reject(new SaturatedError());
                }, waitMs)
            };
            this.waiters.push(waiter);
        });
    }

    /** Gives freed slots to the waiters that can use them, oldest first. */
    _wakeWaiters () {
        for (const waiter of [...this.waiters]) {
            if (this._canRun(waiter.key)) {
                this._take(waiter.key);
                clearTimeout(waiter.timer);
                this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
                waiter.resolve();
            }
        }
    }
}

module.exports = { ConcurrencyLimiter, SaturatedError };
