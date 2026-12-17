const {
    CLUSTER_MESSAGE_TYPES,
    CLUSTER_CONNECTION_DROP_REASON,
    CLUSTER_HAND_OFF_RETRY_REASON,
    IPC_CHANNEL_CLOSED_ERROR_CODE
} = require('./clusterDispatchConstants');

const THROTTLED_LOG_INTERVAL_MS = 5000;

/**
 * Whether the socket can still be handed to a worker: it is open and the primary still owns its
 * descriptor, so no worker can have received it. Node's IPC send sets `_handle` to null when it
 * writes the descriptor to a worker. Sockets still queued for a worker, or whose send failed
 * before writing, keep it. There is no public API for this, so it is read in this one place
 * (pinned by the Node IPC test in connectionDispatcher.test.js).
 * @param {import('net').Socket} socket
 * @returns {boolean}
 */
function holdsUnsentHandle(socket) {
    return !socket.destroyed && Boolean(socket._handle);
}

/**
 * Closes the descriptor Node keeps for the last hand-off written to a worker that exited before
 * acknowledging it. Node holds it until the acknowledgement and never closes it otherwise, so
 * the client would wait until it times out and the primary would leak the descriptor. The worker
 * is gone: if it took the socket, the kernel closed its copy when it died; if not, closing this
 * one resets the client. Mirrors what Node does on an acknowledgement; there is no public API
 * for it, so the private field is read in this one place (pinned by the Node IPC test).
 * @param {import('cluster').Worker} worker
 */
function closeUnacknowledgedHandOff(worker) {
    const child = worker.process;
    const pendingMessage = child && child._pendingMessage;
    if (!pendingMessage || !pendingMessage.handle) {
        return;
    }
    pendingMessage.handle.close();
    child._pendingMessage = null;
}

/** Errors a client causes by going away; expected on the primary's copy of a socket */
const CLIENT_DISCONNECT_ERROR_CODES = Object.freeze(['ECONNRESET', 'EPIPE']);

/**
 * @typedef {Object} DispatchMetrics
 * @property {(workerScore: number) => void} connectionDispatched
 * @property {(reason: string) => void} connectionDropped reason is one of
 *  CLUSTER_CONNECTION_DROP_REASON
 * @property {(reason: string) => void} connectionRetried a failed hand-off was sent to another
 *  worker instead of being closed; reason is one of CLUSTER_HAND_OFF_RETRY_REASON
 * @property {(count: number) => void} connectionsUnconfirmed connections written to a worker that
 *  exited before its load reports showed it received them; they may be lost
 */

/**
 * Runs in the cluster primary. Accepts every connection on the service port itself and hands
 * each one to the least busy worker (see WorkerLoadTable), instead of Node's round-robin.
 *
 * Workers keep their own HTTP server but do not listen on the service port; they take sockets
 * from the 'message' event (see WorkerLoadReporter).
 */
class ConnectionDispatcher {
    /**
     * @param {Object} params
     * @param {import('cluster').Cluster} params.cluster
     * @param {{createServer: typeof import('net').createServer}} params.net
     * @param {import('./workerLoadTable').WorkerLoadTable} params.loadTable
     * @param {number} params.port
     * @param {(message: string, args?: Object) => void} params.log
     * @param {DispatchMetrics} params.metrics
     * @param {() => number} [params.random]
     * @param {() => number} [params.now]
     */
    constructor({
        cluster,
        net,
        loadTable,
        port,
        log,
        metrics,
        random = Math.random,
        now = Date.now
    }) {
        this.cluster = cluster;
        this.net = net;
        this.loadTable = loadTable;
        this.port = port;
        this.log = log;
        this.metrics = metrics;
        this.random = random;
        this.now = now;
        /** @type {import('net').Server|null} */
        this.server = null;
        /**
         * Per-event state for logs that could otherwise fire on every connection
         * @type {Map<string, {count: number, lastLoggedAt: number}>}
         */
        this.throttledLogs = new Map();
        /** set at shutdown: close the listener once no worker can take a connection */
        this.shuttingDown = false;
        /**
         * Set while listenWhenWorkerReadyAsync waits for the first worker; runs once, on the first
         * load report that makes a worker ready
         * @type {(() => void)|null}
         */
        this.startListening = null;
        /**
         * Sockets sent to each worker whose send callback has not run yet, with the workers each
         * was already tried on. Node lets only one hand-off per worker wait for the worker's
         * acknowledgement and queues the rest; if the worker dies, it drops the queued ones
         * without calling their callbacks.
         * @type {Map<number, Map<import('net').Socket, Set<number>>>}
         */
        this.pendingHandOffs = new Map();
    }

