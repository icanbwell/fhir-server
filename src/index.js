/**
 * Implements the main function
 */
// Load the rest of the modules
const cluster = require('cluster');
const net = require('net');
const { monitorEventLoopDelay } = require('perf_hooks');
const { initSentry } = require('./utils/initSentry');
const { createServer } = require('./server');
const { createContainer } = require('./createContainer');
const { getCircularReplacer } = require('./utils/getCircularReplacer');
const { initialize } = require('./winstonInit');
const { fhirSchemaValidator } = require('./utils/fhirSchemaValidator');
const { fhirServerConfig } = require('./config');
const {
    CLUSTER_SCHEDULING_POLICIES,
    readClusterSchedulingConfig
} = require('./utils/cluster/clusterSchedulingConfig');
const { WorkerLoadTable } = require('./utils/cluster/workerLoadTable');
const { ConnectionDispatcher } = require('./utils/cluster/connectionDispatcher');
const {
    recordClusterConnectionDispatched,
    recordClusterConnectionDropped,
    recordClusterConnectionRetried,
    recordClusterConnectionsUnconfirmed,
    observeClusterPrimary
} = require('./utils/metrics');
const { EventLoopDelaySampler } = require('./utils/cluster/eventLoopDelaySampler');

/** How often the primary samples its own event-loop delay */
const PRIMARY_EVENT_LOOP_DELAY_RESOLUTION_MS = 10;

// Validates OpenTelemetry setup, which only this entrypoint (loaded via
// --require=./src/otel_instrumentation.js) actually attempts.
initSentry({ validateOpenTelemetry: true });

const numCPUs = process.env.WORKER_COUNT ? parseInt(process.env.WORKER_COUNT, 10) : 1;
const isClustered = numCPUs > 1;
// Validated at startup in both primary and workers so a bad value fails the pod immediately
const clusterScheduling = readClusterSchedulingConfig(process.env);
const primaryDispatchesConnections =
    isClustered && clusterScheduling.policy === CLUSTER_SCHEDULING_POLICIES.LEAST_BUSY;

const main = async function () {
    try {
        initialize();
        const container = createContainer();
        // Pre-compile FHIR schema validators for every resourceType off the request path
        fhirSchemaValidator.preWarm();

        await createServer(() => container, {
            workerLoadReporter: primaryDispatchesConnections
                ? container.workerLoadReporter
                : undefined
        });

        // Connect the V2 Kafka producer now (a no-op when V2 Kafka is disabled, and never throws),
        // so the first AuditEvent flush doesn't pay for the connect inside its produce timeout.
        // Not awaited: it must not delay startup or readiness.
        container.kafkaClientV2.warmUpAsync();

        // Cron tasks flush per-worker buffers (postSaveProcessor, auditLogger,
        // accessLogger). The buffers are local to each worker, so every worker
        // must run its own cron task processor.
        await container.cronTasksProcessor.initiateTasks();
    } catch (e) {
        console.log('ERROR from MAIN: ' + e);
        console.log(JSON.stringify({ method: 'main', message: e.message, stack: JSON.stringify(e.stack, getCircularReplacer()) }));
        throw e;
    }
};

if (cluster.isPrimary && isClustered) {
    console.log(JSON.stringify({
        message: `Master ${process.pid} is running with ${numCPUs} workers`,
        clusterScheduling: clusterScheduling.policy
    }));

    /** @type {ConnectionDispatcher|null} */
    let dispatcher = null;
    if (primaryDispatchesConnections) {
        const loadTable = new WorkerLoadTable({
            reportIntervalMs: clusterScheduling.reportIntervalMs,
            blockedMsPerRequest: clusterScheduling.blockedMsPerRequest
        });
        dispatcher = new ConnectionDispatcher({
            cluster,
            net,
            loadTable,
            port: Number(fhirServerConfig.server.port),
            log: (message, args) => console.log(JSON.stringify({ message, ...args })),
            metrics: {
                connectionDispatched: recordClusterConnectionDispatched,
                connectionDropped: recordClusterConnectionDropped,
                connectionRetried: recordClusterConnectionRetried,
                connectionsUnconfirmed: recordClusterConnectionsUnconfirmed
            }
        });
        // Before forking, so every worker's 'fork' event is seen
        dispatcher.trackWorkers();
        const eventLoopDelaySampler = new EventLoopDelaySampler({
            histogram: monitorEventLoopDelay({ resolution: PRIMARY_EVENT_LOOP_DELAY_RESOLUTION_MS }),
            resolutionMs: PRIMARY_EVENT_LOOP_DELAY_RESOLUTION_MS
        });
        eventLoopDelaySampler.start();
        observeClusterPrimary({
            readAvailableWorkerScores: () => loadTable.readAvailableWorkerScores(),
            takeEventLoopDelaySample: () => eventLoopDelaySampler.takeSample()
        });
        // Listens once the first worker is ready: before that a connection could not be served, and
        // closing it would reset the client (the startup probe) and count a drop
        dispatcher.listenWhenWorkerReadyAsync().catch((error) => {
            console.error(
                JSON.stringify({
                    message: 'Connection dispatcher failed to listen',
                    error: error.message
                })
            );
            process.exit(1);
        });
    }

    // Workers read these in createServer. Validate here too so a malformed value ends the
    // container (Kubernetes backs off) instead of crash-looping re-forked workers.
    const { readCheckoutTimeoutExitSettings, readShutdownTimings } = require('./utils/mongoCheckoutTimeoutTracker');
    readCheckoutTimeoutExitSettings(process.env);
    readShutdownTimings(process.env);
    // Same for the Composition section offload settings, which workers validate in the container.
    const { ConfigManager } = require('./utils/configManager');
    new ConfigManager().assertCompositionSectionOffloadConfig();

    // Fork workers
    for (let i = 0; i < numCPUs; i++) {
        cluster.fork();
    }

    // Forward all signals to the worker processes. Setting `shuttingDown`
    // first prevents the exit handler from respawning workers that exit
    // because we asked them to.
    let shuttingDown = false;
    const forwardSignal = (signal) => {
        shuttingDown = true;
        if (dispatcher) {
            dispatcher.closeOnceWorkersDrain();
        }
        for (const id in cluster.workers) {
            cluster.workers[id].process.kill(signal);
        }
    };

    process.on('SIGTERM', () => forwardSignal('SIGTERM'));
    process.on('SIGINT', () => forwardSignal('SIGINT'));
    process.on('SIGQUIT', () => forwardSignal('SIGQUIT'));

    cluster.on('exit', (worker, code, signal) => {
        console.log(JSON.stringify({message: `Worker ${worker.process.pid} died (code=${code}, signal=${signal})`}));
        if (shuttingDown) {
            return;
        }
        cluster.fork();
    });
} else {
    (async () => {
        try {
            console.log(JSON.stringify({message: `Worker ${process.pid} started`}));
            // Your async code here
            await main();
        } catch (error) {
            console.error('Error in main function:', error);
            process.exit(1); // Exit with a failure code
        }
    })();
}
