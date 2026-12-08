/**
 * Counts this process's in-flight HTTP requests: up when a request starts, down when its
 * response closes. 'close' also fires when the client goes away first, so an abandoned request
 * still stops counting.
 * @param {Object} params
 * @param {import('http').Server} params.server
 * @param {(delta: number) => void} params.recordChange applies +1 or -1 to the gauge
 */
function trackInFlightRequests({ server, recordChange }) {
    // Prepended so a request counts before the request handler runs, not after a synchronous
    // handler has already finished.
    server.prependListener('request', (req, res) => {
        recordChange(1);
        res.once('close', () => recordChange(-1));
    });
}

module.exports = {
    trackInFlightRequests
};
