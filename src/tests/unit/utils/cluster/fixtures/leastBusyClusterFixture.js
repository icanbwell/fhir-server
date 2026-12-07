'use strict';

/**
 * Child-process fixture for leastBusyCluster.test.js: a real cluster primary and workers wired
 * the way src/index.js and src/server.js wire them under CLUSTER_SCHEDULING=least_busy, with a
 * stand-in request handler instead of the FHIR app (which needs MongoDB and Kafka).
 *
 * Prints one JSON line per event on stdout for the test to read:
 *   {event: 'listening', port}       the primary accepts connections
 *   {event: 'slowStarted', pid}      a worker is about to block on GET /slow
 *   {event: 'waitStarted', pid}      a worker started GET /wait
 *   {event: 'flushed', pid}          a worker's Terminus onSignal ran
 *   {event: 'workerExit', code}      a worker exited
 *   {event: 'dropped', reason}       the primary closed a connection without serving it
 *
 * GET /slow announces slowStarted, then holds the worker's event loop for 1 s; GET /slow-long does
 * the same for 3 s. GET /wait announces waitStarted and answers after 1 s without blocking, like a
 * request waiting on a database. Any other path answers at once. Every response carries the serving
 * worker's pid in x-worker-pid.
 */
const cluster = require('cluster');
const http = require('http');
const net = require('net');
const { createTerminus } = require('@godaddy/terminus');
const { WorkerLoadTable } = require('../../../../../utils/cluster/workerLoadTable');
const { ConnectionDispatcher } = require('../../../../../utils/cluster/connectionDispatcher');
const {
    WorkerLoadReporter,
    createIpcSender
} = require('../../../../../utils/cluster/workerLoadReporter');
const { CLUSTER_MESSAGE_TYPES } = require('../../../../../utils/cluster/clusterDispatchConstants');

const WORKERS = 3;
const REPORT_INTERVAL_MS = 25;
const SHUTDOWN_DELAY_MS = 300;
const SLOW_REQUEST_MS = 1000;
const LONG_SLOW_REQUEST_MS = 3000;
const WAIT_REQUEST_MS = 1000;

const emit = (event) => console.log(JSON.stringify(event));

if (cluster.isPrimary) {
    const dispatcher = new ConnectionDispatcher({
        cluster,
        net,
        loadTable: new WorkerLoadTable({
            reportIntervalMs: REPORT_INTERVAL_MS,
            blockedMsPerRequest: 10
        }),
        port: 0,
        log: () => {},
        metrics: {
            connectionDispatched: () => {},
            connectionDropped: (reason) => emit({ event: 'dropped', reason })
        }
    });
    dispatcher.trackWorkers();
    let readyWorkers = 0;
    cluster.on('message', (worker, message) => {
        // announce the port once every worker has reported, so no request is dropped at start
        if (message && message.type === CLUSTER_MESSAGE_TYPES.LOAD_REPORT && !worker.announced) {
            worker.announced = true;
            readyWorkers += 1;
            if (readyWorkers === WORKERS) {
                emit({ event: 'listening', port: dispatcher.server.address().port });
            }
        }
    });
    dispatcher.listenAsync().then(() => {
        for (let i = 0; i < WORKERS; i++) {
            cluster.fork();
        }
    });
    process.on('SIGTERM', () => {
        dispatcher.closeOnceWorkersDrain();
        for (const id in cluster.workers) {
            cluster.workers[id].process.kill('SIGTERM');
        }
    });
    cluster.on('exit', (worker, code) => {
        emit({ event: 'workerExit', code });
    });
} else {
    const reporter = new WorkerLoadReporter({
        channel: process,
        send: createIpcSender({ channel: process, logError: () => {} }),
        intervalMs: REPORT_INTERVAL_MS
    });
    const respond = (res) => {
        res.setHeader('x-worker-pid', String(process.pid));
        res.end('ok');
    };
    const server = http.createServer((req, res) => {
        if (req.url === '/wait') {
            emit({ event: 'waitStarted', pid: process.pid });
            setTimeout(() => respond(res), WAIT_REQUEST_MS);
            return;
        }
        const blockMs = { '/slow': SLOW_REQUEST_MS, '/slow-long': LONG_SLOW_REQUEST_MS }[req.url];
        if (blockMs === undefined) {
            respond(res);
            return;
        }
        emit({ event: 'slowStarted', pid: process.pid });
        // block on the next turn, so the event above has been written out first
        setImmediate(() => {
            const end = Date.now() + blockMs;
            while (Date.now() < end) {
                // hold the event loop, like a CPU-heavy request
            }
            respond(res);
        });
    });
    server.listen({ port: 0, host: '127.0.0.1', exclusive: true });
    createTerminus(server, {
        signals: ['SIGTERM'],
        timeout: 5000,
        useExit0: true,
        beforeShutdown: () =>
            new Promise((resolve) =>
                setTimeout(() => {
                    reporter.markDraining();
                    resolve();
                }, SHUTDOWN_DELAY_MS)
            ),
        onSignal: async () => {
            // as src/server.js does: server.close() does not wait for connections from the primary
            await reporter.waitForConnectionsToCloseAsync({ timeoutMs: 5000 });
            emit({ event: 'flushed', pid: process.pid });
        }
    });
    reporter.attach(server);
}
