# Replay MongoDB fallback history documents to Kafka

## Intent

For a type in `RESOURCE_HISTORY_KAFKA_RESOURCES`, a history document whose Kafka produce failed is
written to the MongoDB history collection as a fallback. Reads for that type come from ClickHouse, so
those versions are invisible until they reach Kafka. A scheduled job moves them to Kafka once it is
available again and deletes each from MongoDB only after the broker acknowledged it.

## Behavior

- The replay logic is `runReplayAsync` in `src/cronJob/replayHistoryFallback.js`. The existing `CronJobRunner`
  (`src/cronJob/cronJobRunner.js`) calls it as a plain method, `replayHistoryFallbackAsync`, at the end of each
  `processAsync` run, when `RESOURCE_HISTORY_REPLAY_CONFIG` has `enabled=true`; otherwise it does nothing.
  No separate schedule, script or argument: the environment decides. The runner's dependencies
  (`mongoDatabaseManager`, `historyKafkaProducer`) come from the container. The replay runs in its own
  try/catch, so a failing export step does not stop it and a failing replay is only logged, like the
  other steps of the runner.
  The cron job's args need `--require=./src/otel_instrumentation.js` for the OpenTelemetry SDK to start;
  without it the replay metrics are not exported. `flushWaitSeconds` also delays the cron job's exit.
  Past `maxDocsPerRun` or `maxRunSeconds`, the remaining types are still measured (backlog and age
  gauges) but nothing is replayed for them in that run.
- Types: every type in `RESOURCE_HISTORY_KAFKA_RESOURCES` (which already excludes `Group`/`GroupMember`).
  Types not listed are never read or touched.
- Window per run: documents inserted in `[runStart - lookbackDays, runStart)`, selected by the creation
  time in the ObjectId `_id` (indexed). Documents created after the run started are left for the next run;
  older than the lookback are left alone.
- Per batch: read, produce with the existing producer (same envelope, key `<ResourceType>:<_uuid>`, acks=all,
  original `_recorded` from the document), then delete only the documents the broker accepted. A failed
  produce leaves the document for the next run. This reuses `processDocsAsync` from the migrate script.
- At-least-once: a crash between ack and delete re-sends on the next run; the ClickHouse
  `ReplacingMergeTree` on `(resource_type, _uuid, _recorded, version_id)` collapses the duplicate.
- Bounded: `batchSize` documents per read and produce, `maxDocsPerRun` documents and `maxRunSeconds`
  seconds per run (checked between batches).
- Overlapping runs: the scheduler should not overlap them (the existing cron job uses
  `concurrencyPolicy: Replace`, which kills a running replay when the next hour starts). An overlap is still safe: delivery is at-least-once and idempotent, and
  deleting an already-deleted document is a no-op. No lock or lease is kept.
- Observability: logs (resource type, counts, request id; no ids or payloads), and OpenTelemetry metrics by
  resource type: `fhir_history_replay_documents_total{resource_type,outcome=replayed|failed}`,
  `fhir_history_replay_backlog_documents`, `fhir_history_replay_oldest_pending_age_seconds`. The backlog and
  age are measured at the start of the run (before replay) and again at its end. The alert (backlog non-empty
  for longer than a threshold) is a monitor on the age gauge, configured outside this repo.

## Configuration

One env, `RESOURCE_HISTORY_REPLAY_CONFIG`, comma-separated `key=value` pairs. Unset means disabled. Unknown
keys and invalid values fail fast at startup.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Run the replay |
| `lookbackDays` | `7` | How far back from run start to look |
| `batchSize` | `100` | Documents per read and per produce |
| `maxDocsPerRun` | `50000` | Stop after this many documents |
| `maxRunSeconds` | `600` | Stop between batches after this long |
| `flushWaitSeconds` | `65` | Wait before exit so the periodic metric exporter sends the last values |

Upper bounds: `lookbackDays` 365, `batchSize` 10000, `maxDocsPerRun` 10000000, `maxRunSeconds` 86400, `flushWaitSeconds` 600. MongoDB reads of the job carry a 60 second server time limit.

Example: `enabled=true,lookbackDays=7,batchSize=200,maxRunSeconds=300`.

## Goals / non-goals / anti-goals

- Goals: no history lost when Kafka returns; no overload of Mongo or Kafka; safe to run on any schedule.
- Non-goals: the K8s CronJob and alert definitions (infra repos); replaying documents older than the lookback;
  ClickHouse changes; a marker field on fallback documents.
- Anti-goals: deleting a document Kafka did not acknowledge; touching a type that is not listed.

## Constraints

- Tenancy: documents are replayed as stored, security tags included; the job reads and produces whole documents
  and never filters or rewrites by tenant.
- PHI: nothing from a document body is logged or put in a metric label.
- Accepted limit: a type listed less than `lookbackDays` ago also has older unmigrated history inside the window.
  Replay moves it to Kafka and deletes it from MongoDB, which ends in ClickHouse as well.
- No new datastore use and no change under `src/dataLayer`: the job only reads and deletes in the existing history collections.

## Approaches

1. **Reuse the migrate script's produce-then-delete core with an `_id` window and limits, as a plain run-once script (chosen).**
   Least new code, same behavior already used for backfills.
2. In-process cron on every worker: needs a distributed lock and runs inside request-serving pods. Rejected.
   A Mongo lease collection was built and removed: the scheduler handles overlap and runs are idempotent.
3. A marker field on fallback documents: reliable, but changes the fallback write and leaves old documents
   unmarked. Rejected earlier by the owner in favor of the time window.