    /**
     * Subscribes to cluster events. Call before forking workers so no 'fork' event is missed.
     */
    trackWorkers() {
        this.cluster.on('fork', (worker) => {
            const slot = this.loadTable.addWorker(worker.id);
            // ties the worker_slot label of the primary's gauges to the worker's own process_pid
            this.log('Cluster worker forked', {
                workerId: worker.id,
                pid: worker.process.pid,
                slot
            });
        });
        this.cluster.on('exit', (worker) => {
            const notYetReceived = this.loadTable.connectionsNotYetReceived(worker.id);
            this.loadTable.removeWorker(worker.id);
            this.recordUnconfirmedHandOffs(worker.id, notYetReceived);
            closeUnacknowledgedHandOff(worker);
            this.retryPendingHandOffs(worker.id);
            this.closeIfShutdownDrained();
        });
        this.cluster.on('message', (worker, message) => this.handleWorkerMessage(worker, message));
    }

    /**
     * Call when the primary starts shutting down. Workers keep serving through their shutdown
     * delay, so the listener stays open until every worker is draining or gone. Then it closes:
     * a late client is refused, which it can safely retry elsewhere, instead of being accepted and
     * reset, and the listening socket does not keep the primary alive.
     */
    closeOnceWorkersDrain() {
        this.shuttingDown = true;
        this.closeIfShutdownDrained();
    }

    /**
     * Closes the listener when shutdown has started and no worker will take a connection again.
     */
    closeIfShutdownDrained() {
        if (this.shuttingDown && this.loadTable.allDraining()) {
            this.closeAsync();
        }
    }

    /**
     * Starts accepting connections on the service port.
     * @returns {Promise<import('net').AddressInfo>} the address it listens on
     */
    listenAsync() {
        // noDelay disables Nagle on the accepted socket, as http.Server does for sockets it
        // accepts itself; the option sticks to the descriptor, so it holds after the hand-off.
        this.server = this.net.createServer({ pauseOnConnect: true, noDelay: true }, (socket) =>
            this.dispatch(socket)
        );
        const server = this.server;
        return new Promise((resolve, reject) => {
            server.once('error', reject);
            server.listen(this.port, () => {
                server.removeListener('error', reject);
                server.on('error', (error) =>
                    this.log('Connection dispatcher server error', {
                        error: error.message,
                        code: error.code
                    })
                );
                resolve(server.address());
            });
        });
    }

    /**
     * Starts accepting connections once the first worker has reported ready, not before. Until
     * then nothing listens, so a client (the kubelet's startup probe, for one) is refused and
     * retries, as it is when Node's round-robin waits for a worker to listen. Listening earlier
     * accepts connections that no worker can take, and closing those resets the client and counts
     * a drop for each.
     * @returns {Promise<import('net').AddressInfo|null>} the address it listens on, or null when
     *  shutdown began before any worker was ready
     */
    listenWhenWorkerReadyAsync() {
        return new Promise((resolve, reject) => {
            this.startListening = () => {
                this.startListening = null;
                if (this.shuttingDown) {
                    resolve(null);
                    return;
                }
                this.listenAsync().then((address) => {
                    this.log('Connection dispatcher listening: first worker is ready', {
                        port: address.port
                    });
                    resolve(address);
                }, reject);
            };
            if (this.loadTable.readAvailableWorkerScores().length > 0) {
                this.startListening();
                return;
            }
            this.log('Connection dispatcher waiting for the first worker before listening', {
                port: this.port
            });
        });
    }

    /**
     * Stops accepting connections. Connections already handed to workers are not affected.
     * @returns {Promise<void>}
     */
    closeAsync() {
        if (!this.server) {
            return Promise.resolve();
        }
        const server = this.server;
        this.server = null;
        return new Promise((resolve) =>
            server.close((error) => {
                if (error) {
                    this.log('Connection dispatcher failed to close its listener', {
                        error: error.message,
                        code: error.code
                    });
                }
                resolve();
            })
        );
    }

    /**
     * @param {import('cluster').Worker} worker
     * @param {unknown} message
     */
    handleWorkerMessage(worker, message) {
        if (!message || typeof message !== 'object') {
            return;
        }
        switch (message.type) {
            case CLUSTER_MESSAGE_TYPES.LOAD_REPORT:
                if (!this.loadTable.recordReport(worker.id, message)) {
                    // A worker whose reports are all rejected never gets traffic, so say why.
                    this.logThrottled(
                        'invalidLoadReport',
                        'Ignored an invalid worker load report',
                        {
                            workerId: worker.id
                        }
                    );
                } else if (this.startListening) {
                    this.startListening();
                }
                break;
            case CLUSTER_MESSAGE_TYPES.DRAINING:
                this.loadTable.markDraining(worker.id);
                this.confirmDrainIfHandedOver(worker);
                this.closeIfShutdownDrained();
                break;
            default:
                // other IPC traffic (cluster internals, other features) is not ours
                break;
        }
    }

