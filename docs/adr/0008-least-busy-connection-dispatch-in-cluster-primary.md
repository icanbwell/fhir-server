---
status: accepted
date: 2026-11-25
---

# Least-busy connection dispatch in the cluster primary

## Context and Problem Statement

Each fhir-server pod runs Node in cluster mode with `WORKER_COUNT` workers. By
default Node's primary accepts every connection and hands it to the workers in turn
(round-robin), whatever each worker is doing.

The internal ingress in front of the service does not keep backend connections alive. That is
deliberate: it spreads requests evenly across pods that run on spot instances, and it will not
change. So most requests arrive on their own connection: measured over a day, the ingress opened
well over half a new connection per request.

Round-robin therefore already picks a worker for almost every request, and request counts per
worker are even (the busiest worker within about 1.2 times the pod mean). Request time is not:
the busiest worker carries about 1.4 to 2 times the mean, depending on the deployment. One
CPU-heavy request (bundle serialization, schema
validation, a large `$everything`) blocks a worker's event loop, and round-robin keeps handing
that worker every Nth new request, which waits behind it.

How should a pod spread requests across its workers by load?

## Decision Drivers

- Requests must go to a worker that can start on them now, not wait behind a blocked event loop.
- The ingress connection setting stays as it is.
- No new stack component or vendor (no approved-tech registry entry or Tech Design Doc needed).
- Graceful shutdown on spot interruption keeps working: no request is dropped while the pod
  drains, and every worker still flushes its buffers.
- It can be turned on for one deployment at a time and off again without a code change.

## Considered Options

1. Least-busy dispatch in the cluster primary.
2. `NODE_CLUSTER_SCHED_POLICY=none`: workers accept connections from a shared socket themselves.
3. `SO_REUSEPORT`: each worker listens on its own socket and the kernel spreads connections.
4. A proxy sidecar in the pod (Envoy `least_request` or HAProxy `leastconn`), one port per worker.
5. One worker per pod, leaving balancing to the ingress.
6. An npm package.

## Decision Outcome

Chosen option: **1, least-busy dispatch in the cluster primary**, behind
`CLUSTER_SCHEDULING=least_busy`. The default stays `round_robin`, which is Node's scheduler,
unchanged.

How it works:

- The primary listens on the service port with `net.createServer({ pauseOnConnect: true })`. For
  each connection it picks a worker and sends the paused socket over IPC
  (`worker.send(message, socket)`), the same mechanism Node's round-robin uses
  (`src/utils/cluster/connectionDispatcher.js`).
- Each worker takes sockets from IPC into its HTTP server (`server.emit('connection', socket)`)
  and sends a load report every `CLUSTER_LOAD_REPORT_INTERVAL_MS` (default 25 ms): in-flight
  requests and connections received so far (`src/utils/cluster/workerLoadReporter.js`). A
  connection whose first request has not started counts as in flight, for at most 1 second
  (`AWAITING_FIRST_REQUEST_MAX_MS`): long enough for a client that is about to send, short enough
  that a client that connects and sends nothing does not hold the worker's score up until the
  socket timeout closes it.
- The primary scores each worker and picks the lowest score, with ties broken at random
  (`src/utils/cluster/workerLoadTable.js`):

    ```text
    score = in-flight requests (last report)
          + connections sent to the worker that it had not received at its last report
          + max(0, time since last report - 2 × report interval) / CLUSTER_BLOCKED_MS_PER_REQUEST
          + recent server-error responses (last report, halving every second)
    ```

    - The second term changes on every dispatch, so a burst of connections between two reports
      spreads out instead of all going to the worker that looked idle last time.
    - The third term catches a worker that is blocked right now: it cannot send its report, so the
      report goes overdue and the score rises for as long as the block lasts. Lateness counts
      only after a grace of two report intervals, so ordinary timer jitter on an idle worker is not read as
      a block.
    - The fourth term keeps a worker that fails fast (for example while its database pool is
      paused) from looking idle and drawing most of the pod's connections. Each 5xx response
      adds 1 and the sum halves every second, so a worker failing at r per second carries about
      1.4 × r, and gets new connections only while every other worker has that many requests in
      flight. Once it stops failing it is back in rotation within a few seconds. Round-robin, by
      comparison, keeps sending such a worker 1/N of the connections. A sum below `FADED_THRESHOLD`
      (`src/utils/cluster/decayingCount.js`) reads as 0, about 7 seconds after a single error, so
      an old error does not stop idle workers from tying and sharing connections at random.

