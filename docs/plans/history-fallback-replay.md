# History fallback replay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** A bounded, single-instance script that replays MongoDB fallback history documents to Kafka and deletes them after the ack.

**Architecture:** Pure config parser, a Mongo lease class, metrics, and a script that reuses `processDocsAsync` from `migrateHistoryToKafka.js`.

**Tech Stack:** Node.js (CommonJS), MongoDB driver, OpenTelemetry metrics, Jest.

**Spec:** `docs/specs/history-fallback-replay.md`

## Global Constraints

- No ticket IDs in code, comments, tests or docs. camelCase new files; scripts in `src/admin/scripts/`.
- Jest: `--runInBand --forceExit`; unit tests use `--config jest.unit.config.js`.
- No PHI in logs, metrics or fixtures.

## Review Focus

- Document created after run start is not replayed; older than lookback is not replayed.
- Produce failure leaves the document; delete failure after ack causes only a repeat.
- Lease held by a live run blocks a second run; an expired lease can be taken; release only by the holder.
- A type not in the list is never read.
- Invalid config keys or values fail fast; unset config means no run.

### Task 1: Config parser and getter
**Files:** Create `src/utils/historyReplayConfig.js`; modify `src/utils/configManager.js` (getter `resourceHistoryReplayConfig`); test `src/tests/unit/utils/historyReplayConfig.test.js`.
**Interfaces:** Produces `parseHistoryReplayConfig(raw: string|undefined): {enabled, lookbackDays, batchSize, maxDocsPerRun, maxRunSeconds, lockTtlSeconds, flushWaitSeconds}`; throws `Error` naming the key on unknown key or non-positive-integer value.
- [ ] Write a `test.each` over defaults, full override, whitespace, unknown key, bad value, `enabled` not boolean.
- [ ] Implement; run the test.
- [ ] Commit.

### Task 2: Lease
**Files:** Create `src/dataLayer/historyReplayLease.js`; test `src/tests/unit/dataLayer/historyReplayLease.test.js`.
**Interfaces:** `class HistoryReplayLease({ collection, holderId, ttlSeconds, now = () => new Date() })` with `acquireAsync(): Promise<boolean>`, `renewAsync(): Promise<boolean>`, `releaseAsync(): Promise<void>`.
- [ ] Tests with an in-memory fake collection: free, held by other, expired, same holder renew, release by non-holder is a no-op, duplicate-key race returns false.
- [ ] Implement with one upsert guarded by `{_id, $or:[expiresAt<=now, holder]}`; E11000 means held.
- [ ] Commit.

### Task 3: Metrics
**Files:** Modify `src/utils/metrics.js`; test `src/tests/unit/utils/metrics.test.js`.
**Interfaces:** `recordHistoryReplayDocuments(resourceType, count, outcome)`, `setHistoryReplayBacklog(resourceType, count, oldestAgeSeconds)`.
- [ ] Tests, implement (counter plus observable gauges reading module state), commit.

### Task 4: Replay script
**Files:** Create `src/admin/scripts/replayHistoryFallback.js`; modify `src/admin/scripts/migrateHistoryToKafka.js` only to export what is reused; test `src/tests/unit/admin/scripts/replayHistoryFallback.test.js`.
**Interfaces:** `buildReplayFilter(runStart: Date, lookbackDays: number): {_id: {$gte: ObjectId, $lt: ObjectId}}`; `replayTypeAsync({ resourceType, collection, historyKafkaProducer, config, runStart, deadline, remainingDocs, lease }): Promise<{replayed, failed, backlogBefore, oldestPendingAgeSeconds}>`; `runReplayAsync(deps): Promise<number>` (exit code).
- [ ] Tests for every Review Focus item using a fake collection and producer.
- [ ] Implement; wire `main` (container, lease on the history DB, flush wait, exit code).
- [ ] Commit.

### Task 5: Docs, verify, review
- [ ] Add the run command and env to `readme` section on history; lint; full unit suite; ea-review; push; draft PR.
