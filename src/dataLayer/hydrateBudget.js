const { PayloadTooLargeError } = require('../utils/httpErrors');

/**
 * Request-scoped limit on how much memory hydrating externalized leaves may use. Each document is
 * charged its stored size times a heap factor (the S3 buffer, the decoded string, the parsed object
 * graph and the serialized response can all be alive at once). The owner of the request (search, stream
 * reader, `$everything`, `$graph`, export batch) creates one and passes it to every RETRIEVE call of
 * that request.
 */
class HydrateBudget {
    /**
     * @param {Object} params
     * @param {number} params.limitBytes estimated heap bytes allowed for the request
     * @param {number} params.heapFactor estimated heap bytes per stored byte
     */
    constructor ({ limitBytes, heapFactor }) {
        this.limitBytes = limitBytes;
        this.heapFactor = heapFactor;
        this.usedBytes = 0;
    }

    /**
     * Charges one hydrated document.
     * @param {number} storedBytes size of the stored object
     * @throws {PayloadTooLargeError} when the request would go over the limit; nothing is charged then
     */
    charge (storedBytes) {
        const estimate = storedBytes * this.heapFactor;
        if (this.usedBytes + estimate > this.limitBytes) {
            throw new PayloadTooLargeError(new Error(
                'The resources requested are too large to return in one request. ' +
                'Reduce _count or read the resources one at a time.'
            ), { hydrateBudgetExceeded: true });
        }
        this.usedBytes += estimate;
    }
}

module.exports = { HydrateBudget };