- A worker gets connections only after its first report, which it sends once its server is up,
  and none after it reports draining.
- When every worker is busy, the connection still goes to the lowest score and waits in that
  worker, as it would under round-robin; nothing is shed. `no_worker` means only that no worker
  is started and serving. Shedding (503 with `Retry-After` above a score threshold) was left out
  on purpose: the ingress already spreads requests across pods, a 503 from a busy pod would turn
  queueing into client errors, and there is no data yet to set a threshold from. It can be added
  later from the rollout's `fhir_cluster_dispatch_worker_score` if queueing shows up there.
- Readiness probes (`/ready`) pass through the primary like any other connection, so a stalled
  primary fails them. The worker is chosen before the request is read, so the probe lands on the
  least busy worker, and the request-count and memory gates in
  `src/routeHandlers/probeChecker.js` judge that worker, where round-robin judges whichever
  worker is next. A pod therefore stays ready while at least one worker is under those limits.
- A worker reports draining when Terminus' shutdown delay (`SHUTDOWN_DELAY_MS`) ends, not when
  SIGTERM arrives. During the delay the endpoint is still in the ingress's list, and every worker in
  the pod receives SIGTERM at the same moment. Marking them draining on the signal would leave the
  pod with no worker to send traffic to.
- In this mode each worker's HTTP server listens on a private loopback port (`127.0.0.1:0`,
  `exclusive`) that nothing connects to. Terminus' shutdown calls `server.close()`, which fails on
  a server that is not listening and would skip the buffer flush.
- `server.close()` does not count sockets given to the server with `emit('connection')`, so it
  does not wait for requests on connections from the primary. The worker tracks those connections
  and, at shutdown, waits for them to close (bounded by `GRACEFUL_TIMEOUT_MS`) before it flushes
  buffers and exits.
- A connection the primary sent just before it read the worker's draining message may still be in
  the IPC channel when the worker's open connections reach zero. So the primary replies to
  draining with a drain confirmation once every hand-off to that worker has had its callback, and
  the worker's shutdown wait needs both: the confirmation (or a closed channel to the primary) and
  no open connections.
- The primary accepts sockets with `noDelay`, which disables Nagle on them as `http.Server` does
  for sockets it accepts itself. The setting stays on the descriptor after the hand-off.
- A hand-off that fails is offered to another worker, each worker at most once, as Node's
  round-robin redistributes a connection a worker could not take. This covers two cases:
    - the send to the chosen worker fails (`send_failed`; a worker whose IPC channel closed also
      stops getting connections);
    - the worker exits with connections still queued for it. Node writes one hand-off per worker
      and queues the rest until the worker acknowledges it; if the worker dies, it drops the
      queued ones without calling back. The primary tracks hand-offs it has not had a callback for
      and, when that worker exits, offers them to the other workers (`worker_exited`).
  A connection is retried only while the primary still holds its descriptor, which Node clears
  once it writes it to a worker. A worker cannot have read from a descriptor it never received, so
  no request reaches two workers. A connection no other worker can take is closed and counted
  under the same reason, so its client does not hang.
- The one hand-off Node had already written to a worker that dies before acknowledging it is not
  retried: that worker may have read the request. Node calls back when the message is written,
  not when the worker takes the socket, so the primary cannot tell this connection from one the
  worker took and was serving. Node keeps that descriptor until the worker acknowledges it and
  never closes it if the worker exits first, so under Node's round-robin the client waits until it
  times out. When a worker exits, the primary closes that descriptor, so the client is reset
  instead (the dead worker cannot serve it). Closing it as soon as the hand-off is written would
  be simpler, but it resets a connection that a blocked worker has not yet taken. The primary also
  counts the connections written to the worker that its load reports had not yet shown it
  received in `fhir_cluster_connections_unconfirmed_total`, as connections that may be lost.
