'use strict';

const { EventEmitter } = require('events');
const net = require('net');
const path = require('path');
const { fork: forkProcess } = require('child_process');
const { describe, test, expect, jest: jestObj, beforeEach, afterEach } = require('@jest/globals');
const { ConnectionDispatcher } = require('../../../../utils/cluster/connectionDispatcher');
const { WorkerLoadTable } = require('../../../../utils/cluster/workerLoadTable');
const {
    CLUSTER_MESSAGE_TYPES,
    CLUSTER_CONNECTION_DROP_REASON
} = require('../../../../utils/cluster/clusterDispatchConstants');

/**
 * Stands in for cluster.Worker: the IPC channel to a worker process is the external boundary.
 */
class FakeWorker {
    constructor(id) {
        this.id = id;
        this.process = { pid: 1000 + id };
        this.connected = true;
        this.sent = [];
        this.sendError = null;
        /** when set, send callbacks wait here instead of running, like a queued hand-off */
        this.heldCallbacks = null;
    }

    isConnected() {
        return this.connected;
    }

    send(message, ...rest) {
        // like Node's worker.send(message[, handle[, options]][, callback])
        const callback = rest.pop();
        const [handle, options] = rest;
        this.sent.push({ message, handle, options });
        if (this.heldCallbacks) {
            this.heldCallbacks.push(callback);
            return;
        }
        callback(this.sendError);
    }
}

/**
 * A paused socket in the primary. `_handle` is what Node clears once it has written the
 * descriptor to a worker; set it to null to stand for a socket a worker may already have.
 */
const fakeSocket = () => {
    const socket = new EventEmitter();
    socket._handle = {};
    socket.destroyed = false;
    socket.destroy = jestObj.fn(() => {
        socket.destroyed = true;
    });
    return socket;
};

const ipcChannelClosed = () =>
    Object.assign(new Error('Channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' });

/**
 * @param {FakeWorker} worker
 * @param {string} type one of CLUSTER_MESSAGE_TYPES
 * @returns {Array<{message: Object, handle: unknown}>} what was sent to the worker with that type
 */
const sentOfType = (worker, type) => worker.sent.filter(({ message }) => message.type === type);
/** @param {FakeWorker} worker */
const connectionsSentTo = (worker) => sentOfType(worker, CLUSTER_MESSAGE_TYPES.CONNECTION);
/** @param {FakeWorker} worker */
const drainConfirmationsSentTo = (worker) =>
    sentOfType(worker, CLUSTER_MESSAGE_TYPES.DRAIN_CONFIRMED);

const draining = { type: CLUSTER_MESSAGE_TYPES.DRAINING };

const loadReport = (inFlight) => ({
    type: CLUSTER_MESSAGE_TYPES.LOAD_REPORT,
    inFlight,
    connectionsReceived: 0
});

