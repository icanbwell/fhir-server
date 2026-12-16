# Unify the resource history routing lists Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `RESOURCE_HISTORY_KAFKA_RESOURCES` becomes the only history routing list; `RESOURCE_HISTORY_MONGO_DISABLED_RESOURCES` and `RESOURCE_HISTORY_CLICKHOUSE_READ_RESOURCES` are removed.

**Architecture:** Delete the two config getters. `HistoryKafkaProducer.isMongoWriteDisabledFor` and `HistoryReadRouter.readsFromClickHouse` read the Kafka list. The migrate script drops its read-list precondition. Docs and tests follow.

**Tech Stack:** Node.js (CommonJS), Jest.

**Spec:** `docs/specs/history-kafka-resources-unification.md`

## Global Constraints

- No ticket or incident IDs in code, comments, tests, docs, specs or plans.
- Unset or empty `RESOURCE_HISTORY_KAFKA_RESOURCES` behaves exactly as today with all three lists empty.
- Removed variables are ignored if still set; no alias.
- Run jest with `--runInBand --forceExit`; unit tests under `src/tests/unit` need `--config jest.unit.config.js`.
- Prettier: 4-space indent, single quotes, 100 columns.

## Review Focus

- A type listed but with `ENABLE_EVENTS_KAFKA_V2` off: writes keep going to MongoDB (`isEnabledFor` is false) but reads would go to ClickHouse. Pin the router's chosen behavior with a test.
- A type listed only in a removed env var: must behave as unlisted.
- Whitespace and empty entries in the list (`Observation, ,Condition`): still parsed by `_parseCommaSeparatedList`.
- Migrate script run for a type that is listed: no longer refused for the read list.
- Fallback write for a listed type when Kafka is down: still lands in MongoDB and reads still go to ClickHouse (documented gap that the replay change closes).

---

### Task 1: Route writes and reads through the Kafka list

**Files:**
- Modify: `src/utils/configManager.js` (delete `resourceHistoryMongoDisabledResources`, `resourceHistoryClickHouseReadResources`; reword the `resourceHistoryKafkaResources` comment to describe all three effects)
- Modify: `src/dataLayer/historyKafkaProducer.js` (`isMongoWriteDisabledFor`, class comment)
- Modify: `src/operations/history/historyReadRouter.js` (`readsFromClickHouse`, class comment)
- Modify: `src/operations/searchByVersionId/searchByVersionId.js` (comment at the read check)
- Test: `src/tests/unit/dataLayer/historyKafkaProducer.test.js`, `src/tests/unit/operations/history/historyReadRouter.test.js`, `src/tests/unit/operations/searchByVersionId/searchByVersionId.test.js`, `src/tests/unit/operations/history/historyClickHouse.test.js`, `src/tests/unit/operations/history/historyCrossTenant.test.js`

**Interfaces:**
- Produces: `HistoryKafkaProducer.isMongoWriteDisabledFor(resourceType: string): boolean` (same as `isEnabledFor`); `HistoryReadRouter.readsFromClickHouse(resourceType: string): boolean` (true when the type is in `configManager.resourceHistoryKafkaResources`).

- [ ] **Step 1: Update the unit tests to set only `resourceHistoryKafkaResources`** in the five test files above. In `historyReadRouter.test.js` add `it.each` cases: listed type -> true, unlisted -> false, empty list -> false, type only in a stale mock of the removed getter -> false. In `historyKafkaProducer.test.js` assert `isMongoWriteDisabledFor('Observation')` is true when listed with events on, false when events are off, false when unlisted.
- [ ] **Step 2: Run** `node node_modules/.bin/jest --config jest.unit.config.js --runInBand --forceExit src/tests/unit/dataLayer/historyKafkaProducer.test.js src/tests/unit/operations/history src/tests/unit/operations/searchByVersionId`. Expected: FAIL (getters still read the removed lists).
- [ ] **Step 3: Implement** the changes in the four source files; `readsFromClickHouse` and `isMongoWriteDisabledFor` read `resourceHistoryKafkaResources`. Delete the two getters.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Commit** message starting with the Jira key: "use RESOURCE_HISTORY_KAFKA_RESOURCES as the only history routing list".

### Task 2: Migrate script and contract text

**Files:**
- Modify: `src/admin/scripts/migrateHistoryToKafka.js` (usage text at line 56; remove the `historyReadRouter.readsFromClickHouse` refusal in `findRefusalReason` and the `historyReadRouter` parameter if it becomes unused; keep the Kafka-enabled and TTL refusals; add a usage note that listing the type switches its reads to ClickHouse, so run a dry run first)
- Modify: `src/dataLayer/historyKafkaProducer.asyncapi.yaml` (description text)
- Test: `src/tests/unit/admin/scripts/migrateHistoryToKafka.test.js`

**Interfaces:**
- Produces: `findRefusalReason({ resourceType, dryRun, historyKafkaProducer, historyTableHasTtl }): string | null`.

- [ ] **Step 1: Update the test.** Remove the read-router refusal case; assert a listed type with a TTL-free table returns `null`, an unlisted type returns the Kafka-list refusal, and a dry run is never refused.
- [ ] **Step 2: Run** `node node_modules/.bin/jest --config jest.unit.config.js --runInBand --forceExit src/tests/unit/admin/scripts/migrateHistoryToKafka.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** the script and AsyncAPI edits.
- [ ] **Step 4: Run again.** Expected: PASS.
- [ ] **Step 5: Commit** message starting with the Jira key: "drop the ClickHouse read list precondition from the history migrate script".

### Task 3: Integration tests and docs

**Files:**
- Modify: `src/tests/integration/dataLayer/databaseBulkInserter/historyKafkaProduce.test.js`, `src/tests/integration/history/binaryHistoryClickHouse/binaryHistoryClickHouse.test.js` (set only `RESOURCE_HISTORY_KAFKA_RESOURCES`)
- Modify: `docs/specs/history-kafka-produce.md`, `docs/specs/history-clickhouse-read.md`, `docs/specs/binary-history-clickhouse.md` (replace mentions of the removed variables; note that a type must be backfilled before it is listed)

- [ ] **Step 1: Update the integration tests.** A listed type with Kafka up: no Mongo history row, reads from ClickHouse. Kafka down: fallback row in Mongo. Unlisted type: Mongo history row.
- [ ] **Step 2: Run** `node node_modules/.bin/jest --runInBand --forceExit src/tests/integration/dataLayer/databaseBulkInserter/historyKafkaProduce.test.js src/tests/integration/history` (needs Docker). Expected: PASS.
- [ ] **Step 3: Update the three docs.**
- [ ] **Step 4: Verify** `grep -rn "RESOURCE_HISTORY_MONGO_DISABLED\|RESOURCE_HISTORY_CLICKHOUSE_READ\|resourceHistoryMongoDisabled\|resourceHistoryClickHouseRead" src docs` returns only the spec and plan for this change; then `make lint` passes.
- [ ] **Step 5: Commit** message starting with the Jira key: "update history integration tests and docs for the single routing list".