- Amended 2026-12-15: at startup the primary does not listen until the first worker has sent a load report
  (`listenWhenWorkerReadyAsync`). Listening sooner accepts connections that no worker can take;
  closing them resets the client and counts `no_worker` drops, which is what the kubelet's startup
  probe hit on every new pod. Until then the port refuses connections, as it does with Node's
  round-robin, and the probe retries.
- During shutdown the primary closes its listener once every worker is draining or has exited. A
  late client is then refused, which it can retry elsewhere, instead of being accepted and reset,
  and the primary exits as it does today.

### Consequences

- Good: in a local test with 6 workers, 60 requests/s, one connection per request and 25% of
  requests holding the CPU for 150 ms, p90 for the fast requests fell from 66 ms to 1 to 2 ms and
  p99 from about 100 ms to 6 to 9 ms. No errors, under either policy.
- Good: the primary no longer sends work to a worker that is starting, draining or has lost its
  IPC channel. Round-robin hands work to any worker the cluster module lists.
- Good: no new dependency or component. About 700 lines, most of them JSDoc, in five small
  modules under `src/utils/cluster/`, each with unit tests.
- Bad: the primary does more per connection than Node's round-robin (a score over N workers,
  O(6)), and it handles about 40 load reports a second per worker. Both are small next to the
  socket hand-off, which round-robin also does. The primary must not take on other per-connection
  work. Measured locally (8-core laptop, 6 workers answering at once, clients on the same machine
  opening a new connection per request): about 12,800 connections/s in both modes, with the
  primary below 50% of one core and its event-loop delay p99 near 1 ms. The clients, not the
  primary, were the limit. The busiest pod's peak request rate over a week was under 1% of that,
  so the primary has about two orders of magnitude of headroom.
- Bad: we own the scheduling code instead of relying on Node's.
- Bad: two private Node fields are read, as there is no public API for either: the socket's
  `_handle`, to tell whether a connection has been written to a worker, and the worker process's
  `_pendingMessage`, to close the descriptor Node keeps for a worker that died. Each is read in
  one function, and a real-process test in `connectionDispatcher.test.js` fails if a Node upgrade
  changes either.
- Neutral: when a worker crashes, the connections queued for it are served by other workers,
  as under round-robin. The one already written to it is lost, as under round-robin, but its
  client is reset rather than left waiting. In a test that blocked two of three workers, crashed
  the third and sent nine requests meanwhile, none was closed by the primary, at most one was
  reset, and none was left waiting.
- Neutral: a connection that carries several requests (a cluster-local caller with keep-alive)
  stays on one worker, as with round-robin. In an hour of traced traffic, every `$everything` and
  `$merge` request came through the ingress, which opens a new connection per request, so the
  CPU-heavy requests are the ones this applies to.
- Neutral: the choice is made per connection; nothing moves a request that is already waiting.

### Confirmation

- Unit tests: `src/tests/unit/utils/cluster/` (selection, overdue reports, draining, invalid
  reports, IPC failures, config validation), `src/tests/unit/utils/metrics.test.js`, the wiring
  in `src/tests/unit/index.test.js` and `src/tests/unit/server.test.js`.
- `src/tests/unit/utils/cluster/leastBusyCluster.test.js` runs a real primary and three workers
  in a child process: requests spread across workers over real IPC hand-offs, a request and a
  readiness probe avoid a worker blocked on a CPU-heavy request, connections arriving while every
  worker is blocked are all served with none dropped, connections queued for a worker that
  crashes are served once each by the others with none dropped, and on SIGTERM a request already
  in flight completes, then every worker flushes and exits 0 before the primary exits.