describe('ConnectionDispatcher', () => {
    let cluster;
    let log;
    let metrics;
    let now;
    let dispatcher;

    const fork = (id) => {
        const worker = new FakeWorker(id);
        cluster.workers[id] = worker;
        cluster.emit('fork', worker);
        return worker;
    };

    beforeEach(() => {
        cluster = new EventEmitter();
        cluster.workers = {};
        log = jestObj.fn();
        metrics = {
            connectionDispatched: jestObj.fn(),
            connectionDropped: jestObj.fn(),
            connectionRetried: jestObj.fn(),
            connectionsUnconfirmed: jestObj.fn()
        };
        now = 0;
        dispatcher = new ConnectionDispatcher({
            cluster,
            net,
            loadTable: new WorkerLoadTable({
                reportIntervalMs: 25,
                blockedMsPerRequest: 10,
                now: () => now
            }),
            port: 0,
            log,
            metrics,
            random: () => 0,
            now: () => now
        });
        dispatcher.trackWorkers();
    });

    test('sends the socket to the worker with the fewest in-flight requests', () => {
        const busy = fork(1);
        const idle = fork(2);
        cluster.emit('message', busy, loadReport(4));
        cluster.emit('message', idle, loadReport(1));
        const socket = fakeSocket();

        dispatcher.dispatch(socket);

        expect(busy.sent).toHaveLength(0);
        expect(idle.sent).toEqual([
            { message: { type: CLUSTER_MESSAGE_TYPES.CONNECTION }, handle: socket }
        ]);
        expect(socket.destroy).not.toHaveBeenCalled();
    });

    test('logs each forked worker with its pid and slot, which the gauges are labelled by', () => {
        fork(1);
        fork(2);

        expect(log.mock.calls).toEqual([
            ['Cluster worker forked', { workerId: 1, pid: 1001, slot: 0 }],
            ['Cluster worker forked', { workerId: 2, pid: 1002, slot: 1 }]
        ]);
    });

    test('gives a worker forked after another exits the slot it freed', () => {
        fork(1);
        const exited = fork(2);
        cluster.emit('exit', exited);
        log.mockClear();

        fork(3);

        expect(log).toHaveBeenCalledWith('Cluster worker forked', {
            workerId: 3,
            pid: 1003,
            slot: 1
        });
    });

    test('stops sending to a worker once it reports draining', () => {
        const drainingWorker = fork(1);
        const other = fork(2);
        cluster.emit('message', drainingWorker, loadReport(0));
        cluster.emit('message', other, loadReport(9));
        cluster.emit('message', drainingWorker, draining);

        dispatcher.dispatch(fakeSocket());

        expect(connectionsSentTo(drainingWorker)).toHaveLength(0);
        expect(connectionsSentTo(other)).toHaveLength(1);
    });

    test('confirms draining at once when no connection is on its way to the worker', () => {
        const worker = fork(1);
        cluster.emit('message', worker, loadReport(0));

        cluster.emit('message', worker, draining);

        expect(drainConfirmationsSentTo(worker)).toEqual([
            { message: { type: CLUSTER_MESSAGE_TYPES.DRAIN_CONFIRMED }, handle: undefined }
        ]);
    });

    test('confirms draining only after the last connection sent to the worker is handed over', () => {
        const worker = fork(1);
        cluster.emit('message', worker, loadReport(0));
        worker.heldCallbacks = [];
        dispatcher.dispatch(fakeSocket());
        dispatcher.dispatch(fakeSocket());

        cluster.emit('message', worker, draining);
        expect(drainConfirmationsSentTo(worker)).toHaveLength(0);
        worker.heldCallbacks[0](null);
        expect(drainConfirmationsSentTo(worker)).toHaveLength(0);
        worker.heldCallbacks[1](null);

        expect(drainConfirmationsSentTo(worker)).toHaveLength(1);
        expect(worker.sent.at(-1).message.type).toBe(CLUSTER_MESSAGE_TYPES.DRAIN_CONFIRMED);
    });

    test.each([
        ['a closed channel, expected while the worker exits', 'ERR_IPC_CHANNEL_CLOSED', 0],
        ['any other error, which makes the worker wait for its timeout', 'EPIPE', 1]
    ])('failing to confirm draining: logs %s only when needed', (_name, code, expectedLogs) => {
        const worker = fork(1);
        cluster.emit('message', worker, loadReport(0));
        worker.sendError = Object.assign(new Error('send failed'), { code });

        cluster.emit('message', worker, draining);

        const logged = log.mock.calls.filter(
            ([message]) => message === 'Failed to confirm draining to a worker'
        );
        expect(logged).toHaveLength(expectedLogs);
    });

    test('skips a worker whose IPC channel is closed and tries the next one', () => {
        const disconnected = fork(1);
        const healthy = fork(2);
        cluster.emit('message', disconnected, loadReport(0));
        cluster.emit('message', healthy, loadReport(3));
        disconnected.connected = false;

        dispatcher.dispatch(fakeSocket());

        expect(disconnected.sent).toHaveLength(0);
        expect(healthy.sent).toHaveLength(1);
        expect(log).toHaveBeenCalledWith(
            'Stopped sending connections to a worker whose IPC channel is closed',
            { workerId: 1, occurrences: 1 }
        );
    });

    test.each([
        ['no worker has reported yet', () => fork(1)],
        [
            'every worker exited',
            () => {
                const worker = fork(1);
                cluster.emit('message', worker, loadReport(0));
                cluster.emit('exit', worker);
            }
        ]
    ])('closes the connection when %s', (_name, arrange) => {
        arrange();
        const socket = fakeSocket();

        dispatcher.dispatch(socket);

        expect(socket.destroy).toHaveBeenCalledTimes(1);
        expect(metrics.connectionDropped).toHaveBeenCalledWith(
            CLUSTER_CONNECTION_DROP_REASON.NO_WORKER
        );
    });

    test('closes the socket when the hand-off to the worker fails', () => {
        const worker = fork(1);
        cluster.emit('message', worker, loadReport(0));
        worker.sendError = Object.assign(new Error('channel closed'), { code: 'EPIPE' });
        const socket = fakeSocket();

        dispatcher.dispatch(socket);

        expect(socket.destroy).toHaveBeenCalledTimes(1);
        expect(metrics.connectionDropped).toHaveBeenCalledWith(
            CLUSTER_CONNECTION_DROP_REASON.SEND_FAILED
        );
        expect(metrics.connectionRetried).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith('Failed to hand a connection to a worker', {
            workerId: 1,
            error: 'channel closed',
            code: 'EPIPE',
            retried: false,
            occurrences: 1
        });
    });

    test('logs dropped connections at most once per interval, with the count', () => {
        for (let i = 0; i < 3; i++) {
            dispatcher.dispatch(fakeSocket());
        }
        now = 5000;
        dispatcher.dispatch(fakeSocket());

        expect(log.mock.calls).toEqual([
            ['No worker available; closed incoming connections', { workers: 0, occurrences: 1 }],
            ['No worker available; closed incoming connections', { workers: 0, occurrences: 3 }]
        ]);
    });

    test('ignores worker messages that are not its own', () => {
        const worker = fork(1);

        cluster.emit('message', worker, 'plain string');
        // a valid report shape under another type must not make the worker ready
        cluster.emit('message', worker, {
            type: 'someone-else',
            inFlight: 0,
            connectionsReceived: 0
        });

        const socket = fakeSocket();
        dispatcher.dispatch(socket);
        expect(socket.destroy).toHaveBeenCalled();
    });

    test('does not charge a worker for a connection whose hand-off failed', () => {
        const failing = fork(1);
        const other = fork(2);
        cluster.emit('message', failing, loadReport(0));
        cluster.emit('message', other, loadReport(1));
        failing.sendError = new Error('EPIPE');
        dispatcher.dispatch(fakeSocket());
        failing.sendError = null;

        dispatcher.dispatch(fakeSocket());

        // the failed one was retried on worker 2; worker 1 is charged only for the second
        // connection (without the rollback it would score 2)
        expect(failing.sent).toHaveLength(2);
        expect(other.sent).toHaveLength(1);
        expect(dispatcher.loadTable.score(failing.id)).toBe(1);
    });

    test('logs a rejected load report, because that worker would otherwise never get traffic', () => {
        const worker = fork(1);

        cluster.emit('message', worker, { type: CLUSTER_MESSAGE_TYPES.LOAD_REPORT, inFlight: -1 });

        expect(log).toHaveBeenCalledWith('Ignored an invalid worker load report', {
            workerId: 1,
            occurrences: 1
        });
    });

    test.each([
        ['a client reset is expected and not logged', 'ECONNRESET', 0],
        ['any other socket error is logged', 'ENOTCONN', 1]
    ])('error on the primary copy of a socket: %s', (_name, code, expectedLogs) => {
        const worker = fork(1);
        cluster.emit('message', worker, loadReport(0));
        const socket = fakeSocket();
        dispatcher.dispatch(socket);
        log.mockClear();

        expect(() => socket.emit('error', Object.assign(new Error(code), { code }))).not.toThrow();
        expect(log).toHaveBeenCalledTimes(expectedLogs);
    });

    test('listens with Nagle disabled, as http.Server does for the sockets it accepts', async () => {
        const createServer = jestObj.fn(net.createServer);
        const withSpy = new ConnectionDispatcher({
            cluster,
            net: { createServer },
            loadTable: new WorkerLoadTable({ reportIntervalMs: 25, blockedMsPerRequest: 10 }),
            port: 0,
            log,
            metrics
        });

        await withSpy.listenAsync();
        await withSpy.closeAsync();

        expect(createServer).toHaveBeenCalledWith(
            expect.objectContaining({ pauseOnConnect: true, noDelay: true }),
            expect.any(Function)
        );
    });

    test('at shutdown, closes the listener once every worker is draining, so late clients are refused', async () => {
        await dispatcher.listenAsync();
        const first = fork(1);
        const second = fork(2);
        cluster.emit('message', first, loadReport(0));
        cluster.emit('message', second, loadReport(0));

        dispatcher.closeOnceWorkersDrain();
        cluster.emit('message', first, draining);
        expect(dispatcher.server).not.toBeNull();
        cluster.emit('message', second, draining);

        expect(dispatcher.server).toBeNull();
    });

    test('at shutdown, closes the listener when the only worker left has lost its IPC channel', async () => {
        await dispatcher.listenAsync();
        const worker = fork(1);
        cluster.emit('message', worker, loadReport(0));
        dispatcher.closeOnceWorkersDrain();
        expect(dispatcher.server).not.toBeNull();
        worker.connected = false;

        dispatcher.dispatch(fakeSocket());

        expect(dispatcher.server).toBeNull();
    });

    test('keeps the listener open when every worker drains before shutdown starts', async () => {
        await dispatcher.listenAsync();
        const worker = fork(1);
        cluster.emit('message', worker, loadReport(0));

        cluster.emit('message', worker, draining);

        expect(dispatcher.server).not.toBeNull();
        await dispatcher.closeAsync();
    });

    test('at shutdown, closes the listener only after the last worker exits', async () => {
        await dispatcher.listenAsync();
        const first = fork(1);
        const second = fork(2);

        dispatcher.closeOnceWorkersDrain();
        cluster.emit('exit', first);
        expect(dispatcher.server).not.toBeNull();
        cluster.emit('exit', second);

        expect(dispatcher.server).toBeNull();
    });

    test('at shutdown with no worker left, closes the listener at once', async () => {
        await dispatcher.listenAsync();

        dispatcher.closeOnceWorkersDrain();

        expect(dispatcher.server).toBeNull();
    });

    describe('listening once the first worker is ready', () => {
        /** A dispatcher with its own load table, for tests that need a different net or port */
        const createDispatcher = ({ netImpl = net, port = 0 } = {}) => {
            const created = new ConnectionDispatcher({
                cluster,
                net: netImpl,
                loadTable: new WorkerLoadTable({ reportIntervalMs: 25, blockedMsPerRequest: 10 }),
                port,
                log,
                metrics
            });
            created.trackWorkers();
            return created;
        };

        test('does not listen before a worker has reported', async () => {
            const listening = dispatcher.listenWhenWorkerReadyAsync();
            fork(1);

            expect(dispatcher.server).toBeNull();

            cluster.emit('message', cluster.workers[1], loadReport(0));
            await listening;
            await dispatcher.closeAsync();
        });

        test('starts listening on the first valid load report and resolves with the address', async () => {
            const listening = dispatcher.listenWhenWorkerReadyAsync();
            const worker = fork(1);

            cluster.emit('message', worker, loadReport(0));
            const address = await listening;

            expect(dispatcher.server).not.toBeNull();
            expect(address.port).toBeGreaterThan(0);
            expect(log).toHaveBeenCalledWith(
                'Connection dispatcher listening: first worker is ready',
                { port: address.port }
            );
            await dispatcher.closeAsync();
        });

        test('listens at once when a worker is already ready', async () => {
            const worker = fork(1);
            cluster.emit('message', worker, loadReport(0));

            await dispatcher.listenWhenWorkerReadyAsync();

            expect(dispatcher.server).not.toBeNull();
            await dispatcher.closeAsync();
        });

        test('ignores an invalid load report', () => {
            dispatcher.listenWhenWorkerReadyAsync();
            const worker = fork(1);

            cluster.emit('message', worker, { type: CLUSTER_MESSAGE_TYPES.LOAD_REPORT, inFlight: 'x' });

            expect(dispatcher.server).toBeNull();
        });

        test('listens only once however many workers report', async () => {
            const createServer = jestObj.fn(net.createServer);
            const counting = createDispatcher({ netImpl: { createServer } });
            const listening = counting.listenWhenWorkerReadyAsync();
            const first = fork(1);
            const second = fork(2);

            cluster.emit('message', first, loadReport(0));
            cluster.emit('message', second, loadReport(0));
            cluster.emit('message', first, loadReport(1));
            await listening;

            expect(createServer).toHaveBeenCalledTimes(1);
            await counting.closeAsync();
        });

        test('never listens when shutdown starts before a worker is ready', async () => {
            const listening = dispatcher.listenWhenWorkerReadyAsync();
            const worker = fork(1);

            dispatcher.closeOnceWorkersDrain();
            cluster.emit('message', worker, loadReport(0));

            await expect(listening).resolves.toBeNull();
            expect(dispatcher.server).toBeNull();
        });

        test('rejects when the port is already in use', async () => {
            const occupier = net.createServer();
            await new Promise((resolve) => occupier.listen(0, resolve));
            try {
                const busy = createDispatcher({ port: occupier.address().port });
                const listening = busy.listenWhenWorkerReadyAsync();

                cluster.emit('message', fork(1), loadReport(0));

                await expect(listening).rejects.toMatchObject({ code: 'EADDRINUSE' });
            } finally {
                await new Promise((resolve) => occupier.close(resolve));
            }
        });

        test('logs once that it is waiting when no worker is ready yet', () => {
            dispatcher.listenWhenWorkerReadyAsync();

            expect(log).toHaveBeenCalledWith(
                'Connection dispatcher waiting for the first worker before listening',
                { port: 0 }
            );
        });
    });

    test('listenAsync rejects when the port is already in use', async () => {
        const occupier = net.createServer();
        await new Promise((resolve) => occupier.listen(0, resolve));
        try {
            const busy = new ConnectionDispatcher({
                cluster,
                net,
                loadTable: new WorkerLoadTable({ reportIntervalMs: 25, blockedMsPerRequest: 10 }),
                port: occupier.address().port,
                log,
                metrics
            });

            await expect(busy.listenAsync()).rejects.toMatchObject({ code: 'EADDRINUSE' });
        } finally {
            await new Promise((resolve) => occupier.close(resolve));
        }
    });

    test('closeAsync logs a failure to close the listener and still resolves', async () => {
        const occupier = net.createServer();
        await new Promise((resolve) => occupier.listen(0, resolve));
        try {
            const busy = new ConnectionDispatcher({
                cluster,
                net,
                loadTable: new WorkerLoadTable({ reportIntervalMs: 25, blockedMsPerRequest: 10 }),
                port: occupier.address().port,
                log,
                metrics
            });
            // the listener never starts, so closing it fails with ERR_SERVER_NOT_RUNNING
            await expect(busy.listenAsync()).rejects.toMatchObject({ code: 'EADDRINUSE' });

            await busy.closeAsync();

            expect(log).toHaveBeenCalledWith(
                'Connection dispatcher failed to close its listener',
                expect.objectContaining({ code: 'ERR_SERVER_NOT_RUNNING' })
            );
        } finally {
            await new Promise((resolve) => occupier.close(resolve));
        }
    });

    test('closes connections still queued for a worker that exits, and counts them as worker_exited', () => {
        const worker = fork(1);
        cluster.emit('message', worker, loadReport(0));
        worker.heldCallbacks = [];
        const acknowledged = fakeSocket();
        const queued = [fakeSocket(), fakeSocket()];
        dispatcher.dispatch(acknowledged);
        queued.forEach((socket) => dispatcher.dispatch(socket));
        // the first hand-off was acknowledged; Node drops the queued ones without a callback
        worker.heldCallbacks[0](null);

        cluster.emit('exit', worker);

        expect(acknowledged.destroy).not.toHaveBeenCalled();
        queued.forEach((socket) => expect(socket.destroy).toHaveBeenCalledTimes(1));
        expect(metrics.connectionDropped.mock.calls).toEqual([
            [CLUSTER_CONNECTION_DROP_REASON.WORKER_EXITED],
            [CLUSTER_CONNECTION_DROP_REASON.WORKER_EXITED]
        ]);
        expect(log).toHaveBeenCalledWith(
            'A worker exited before taking connections sent to it',
            expect.objectContaining({ workerId: 1, connections: 2, retried: 0 })
        );
    });

    test('does not count a queued connection twice when its callback runs after the worker exits', () => {
        const worker = fork(1);
        cluster.emit('message', worker, loadReport(0));
        worker.heldCallbacks = [];
        const socket = fakeSocket();
        dispatcher.dispatch(socket);

        cluster.emit('exit', worker);
        worker.heldCallbacks[0](
            Object.assign(new Error('channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' })
        );

        expect(socket.destroy).toHaveBeenCalledTimes(1);
        expect(metrics.connectionDropped).toHaveBeenCalledTimes(1);
    });

    describe('retrying a failed hand-off on another worker', () => {
        /** two ready workers; the first is idle, so it is picked first */
        const forkTwo = () => {
            const first = fork(1);
            const second = fork(2);
            cluster.emit('message', first, loadReport(0));
            cluster.emit('message', second, loadReport(3));
            return { first, second };
        };

        test('sends the socket to another worker when the hand-off fails, and stops using a worker whose channel closed', () => {
            const { first, second } = forkTwo();
            first.sendError = ipcChannelClosed();
            const socket = fakeSocket();

            dispatcher.dispatch(socket);
            dispatcher.dispatch(fakeSocket());

            expect(connectionsSentTo(second).map(({ handle }) => handle)[0]).toBe(socket);
            expect(metrics.connectionRetried).toHaveBeenCalledWith(
                CLUSTER_CONNECTION_DROP_REASON.SEND_FAILED
            );
            expect(metrics.connectionDropped).not.toHaveBeenCalled();
            // the second connection skips worker 1 although it has the lower score
            expect(connectionsSentTo(first)).toHaveLength(1);
            expect(connectionsSentTo(second)).toHaveLength(2);
        });

        test('offers a socket to each worker at most once, then closes it as send_failed', () => {
            const { first, second } = forkTwo();
            first.sendError = new Error('first failed');
            second.sendError = new Error('second failed');
            const socket = fakeSocket();

            dispatcher.dispatch(socket);

            expect(connectionsSentTo(first)).toHaveLength(1);
            expect(connectionsSentTo(second)).toHaveLength(1);
            expect(metrics.connectionRetried).toHaveBeenCalledTimes(1);
            expect(socket.destroy).toHaveBeenCalledTimes(1);
            expect(metrics.connectionDropped.mock.calls).toEqual([
                [CLUSTER_CONNECTION_DROP_REASON.SEND_FAILED]
            ]);
        });

        test('hands connections still queued for a worker that exits to another worker', () => {
            const { first, second } = forkTwo();
            first.heldCallbacks = [];
            const acknowledged = fakeSocket();
            const queued = [fakeSocket(), fakeSocket()];
            dispatcher.dispatch(acknowledged);
            // keep worker 1 the least busy so the queued ones go to it too
            cluster.emit('message', second, loadReport(9));
            queued.forEach((socket) => dispatcher.dispatch(socket));
            first.heldCallbacks[0](null);

            delete cluster.workers[first.id];
            cluster.emit('exit', first);

            expect(connectionsSentTo(second).map(({ handle }) => handle)).toEqual(queued);
            // the written one is the worker's now; the primary closed its own copy
            [acknowledged, ...queued].forEach((socket) =>
                expect(socket.destroy).not.toHaveBeenCalled()
            );
            expect(metrics.connectionRetried.mock.calls).toEqual([
                [CLUSTER_CONNECTION_DROP_REASON.WORKER_EXITED],
                [CLUSTER_CONNECTION_DROP_REASON.WORKER_EXITED]
            ]);
            expect(metrics.connectionDropped).not.toHaveBeenCalled();
            // the acknowledged one was written but never reported received
            expect(metrics.connectionsUnconfirmed).toHaveBeenCalledWith(1);
            expect(log).toHaveBeenCalledWith(
                'A worker exited before taking connections sent to it',
                expect.objectContaining({ workerId: 1, connections: 2, retried: 2 })
            );
        });

        test('closes a socket whose send failed after the descriptor was written, instead of sending it again', () => {
            const { first, second } = forkTwo();
            const socket = fakeSocket();
            first.send = (message, handle, callback) => {
                first.sent.push({ message, handle });
                // Node clears the handle when it writes the descriptor; the worker may have it
                handle._handle = null;
                callback(new Error('write EPIPE'));
            };

            dispatcher.dispatch(socket);

            expect(connectionsSentTo(second)).toHaveLength(0);
            expect(socket.destroy).toHaveBeenCalledTimes(1);
            expect(metrics.connectionRetried).not.toHaveBeenCalled();
            expect(metrics.connectionDropped.mock.calls).toEqual([
                [CLUSTER_CONNECTION_DROP_REASON.SEND_FAILED]
            ]);
        });

        test('logs and counts as unconfirmed, but does not retry or drop, a connection written to a worker that exits before reporting it', () => {
            const { first, second } = forkTwo();
            const socket = fakeSocket();
            // the send callback runs once the message is written, as in Node
            dispatcher.dispatch(socket);

            delete cluster.workers[first.id];
            cluster.emit('exit', first);

            expect(connectionsSentTo(second)).toHaveLength(0);
            expect(socket.destroy).not.toHaveBeenCalled();
            expect(metrics.connectionRetried).not.toHaveBeenCalled();
            expect(metrics.connectionDropped).not.toHaveBeenCalled();
            expect(metrics.connectionsUnconfirmed).toHaveBeenCalledWith(1);
            expect(log).toHaveBeenCalledWith(
                'A worker exited before reporting connections written to it; they may be lost',
                { workerId: 1, connections: 1, occurrences: 1 }
            );
        });

        test('does not log connections a worker reported receiving before it exited', () => {
            const { first } = forkTwo();
            dispatcher.dispatch(fakeSocket());
            cluster.emit('message', first, { ...loadReport(1), connectionsReceived: 1 });

            delete cluster.workers[first.id];
            cluster.emit('exit', first);

            expect(log).not.toHaveBeenCalledWith(
                'A worker exited before reporting connections written to it; they may be lost',
                expect.anything()
            );
            expect(metrics.connectionsUnconfirmed).not.toHaveBeenCalled();
        });

        test('closes the descriptor Node keeps for a hand-off its exited worker never acknowledged', () => {
            const { first } = forkTwo();
            const handle = { close: jestObj.fn() };
            first.process._pendingMessage = { handle };

            delete cluster.workers[first.id];
            cluster.emit('exit', first);

            expect(handle.close).toHaveBeenCalledTimes(1);
            expect(first.process._pendingMessage).toBeNull();
        });

        test('closes a queued connection that was already closed instead of sending it to another worker', () => {
            const { first, second } = forkTwo();
            first.heldCallbacks = [];
            const queued = fakeSocket();
            dispatcher.dispatch(queued);
            queued.destroyed = true;

            delete cluster.workers[first.id];
            cluster.emit('exit', first);

            expect(connectionsSentTo(second)).toHaveLength(0);
            expect(metrics.connectionRetried).not.toHaveBeenCalled();
            expect(metrics.connectionDropped.mock.calls).toEqual([
                [CLUSTER_CONNECTION_DROP_REASON.WORKER_EXITED]
            ]);
        });

        test('ignores the callback of a queued hand-off that was already retried after its worker exited', () => {
            const { first, second } = forkTwo();
            first.heldCallbacks = [];
            const socket = fakeSocket();
            dispatcher.dispatch(socket);
            delete cluster.workers[first.id];
            cluster.emit('exit', first);

            first.heldCallbacks[0](ipcChannelClosed());

            expect(connectionsSentTo(second)).toHaveLength(1);
            expect(metrics.connectionRetried).toHaveBeenCalledTimes(1);
            expect(metrics.connectionDropped).not.toHaveBeenCalled();
            expect(socket.destroy).not.toHaveBeenCalled();
        });
    });
});

