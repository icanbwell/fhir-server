const {
    CLUSTER_MESSAGE_TYPES,
    IPC_CHANNEL_CLOSED_ERROR_CODE
} = require('./clusterDispatchConstants');
const { trackInFlightRequests } = require('../inFlightRequestTracker');
const { DecayingCount } = require('./decayingCount');

/**
 * Responses with a status at or above this count as failed in the load report
 */
const SERVER_ERROR_STATUS = 500;

/**
 * How fast a failed response stops counting against the worker. A worker that keeps failing
 * fast carries a penalty of about (failures per second x 1.4) in its score, so it gets new
 * connections only while every other worker has at least that many requests in flight; once it
 * stops failing, the penalty halves every interval and it is back in rotation within seconds.
 */
const FAILURE_HALF_LIFE_MS = 1000;

/**
 * How long a connection taken from the primary counts as load before its first request starts.
 * Long enough for any client that is about to send, short enough that a client that connects and
 * then sends nothing (a pre-opened connection, a scanner) stops counting against the worker well
 * before the socket timeout closes it.
 */
const AWAITING_FIRST_REQUEST_MAX_MS = 1000;

/**
 * Runs in a cluster worker when the primary dispatches connections (CLUSTER_SCHEDULING=least_busy).
 * Takes sockets sent by the primary into the worker's HTTP server, and reports the worker's load
 * (in-flight requests, including connections whose first request has not started, and connections
 * received) back to the primary on a timer.
 *
 * The timer doubles as a heartbeat: while the event loop is blocked no report goes out, and the
 * primary reads the overdue report as "busy right now" (see WorkerLoadTable).
 */
class WorkerLoadReporter {
    /**
     * @param {Object} params
     * @param {import('events').EventEmitter} params.channel emits 'message' (message, handle); the
     *  worker's `process`
     * @param {(message: import('./clusterDispatchConstants').ClusterMessage) => void} params.send
     *  sends a message to the primary and never throws (see createIpcSender)
     * @param {number} params.intervalMs
     * @param {typeof setInterval} [params.setIntervalFn]
     * @param {typeof setTimeout} [params.setTimeoutFn]
     * @param {typeof clearTimeout} [params.clearTimeoutFn]
     * @param {() => number} [params.now]
     */
    constructor({
        channel,
        send,
        intervalMs,
        setIntervalFn = setInterval,
        setTimeoutFn = setTimeout,
        clearTimeoutFn = clearTimeout,
        now = Date.now
    }) {
        this.channel = channel;
        this.send = send;
        this.intervalMs = intervalMs;
        this.setIntervalFn = setIntervalFn;
        this.setTimeoutFn = setTimeoutFn;
        this.clearTimeoutFn = clearTimeoutFn;
        /** requests being handled */
        this.inFlight = 0;
        /**
         * Connections taken from the primary whose first request has not started yet. They count
         * as load: a report sent in that gap would otherwise show an idle worker that is about to
         * start a request. Each counts for at most AWAITING_FIRST_REQUEST_MAX_MS.
         * @type {Map<import('net').Socket, number>} socket to the time it was received
         */
        this.awaitingFirstRequest = new Map();
        this.connectionsReceived = 0;
        /**
         * Server-error responses, decayed. Reported so the primary does not keep choosing a
         * worker that answers quickly only because it is failing (see WorkerLoadTable).
         */
        this.recentFailures = new DecayingCount({ halfLifeMs: FAILURE_HALF_LIFE_MS, now });
        this.now = now;
        /**
         * Connections taken from the primary that are still open. net.Server does not count
         * sockets given to it with emit('connection'), so server.close() does not wait for them;
         * shutdown waits on this set instead (see waitForConnectionsToCloseAsync).
         * @type {Set<import('net').Socket>}
         */
        this.openConnections = new Set();
        /**
         * Pending waitForConnectionsToCloseAsync calls, each resolved once the primary has
         * confirmed draining and the last connection has closed
         * @type {Set<() => void>}
         */
        this.closeWaiters = new Set();
        this.draining = false;
        /**
         * Set when the primary confirms it has handed over every connection it sent here, or when
         * the channel to the primary closes (nothing more can arrive).
         */
        this.drainConfirmed = false;
        this.timer = null;
    }

    /**
     * Starts taking connections from the primary into `server` and reporting load. The first
     * report is sent immediately; it is what makes the primary start sending connections here.
     * @param {import('http').Server} server
     */
    attach(server) {
        trackInFlightRequests({
            server,
            recordChange: (delta) => {
                this.inFlight += delta;
            }
        });
        // Runs in the same 'request' emit as the count, before the request handler, so no load
        // report sees the connection both awaiting its first request and in flight.
        server.prependListener('request', (req, res) => {
            this.awaitingFirstRequest.delete(req.socket);
            res.once('close', () => {
                if (res.statusCode >= SERVER_ERROR_STATUS) {
                    this.recentFailures.increment();
                }
            });
        });

        /**
         * @param {unknown} message
         * @param {import('net').Socket|undefined} socket
         */
        const onChannelMessage = (message, socket) => {
            if (message && message.type === CLUSTER_MESSAGE_TYPES.DRAIN_CONFIRMED) {
                this.confirmDrain();
                return;
            }
            if (!message || message.type !== CLUSTER_MESSAGE_TYPES.CONNECTION || !socket) {
                return;
            }
            this.connectionsReceived += 1;
            this.awaitingFirstRequest.set(socket, this.now());
            this.openConnections.add(socket);
            socket.once('close', () => {
                this.awaitingFirstRequest.delete(socket);
                this.openConnections.delete(socket);
                this.notifyIfAllClosed();
            });
            server.emit('connection', socket);
            socket.resume();
        };
        this.channel.on('message', onChannelMessage);
        this.channel.once('disconnect', () => this.confirmDrain());

        this.report();
        this.timer = this.setIntervalFn(() => this.report(), this.intervalMs);
        if (this.timer && typeof this.timer.unref === 'function') {
            this.timer.unref();
        }
    }

