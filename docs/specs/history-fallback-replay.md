# Replay MongoDB fallback history documents to Kafka

## Intent

For a type in `RESOURCE_HISTORY_KAFKA_RESOURCES`, a history document whose Kafka produce failed is
written to the MongoDB history collection as a fallback. Reads for that type come from ClickHouse, so
those versions are invisible until they reach Kafka. A scheduled job moves them to Kafka once it is
available again and deletes each from MongoDB only after the broker acknowledged it.

## Behavior

- A standalone script, `src/admin/scripts/replayHistoryFallback.js`, run by a scheduler (one process
  per run, exits when done). It does nothing unless `RESOURCE_HISTORY_REPLAY_CONFIG` has `enabled=true`.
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
- One run at a time: a lease document in the history database (`HistoryReplayLease`, one row, holder id
  and expiry, renewed per batch). A run that cannot take the lease logs and exits 0.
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
| `lockTtlSeconds` | `900` | Lease expiry; must exceed the time of one batch |
| `flushWaitSeconds` | `65` | Wait before exit so the periodic metric exporter sends the last values |

Upper bounds: `lookbackDays` 365, `batchSize` 10000, `maxDocsPerRun` 10000000, `maxRunSeconds` and
`lockTtlSeconds` 86400, `flushWaitSeconds` 600. MongoDB reads of the job carry a 60 second server time limit.

Example: `enabled=true,lookbackDays=7,batchSize=200,maxRunSeconds=300`.

## Goals / non-goals / anti-goals

- Goals: no history lost when Kafka returns; no overload of Mongo or Kafka; safe to run on any schedule.
- Non-goals: the K8s CronJob and alert definitions (infra repos); replaying documents older than the lookback;
  ClickHouse changes; a marker field on fallback documents.
- Anti-goals: deleting a document Kafka did not acknowledge; touching a type that is not listed.

## Constraints

- Tenancy: documents are replayed as stored, security tags included; the job reads and produces whole documents
  and never filters or rewrites by tenant. The lease holds no tenant data.
- PHI: nothing from a document body is logged or put in a metric label.
- Accepted limit: a type listed less than `lookbackDays` ago also has older unmigrated history inside the window.
  Replay moves it to Kafka and deletes it from MongoDB, which ends in ClickHouse as well.
- New datastore use: one small collection (`HistoryReplayLease`) in the existing MongoDB history database.

## Approaches

1. **Reuse the migrate script's produce-then-delete core with an `_id` window, a lease and limits (chosen).**
   Least new code, same behavior already used for backfills.
2. In-process cron on every worker: needs a distributed lock and runs inside request-serving pods. Rejected.
3. A marker field on fallback documents: reliable, but changes the fallback write and leaves old documents
   unmarked. Rejected earlier by the owner in favor of the time window.