/**
 * The retry decision reads `socket._handle` (see holdsUnsentHandle). This pins the Node
 * behaviour it relies on, so a Node upgrade that changes it fails here.
 */
describe('Node IPC socket hand-off, as ConnectionDispatcher relies on it', () => {
    const BLOCK_MS = 500;
    /** one written to the blocked process, the rest queued behind it */
    const SOCKETS = 3;
    let child;
    let server;
    const clients = [];
    const accepted = [];

    afterEach(() => {
        [...clients, ...accepted].forEach((socket) => socket.destroy());
        clients.length = 0;
        accepted.length = 0;
        if (child && child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL');
        }
        // Stops listening at once. Its callback would wait for the dead child to report its
        // connections, so it is not awaited.
        if (server) {
            server.close();
        }
    });

    test('clears the handle of a socket written to a blocked process, keeps it on the ones queued behind it, calls back only for the written one, and keeps its descriptor after the process exits', async () => {
        child = forkProcess(path.join(__dirname, 'fixtures', 'blockingIpcChild.js'));
        await new Promise((resolve) => child.once('message', resolve));
        server = net.createServer({ pauseOnConnect: true }, (socket) => {
            socket.on('error', () => {});
            accepted.push(socket);
        });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        for (let i = 0; i < SOCKETS; i++) {
            const client = net.connect(server.address().port, '127.0.0.1');
            client.on('error', () => {});
            clients.push(client);
        }
        while (accepted.length < SOCKETS) {
            await new Promise((resolve) => setImmediate(resolve));
        }
        const exited = new Promise((resolve) => child.once('exit', resolve));
        child.send({ type: 'block', ms: BLOCK_MS });
        const calledBack = [];

        accepted.forEach((socket, i) =>
            child.send({ type: 'connection' }, socket, (error) => calledBack.push({ i, error }))
        );
        const handlesAfterSend = accepted.map((socket) => Boolean(socket._handle));
        await exited;

        expect(handlesAfterSend).toEqual([false, ...Array(SOCKETS - 1).fill(true)]);
        expect(calledBack).toEqual([{ i: 0, error: null }]);
        expect(accepted.map((socket) => Boolean(socket._handle))).toEqual([
            false,
            ...Array(SOCKETS - 1).fill(true)
        ]);
        // Node still holds the written one's descriptor, so its client has not been closed
        expect(child._pendingMessage).toEqual(expect.objectContaining({ handle: expect.anything() }));
        const writtenClosed = new Promise((resolve) => clients[0].once('close', resolve));
        child._pendingMessage.handle.close();
        await writtenClosed;
    });
});
