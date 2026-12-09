const http = require('http');
const { createTerminus } = require('@godaddy/terminus');
const { createApp } = require('./app');
const { fhirServerConfig } = require('./config');
const { logError, logInfo } = require('./operations/common/logging');
const { logSystemEventAsync } = require('./operations/common/systemEventLogging');
const { getImageVersion } = require('./utils/getImageVersion');
const { trackInFlightRequests } = require('./utils/inFlightRequestTracker');
const { recordHttpServerInFlightRequestsChange } = require('./utils/metrics');
const { handleReadinessCheck } = require('./routeHandlers/probeChecker');
const {
    readCheckoutTimeoutExitSettings,
    readShutdownTimings,
    createCheckoutTimeoutTrackerFactory,
    createGracefulWorkerExit,
    exitWithRecordedCode
} = require('./utils/mongoCheckoutTimeoutTracker');
/**
 * To use uncaught error handlers, we need to import the file
 */
require('./middleware/errorHandler');

/**
 * @param {() => import('../utils/simpleContainer').SimpleContainer} fnGetContainer
 * @returns {Promise<void>}
 */
const flushBuffer = async (fnGetContainer) => {
    logInfo('Flushing buffer before exiting the process');
    /**
     * @type {import('../utils/simpleContainer').SimpleContainer}
     */
    const container = fnGetContainer();

    /**
     * @type {import('./utils/postRequestProcessor').PostRequestProcessor}
     */
    const postRequestProcessor = container.postRequestProcessor;
    await postRequestProcessor.waitTillAllRequestsDoneAsync({timeoutInSeconds: null});
    /**
     * @type {import('./dataLayer/postSaveProcessor').PostSaveProcessor}
     */
    const postSaveProcessor = container.postSaveProcessor;
    await postSaveProcessor.flushAsync();
    /**
     * @type {import('./utils/auditLogger').AuditLogger}
     */
    const auditLogger = container.auditLogger;
    await auditLogger.flushAsync();
    /**
     * @type {import('./utils/accessLogger').AccessLogger}
     */
    const accessLogger = container.accessLogger;
    await accessLogger.flushAsync();
};

/**
 * Creates the http server
 * @param {function (): SimpleContainer} fnGetContainer
 * @param {Object} [options]
 * @param {import('./utils/cluster/workerLoadReporter').WorkerLoadReporter} [options.workerLoadReporter]
 *  set when the cluster primary dispatches connections (CLUSTER_SCHEDULING=least_busy). The server
 *  then takes connections from the primary instead of listening on the service port.
 * @return {Promise<import('http').Server>}
 */