    /**
     * Hands one paused socket to the least busy worker, or closes it when no worker can take it.
     * @param {import('net').Socket} socket
     */
    dispatch(socket) {
        // The primary's copy of the socket is closed once it is sent; until then an error on it
        // must not crash the primary. A client going away is expected; anything else is logged.
        socket.on('error', (error) => {
            if (!CLIENT_DISCONNECT_ERROR_CODES.includes(error.code)) {
                this.logThrottled('socketError', 'Error on a connection before hand-off', {
                    error: error.message,
                    code: error.code
                });
            }
        });

        if (!this.handOff(socket, new Set())) {
            this.dropConnection(socket, CLUSTER_CONNECTION_DROP_REASON.NO_WORKER);
            this.logThrottled('noWorker', 'No worker available; closed incoming connections', {
                workers: this.loadTable.size()
            });
        }
    }

    /**
     * Sends the socket to the least busy worker it has not been tried on.
     * @param {import('net').Socket} socket
     * @param {Set<number>} triedWorkerIds workers a hand-off of this socket already failed on;
     *  never picked again, so a socket is offered to each worker at most once
     * @returns {boolean} false when no worker can take it; the caller then closes it
     */
    handOff(socket, triedWorkerIds) {
        const attempts = this.loadTable.size();
        for (let attempt = 0; attempt < attempts; attempt++) {
            const workerId = this.loadTable.pickWorkerId(this.random, triedWorkerIds);
            if (workerId === null) {
                break;
            }
            const worker = this.cluster.workers[workerId];
            if (!worker || !worker.isConnected()) {
                this.stopSendingTo(workerId);
                continue;
            }
            this.sendToWorker(worker, socket, triedWorkerIds);
            return true;
        }
        // the loop may have marked disconnected workers as draining
        this.closeIfShutdownDrained();
        return false;
    }

    /**
     * Draining is final: a worker whose IPC channel closed gets no more connections.
     * @param {number} workerId
     */
    stopSendingTo(workerId) {
        this.loadTable.markDraining(workerId);
        this.logThrottled(
            'workerUnavailable',
            'Stopped sending connections to a worker whose IPC channel is closed',
            {
                workerId
            }
        );
    }

    /**
     * @param {import('cluster').Worker} worker
     * @param {import('net').Socket} socket
     * @param {Set<number>} triedWorkerIds see handOff
     */
    sendToWorker(worker, socket, triedWorkerIds) {
        this.metrics.connectionDispatched(this.loadTable.score(worker.id));
        this.loadTable.recordDispatch(worker.id);
        const pending = this.pendingHandOffs.get(worker.id) || new Map();
        pending.set(socket, triedWorkerIds);
        this.pendingHandOffs.set(worker.id, pending);
        // The callback runs once the message is written to the channel, not when the worker takes
        // the socket. Without `keepOpen`, Node closes the primary's copy once the worker
        // acknowledges it, so nothing is left to release on success. (Closing it sooner resets a
        // connection a blocked worker has not taken yet.)
        worker.send({ type: CLUSTER_MESSAGE_TYPES.CONNECTION }, socket, (error) => {
            if (!pending.delete(socket)) {
                // already handled when the worker exited
                return;
            }
            if (this.loadTable.isDraining(worker.id)) {
                this.confirmDrainIfHandedOver(worker);
            }
            if (!error) {
                return;
            }
            // The worker never received it, so it must not count against the worker's score.
            this.loadTable.cancelDispatch(worker.id);
            if (error.code === IPC_CHANNEL_CLOSED_ERROR_CODE) {
                this.stopSendingTo(worker.id);
            }
            const retried = this.retryHandOff(
                socket,
                worker.id,
                triedWorkerIds,
                CLUSTER_HAND_OFF_RETRY_REASON.SEND_FAILED
            );
            this.logThrottled('sendFailed', 'Failed to hand a connection to a worker', {
                workerId: worker.id,
                error: error.message,
                code: error.code,
                retried
            });
        });
    }

