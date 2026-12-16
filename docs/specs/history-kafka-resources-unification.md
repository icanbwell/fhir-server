# Unify the resource history routing lists

## Intent

Three env vars each hold a comma-separated list of resource types and together decide where history
lives. A type's state is spread over three lists that can drift apart. This change keeps
`RESOURCE_HISTORY_KAFKA_RESOURCES` as the only list and removes the other two, so listing a type is
the single switch for Kafka-first history. It is the first of two changes; the second adds a job that
replays MongoDB fallback history documents to Kafka and builds on this list.

## Behavior

A type in `RESOURCE_HISTORY_KAFKA_RESOURCES`:

- is produced to Kafka (unchanged),
- no longer gets a MongoDB history write unless the produce fails, in which case the document is
  written to MongoDB as the fallback (today's behavior for `RESOURCE_HISTORY_MONGO_DISABLED_RESOURCES`),
- has its history reads (`_history`, `vread`, search by version id) served from ClickHouse (today's
  behavior for `RESOURCE_HISTORY_CLICKHOUSE_READ_RESOURCES`). Reads only switch while `ENABLE_EVENTS_KAFKA_V2`
  is on, the same condition as the produce, so a type is never read from ClickHouse while its history is
  still written to MongoDB.

Types not in the list behave exactly as today with all three lists empty. Unset or empty means off.

## Goals

- One list, one meaning, read in one place per concern.
- No change for deployments that set none of the three variables.

## Non-goals

- The replay job and its config (second PR).
- Changing the Kafka topic, batch size, envelope or ClickHouse schema.
- A transition alias for the removed variables.

## Anti-goals

- A type silently reading from ClickHouse before its history is complete is the known cost of this
  change. It is accepted by the owner; the rollout order is operational, not enforced in code.

## Constraints

- `Group` and `GroupMember` are never treated as listed, even when set: a Group roster at a version is
  rebuilt from MongoDB GroupMember history, so both keep their MongoDB history write and read from MongoDB.
- To backfill a type before listing it on the server, run the migrate script with `--keep-mongo`: it
  produces the records and leaves them in MongoDB, which the server still reads until the type is listed.
  A real run still needs the type in the script's own `RESOURCE_HISTORY_KAFKA_RESOURCES`.
- Removed variables, if still set in a deployment, are ignored. The change notes that deployments must
  unset them and that a type must be backfilled before it is added to the list.
- No ticket or incident IDs in code, comments, tests or docs.
- Public behavior and the AsyncAPI contract keep their shape; only the description text changes.

## Approaches

1. **Alias both removed envs to the Kafka list inside `configManager`.** Smallest code change, but keeps
   two dead names alive and hides what a type's state is. Rejected.
2. **Remove the two getters and route every caller through `resourceHistoryKafkaResources`
   (chosen).** `historyKafkaProducer.isMongoWriteDisabledFor` becomes the same check as
   `isEnabledFor`; `historyReadRouter` and `searchByVersionId` use the Kafka list.
3. **Replace the three lists with one structured env** (`Type:flag+flag`). More expressive, but the
   per-type flags are exactly what is being removed. Rejected.

## Changes

- `src/utils/configManager.js`: delete `resourceHistoryMongoDisabledResources` and
  `resourceHistoryClickHouseReadResources`; update the doc comments.
- `src/dataLayer/historyKafkaProducer.js`: `isMongoWriteDisabledFor` uses the Kafka list.
- `src/operations/history/historyReadRouter.js`, `src/operations/searchByVersionId/searchByVersionId.js`:
  read the Kafka list.
- `src/admin/scripts/migrateHistoryToKafka.js`: drop the "read list first" precondition and the
  messages that mention the removed variables.
- `src/dataLayer/historyKafkaProducer.asyncapi.yaml` and the existing history specs and plans: update
  the text.
- Tests: update unit and integration tests that set the removed variables; add a test that a listed
  type is Kafka-first with fallback and ClickHouse reads, and an unlisted type is unchanged.

## Left to the builder

Exact wording of the doc updates, and how to reshape the migrate script's precondition checks.