async function createServer (fnGetContainer, { workerLoadReporter } = {}) {
    const container = fnGetContainer();
    const { gracefulTimeoutMs, shutdownDelayMs, forceExitAfterMs } = readShutdownTimings(process.env);

    // A primary pool that keeps timing out on checkout is wedged; recycle this worker (see
    // utils/mongoCheckoutTimeoutTracker.js). The force-exit backstop allows the full graceful
    // path (shutdown delay + drain) plus slack for the buffer flush in onSignal.
    const checkoutTimeoutExitSettings = readCheckoutTimeoutExitSettings(process.env);
    const exitWorker = createGracefulWorkerExit({
        processRef: process,
        logError,
        forceExitAfterMs,
        setTimer: setTimeout
    });
    await container.mongoDatabaseManager.connectAsync({
        createCheckoutTimeoutTracker: createCheckoutTimeoutTrackerFactory({
            settings: checkoutTimeoutExitSettings,
            exitWorker,
            now: Date.now
        })
    });
    // Resolve eagerly so an invalid ClickPipe config (e.g. KAFKA_PRODUCER_COMPRESSION
    // typo) fails startup instead of the first write.
    container.kafkaClickPipeBulkWriteExecutor;
    // Same for the attachment scan settings: an invalid ATTACHMENT_SCAN_* value stops startup here.
    container.attachmentScanManager;

    const app = createApp({ fnGetContainer });

    const onListening = async () => {
        const image = process.env.DOCKER_IMAGE || '';
        await logSystemEventAsync({
            event: 'serverStartup',
            message: 'Server is up and running',
            args: { image, version: getImageVersion() }
        });
    };

    const server = http.createServer(app);
    trackInFlightRequests({ server, recordChange: recordHttpServerInFlightRequestsChange });
    if (workerLoadReporter) {
        // The primary owns the service port. Listening on a private loopback port (exclusive, so
        // it is not shared through the cluster primary) keeps the server in the listening state
        // that Terminus' graceful shutdown expects; nothing connects to it.
        server.listen({ port: 0, host: '127.0.0.1', exclusive: true }, onListening);
    } else {
        server.listen(fhirServerConfig.server.port, null, null, onListening);
    }

    // https://stackoverflow.com/questions/56606305/difference-between-keepalivetimeout-and-timeout
    // The number of milliseconds of inactivity a server needs to wait for additional incoming data, after it has
    // finished writing the last response, before a socket will be destroyed. If the server receives new data
    // before the keep-alive timeout has fired, it will reset the regular inactivity timeout, i.e., server.timeout.
    // A value of 0 will disable the keep-alive timeout behavior on incoming connections. A value of 0 makes the
    // http server behave similarly to Node.js versions prior to 8.0.0, which did not have a keep-alive timeout.
    // Timeout in milliseconds. Default: 5000 (5 seconds).
    server.keepAliveTimeout = process.env.KEEP_ALIVE_TIMEOUT ? parseInt(process.env.KEEP_ALIVE_TIMEOUT) : 10 * 60 * 1000;

    server.on('connection', function (socket) {
        // https://nodejs.org/api/net.html#net_socket_settimeout_timeout_callback
        // The number of milliseconds of inactivity before a socket is presumed to have timed out.
        // A value of 0 will disable the timeout behavior on incoming connections.
        socket.setTimeout(process.env.SOCKET_TIMEOUT ? parseInt(process.env.SOCKET_TIMEOUT) : 10 * 60 * 1000);
        socket.once('timeout', function () {
            logInfo('Socket timeout', {});
            socket.end();
        });
        socket.once('error', function (e) {
            logError('Socket error', { error: e, errMessage: e.message, stack: e.stack });
            socket.end();
        });
    });

    const options = {
        healthChecks: {
            '/ready': handleReadinessCheck
        },
        statusOkResponse: 'OK',
        statusError: 455,
        statusErrorResponse: 455,
        timeout: gracefulTimeoutMs, // number of milliseconds before forceful exiting
        signals: ['SIGTERM', 'SIGINT', 'SIGQUIT'], // array of signals to listen for relative to shutdown
        beforeShutdown: async () => {
            // https://github.com/godaddy/terminus?tab=readme-ov-file#how-to-set-terminus-up-with-kubernetes
            const serverShutdownDelay = shutdownDelayMs; // number of milliseconds before shutdown begin
            logInfo(`Server will begin shutdown in ${serverShutdownDelay / 1000} sec`, {});
            return new Promise((resolve) => {
                setTimeout(() => {
                    logInfo('Beginning shutdown of server', {});
                    // server stops accepting new requests after this point
                    if (workerLoadReporter) {
                        workerLoadReporter.markDraining();
                    }
                    resolve();
                }, serverShutdownDelay);
            });
        }, // called before the HTTP server starts its shutdown
        onSignal: async () => {
            if (workerLoadReporter) {
                // Connections from the cluster primary are not counted by server.close(), so
                // wait for their requests here, before flushing (see WorkerLoadReporter).
                const allClosed = await workerLoadReporter.waitForConnectionsToCloseAsync({
                    timeoutMs: gracefulTimeoutMs
                });
                if (!allClosed) {
                    logError('Connections from the cluster primary were still open at shutdown', {
                        openConnections: workerLoadReporter.openConnectionCount(),
                        drainConfirmed: workerLoadReporter.isDrainConfirmed(),
                        timeoutMs: gracefulTimeoutMs
                    });
                }
            }
            // for flushing dd-trace and sentry
            logInfo('Emitting beforeExit event');
            process.emit('beforeExit');
            await flushBuffer(fnGetContainer);
            logInfo('Disconnecting Kafka producer');
            await container.kafkaClient.disconnect();
            // V2 producer (AuditEvent ClickPipe and history produce); a no-op when V2 Kafka is disabled
            logInfo('Disconnecting Kafka V2 producer');
            await container.kafkaClientV2.disconnect();
        },
        onShutdown: () => {
            logInfo('Successfully shut down server', {});
            exitWithRecordedCode(process);
        }, // called right before exiting
        useExit0: true, // instead of sending the received signal again without being catched, the process will exit(0)
        logError // logger function to be called with errors. Example logger call: ('error happened during shutdown', error). See terminus.js for more details.
    };

    createTerminus(server, options);

    // Attach after Terminus so its request handling (health checks, shutdown tracking) also sees
    // the connections the primary sends.
    if (workerLoadReporter) {
        workerLoadReporter.attach(server);
    }

    return server;
}

module.exports = {
    createServer
};
