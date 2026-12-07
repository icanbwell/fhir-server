'use strict';

const { EventEmitter } = require('events');
const net = require('net');
const { describe, test, expect, jest: jestObj, beforeEach } = require('@jest/globals');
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

    send(message, handleOrCallback, maybeCallback) {
        // like Node's worker.send: the handle is optional
        const [handle, callback] =
            typeof handleOrCallback === 'function'
                ? [undefined, handleOrCallback]
                : [handleOrCallback, maybeCallback];
        this.sent.push({ message, handle });
        if (this.heldCallbacks) {
            this.heldCallbacks.push(callback);
            return;
        }
        callback(this.sendError);
    }
}

const fakeSocket = () => {
    const socket = new EventEmitter();
    socket.destroy = jestObj.fn();
    return socket;
};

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
        metrics = { connectionDispatched: jestObj.fn(), connectionDropped: jestObj.fn() };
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
        expect(log).toHaveBeenCalledWith('Failed to hand a connection to a worker; closed it', {
            workerId: 1,
            error: 'channel closed',
            code: 'EPIPE',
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

        // without the rollback, worker 1 would score 1 (tied with worker 2) instead of 0
        expect(failing.sent).toHaveLength(2);
        expect(other.sent).toHaveLength(0);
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
            'A worker exited before taking connections sent to it; closed them',
            expect.objectContaining({ workerId: 1, connections: 2 })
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
});