- Before rolling out, turn it on for one deployment (the one with the widest per-worker spread)
  and compare per-worker request time in the observability dashboards with round-robin:
  `sum by (process_pid) (rate(http_server_request_duration_seconds_sum[5m]))` against the pod
  mean, along with p95/p99 latency. Every worker also reports
  `fhir_http_server_in_flight_requests` in both modes; read it by `k8s_pod_name, process_pid`
  (pids repeat across pods) to see whether one worker holds a queue while the others are idle.
  The primary's own metrics:
    - `fhir_cluster_connections_dispatched_total`
    - `fhir_cluster_connections_dropped_total{reason}`: `no_worker` is expected only around start
      and the end of shutdown; `send_failed` and `worker_exited` count failed hand-offs no other
      worker could take.
    - `fhir_cluster_connections_retried_total{reason}`: failed hand-offs served by another worker;
      `worker_exited` follows a worker crash.
    - `fhir_cluster_connections_unconfirmed_total`: connections written to a worker that exited
      before reporting them. A crash is the usual cause; a worker that exits cleanly right after
      taking connections can also add a few, since its last load report can miss them.
    - `fhir_cluster_dispatch_worker_score`: the score of the worker picked. A rising value means
      every worker in the pod is busy.
    - `fhir_cluster_worker_score{worker_slot}`: every available worker's score at export time;
      the spread across a pod's workers shows how evenly load is shared. Slots run from 0 to the
      worker count - 1, and a replacement worker takes the slot of the one it replaces; the
      primary logs each worker's slot and pid when it forks the worker.
    - `fhir_cluster_available_workers`: workers started and not draining.
    - `fhir_cluster_primary_event_loop_delay_seconds{statistic=p99|max}`: a sustained delay here
      means the primary itself is the bottleneck.
- Attach that comparison here, with per-pod p99, busiest-worker time against the mean, 5xx and
  connection resets, before the setting is turned on for every pod.

## Pros and Cons of the Options

### 1. Least-busy dispatch in the cluster primary

- Good: decides per connection, which here is nearly per request, using live load.
- Good: plain Node; turned on and off per deployment with an env var.
- Bad: custom code in the request path, and the primary must stay light.

### 2. `NODE_CLUSTER_SCHED_POLICY=none`

- Good: a worker with a blocked event loop stops accepting, so it gets no new connections while
  blocked.
- Bad: Linux tends to wake the same few workers, so connections pile onto one or two workers
  under light and medium load. Node moved away from this default for that reason.
- Bad: no view of in-flight work; an awake worker with many slow requests still accepts.

### 3. `SO_REUSEPORT`

- Bad: the kernel picks a worker by hashing the connection, so load plays no part. A blocked
  worker's accept queue keeps filling while others sit idle.

### 4. A proxy sidecar (Envoy or HAProxy)

- Good: truly per request, with per-worker health checks and retries.
- Bad: a new stack component (approved-tech registry entry and Tech Design Doc), an extra
  container per pod, 0.2 to 1 ms added latency, and buffering to turn off for streamed responses.

### 5. One worker per pod

- Good: no in-pod balancing at all.
- Bad: six times the pods for the same CPU, each with its own MongoDB, Kafka and ClickHouse
  clients; it multiplies connection counts and pod start-up cost.

### 6. An npm package

- Bad: none was found. PM2, throng and recluster use Node's round-robin. `sticky-session` passes
  sockets from the primary but pins by client address, not load. `poolifier` balances jobs sent
  as messages, not HTTP connections.
- Bad: `@socket.io/sticky` 2.x has a "least-connection" mode, but it counts Socket.IO sessions
  that workers report, so for plain HTTP every count stays 0 and every connection goes to the
  first worker. It also relays request and response bodies through the primary over IPC, turns
  off keep-alive, and has no blocked-worker detection, hand-off retry or drain on shutdown.

## More Information

- The default policy is unchanged, so nothing changes until a deployment sets
  `CLUSTER_SCHEDULING=least_busy`.
- Settings: `CLUSTER_SCHEDULING` (`round_robin` | `least_busy`), `CLUSTER_LOAD_REPORT_INTERVAL_MS`
  (default 25), `CLUSTER_BLOCKED_MS_PER_REQUEST` (default 10). An invalid value stops start-up.
- Wiring: the primary has no IoC container (`createContainer()` runs per worker, after the
  cluster decision), so `src/index.js` is the composition root for the dispatcher and the load
  table, and passes them in through constructors. The worker's load reporter is registered in
  `createContainer()`; `src/index.js` decides whether a worker uses it. The primary
  logs with `console.log` JSON like the rest of the primary code in `src/index.js`, because
  Winston is initialised only in workers.
- Related: the shutdown timing in `src/server.js` (`SHUTDOWN_DELAY_MS`, `GRACEFUL_TIMEOUT_MS`)
  and the Helm `preStop` hook in the deployment chart.