    /**
     * Offers a socket whose hand-off failed to another worker, or closes it when that is not safe
     * or no worker is left. Safe only while the primary still holds the socket's descriptor (a
     * failed send, or one still queued when its worker exited): a worker cannot have read from a
     * descriptor it never received, so a retried request is never seen by two workers.
     * @param {import('net').Socket} socket
     * @param {number} failedWorkerId
     * @param {Set<number>} triedWorkerIds see handOff
     * @param {string} reason one of CLUSTER_HAND_OFF_RETRY_REASON, counted as retried or, if it is
     *  closed, as dropped
     * @returns {boolean} whether another worker was sent the socket
     */
    retryHandOff(socket, failedWorkerId, triedWorkerIds, reason) {
        triedWorkerIds.add(failedWorkerId);
        if (holdsUnsentHandle(socket) && this.handOff(socket, triedWorkerIds)) {
            this.metrics.connectionRetried(reason);
            return true;
        }
        this.dropConnection(socket, reason);
        return false;
    }

    /**
     * Tells a draining worker that no connection sent to it is still on its way, once that is
     * true. Draining workers get no new connections, so this sends at most once per worker: when
     * DRAINING arrives with nothing pending, or when the last pending hand-off completes.
     * @param {import('cluster').Worker} worker
     */
    confirmDrainIfHandedOver(worker) {
        const pending = this.pendingHandOffs.get(worker.id);
        if ((pending && pending.size > 0) || !worker.isConnected()) {
            return;
        }
        worker.send({ type: CLUSTER_MESSAGE_TYPES.DRAIN_CONFIRMED }, (error) => {
            if (error && error.code !== IPC_CHANNEL_CLOSED_ERROR_CODE) {
                // the worker then waits until its shutdown timeout before it exits
                this.logThrottled('drainConfirmFailed', 'Failed to confirm draining to a worker', {
                    workerId: worker.id,
                    error: error.message,
                    code: error.code
                });
            }
        });
    }

    /**
     * Counts connections already written to a worker that exited before reporting it received
     * them. Node calls back for those when they are written, so they are no longer pending and
     * cannot be retried: the worker may have read them. One the worker never took is reset (see
     * closeUnacknowledgedHandOff); one it took but had not reported yet was being served when it
     * died, or finished within the last report interval. The primary cannot tell them apart, so
     * they are counted together, as connections that may be lost.
     * @param {number} workerId
     * @param {number} notYetReceived the worker's connectionsNotYetReceived before it was removed
     */
    recordUnconfirmedHandOffs(workerId, notYetReceived) {
        const pending = this.pendingHandOffs.get(workerId);
        const written = notYetReceived - (pending ? pending.size : 0);
        if (written <= 0) {
            return;
        }
        this.metrics.connectionsUnconfirmed(written);
        this.logThrottled(
            'workerExitedWithUnconfirmedHandOffs',
            'A worker exited before reporting connections written to it; they may be lost',
            {
                workerId,
                connections: written
            }
        );
    }

    /**
     * Hands the sockets still queued for a worker that has exited to other workers, or closes
     * them. Node never calls back for them, so without this the client would wait until it times
     * out. Node writes a worker one socket at a time, after it acknowledged the previous one, so
     * the queued ones never reached it.
     * @param {number} workerId
     */
    retryPendingHandOffs(workerId) {
        const pending = this.pendingHandOffs.get(workerId);
        this.pendingHandOffs.delete(workerId);
        if (!pending || pending.size === 0) {
            return;
        }
        const handOffs = [...pending];
        // emptied so a send callback that still runs for one of them sees it as already handled
        pending.clear();
        let retried = 0;
        for (const [socket, triedWorkerIds] of handOffs) {
            if (
                this.retryHandOff(
                    socket,
                    workerId,
                    triedWorkerIds,
                    CLUSTER_HAND_OFF_RETRY_REASON.WORKER_EXITED
                )
            ) {
                retried += 1;
            }
        }
        this.logThrottled(
            'workerExitedWithPendingHandOffs',
            'A worker exited before taking connections sent to it',
            {
                workerId,
                connections: handOffs.length,
                retried
            }
        );
    }

    /**
     * Closes a connection the primary could not get served, and counts it.
     * @param {import('net').Socket} socket
     * @param {string} reason one of CLUSTER_CONNECTION_DROP_REASON
     */
    dropConnection(socket, reason) {
        socket.destroy();
        this.metrics.connectionDropped(reason);
    }

    /**
     * Logs at most once per interval per key, with the number of occurrences since the last log.
     * @param {string} key
     * @param {string} message
     * @param {Object} args details of the latest occurrence
     */
    logThrottled(key, message, args) {
        const state = this.throttledLogs.get(key) || { count: 0, lastLoggedAt: -Infinity };
        state.count += 1;
        const now = this.now();
        if (now - state.lastLoggedAt >= THROTTLED_LOG_INTERVAL_MS) {
            this.log(message, { ...args, occurrences: state.count });
            state.count = 0;
            state.lastLoggedAt = now;
        }
        this.throttledLogs.set(key, state);
    }
}

module.exports = {
    ConnectionDispatcher
};
