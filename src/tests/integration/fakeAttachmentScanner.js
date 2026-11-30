/**
 * An in-memory `AttachmentScanner` for tests. It records every request and answers from a script:
 * `script` is a function `(request) => result`, or an object mapping a sha256 to a result; anything
 * not scripted is clean. A scripted result may carry `delayMs` to make the scan slow.
 */
class FakeAttachmentScanner {
    /**
     * @param {Object|function(Object): Object} [script]
     */
    constructor (script = {}) {
        this.script = script;
        /** @type {Object[]} */
        this.requests = [];
    }

    /**
     * @param {Object} request
     * @returns {Promise<Object>}
     */
    async scanAsync (request) {
        this.requests.push(request);
        const scripted = typeof this.script === 'function' ? this.script(request) : this.script[request.sha256];
        if (scripted?.delayMs) {
            await new Promise((resolve) => setTimeout(resolve, scripted.delayMs));
        }
        return scripted ?? { outcome: 'clean', status: 'clean', scanId: 'fake-scan', signal: 'success' };
    }
}

module.exports = { FakeAttachmentScanner };