    /**
     * Tells the primary to stop sending connections here. Call once the HTTP server stops taking
     * new connections (after the shutdown delay), not when the signal arrives: during the delay
     * the worker must keep serving, or the pod has no worker left to send traffic to.
     */
    markDraining() {
        if (this.draining) {
            return;
        }
        this.draining = true;
        this.send({ type: CLUSTER_MESSAGE_TYPES.DRAINING });
        if (this.channel.connected === false) {
            // no primary to confirm, and nothing more can arrive from it
            this.drainConfirmed = true;
        }
    }

    /**
     * Resolves once every connection taken from the primary has closed, or when `timeoutMs`
     * passes. Call after the HTTP server has stopped (Terminus ends idle connections and each busy
     * one after its response), so in-flight requests finish before the worker exits.
     *
     * After markDraining it also waits for the primary's DRAIN_CONFIRMED: a connection the
     * primary sent just before it read DRAINING may still be on its way, and would otherwise be
     * lost when the worker exits.
     * @param {Object} params
     * @param {number} params.timeoutMs
     * @returns {Promise<boolean>} true when all closed, false on timeout
     */
    waitForConnectionsToCloseAsync({ timeoutMs }) {
        if (this.allClosed()) {
            return Promise.resolve(true);
        }
        return new Promise((resolve) => {
            const onAllClosed = () => {
                this.closeWaiters.delete(onAllClosed);
                this.clearTimeoutFn(timer);
                resolve(true);
            };
            const timer = this.setTimeoutFn(() => {
                this.closeWaiters.delete(onAllClosed);
                resolve(false);
            }, timeoutMs);
            this.closeWaiters.add(onAllClosed);
        });
    }

    /**
     * @returns {boolean} whether the primary has confirmed draining (see
     *  waitForConnectionsToCloseAsync)
     */
    isDrainConfirmed() {
        return this.drainConfirmed;
    }

    /**
     * @returns {boolean} no connection is open, and none can still arrive from the primary
     */
    allClosed() {
        return this.openConnections.size === 0 && (!this.draining || this.drainConfirmed);
    }

    /**
     * Records that no more connections can arrive from the primary, and wakes the shutdown
     * waiters if nothing is open.
     */
    confirmDrain() {
        this.drainConfirmed = true;
        this.notifyIfAllClosed();
    }

    /**
     * Resolves every pending waitForConnectionsToCloseAsync once allClosed() holds.
     */
    notifyIfAllClosed() {
        if (this.allClosed()) {
            [...this.closeWaiters].forEach((onAllClosed) => onAllClosed());
        }
    }

    /**
     * @returns {number} connections taken from the primary that are still open
     */
    openConnectionCount() {
        return this.openConnections.size;
    }

    /**
     * @returns {number} connections still waiting for their first request that were received
     *  within the last AWAITING_FIRST_REQUEST_MAX_MS
     */
    countRecentlyReceivedIdleConnections() {
        const countedSince = this.now() - AWAITING_FIRST_REQUEST_MAX_MS;
        let count = 0;
        for (const receivedAt of this.awaitingFirstRequest.values()) {
            if (receivedAt > countedSince) {
                count += 1;
            }
        }
        return count;
    }

    /**
     * Sends the current load snapshot to the primary.
     */
    report() {
        this.send({
            type: CLUSTER_MESSAGE_TYPES.LOAD_REPORT,
            inFlight: this.inFlight + this.countRecentlyReceivedIdleConnections(),
            connectionsReceived: this.connectionsReceived,
            recentFailures: this.recentFailures.value()
        });
    }
}

/**
 * Builds the worker's `send` for WorkerLoadReporter over a Node IPC channel (the worker's
 * `process`). Node reports a failed send to the callback, never by throwing, so errors are
 * handled there. A closed channel only means the primary is gone or this worker is exiting.
 * Anything else would stop the load reports, and the primary would then treat this worker as
 * blocked and stop sending it traffic, so it is logged.
 * @param {Object} params
 * @param {{connected: boolean, send: Function}} params.channel
 * @param {(message: string, args?: Object) => void} params.logError
 * @returns {(message: import('./clusterDispatchConstants').ClusterMessage) => void}
 */
function createIpcSender({ channel, logError }) {
    return (message) => {
        if (!channel.connected) {
            return;
        }
        channel.send(message, (error) => {
            if (error && error.code !== IPC_CHANNEL_CLOSED_ERROR_CODE) {
                logError('Failed to send a message to the cluster primary', {
                    messageType: message.type,
                    error: error.message,
                    code: error.code
                });
            }
        });
    };
}

module.exports = {
    AWAITING_FIRST_REQUEST_MAX_MS,
    FAILURE_HALF_LIFE_MS,
    WorkerLoadReporter,
    createIpcSender
};
