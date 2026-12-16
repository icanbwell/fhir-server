# Binary `_history` in ClickHouse

## Goal

Move all Binary history from MongoDB to `fhir.Resource_4_0_0_History` with
`migrateHistoryToKafka.js`, and serve Binary `_history` and vread from ClickHouse with the same
responses as MongoDB today, including versions whose content is in S3.

Binary history in MongoDB has three shapes. Each one is migrated unchanged; nothing is downloaded from
S3 during migration:

| Shape | What MongoDB holds | Where the content is |
|---|---|---|
| Inline | the full history entry | in the entry |
| `_blobMeta` | the entry, with `data` over 64 KB replaced by `_blobMeta` | `Binary_4_0_0_History/{uuid}/{hash}` in the history bucket |
| `_ref` stub | `id`, `resource._uuid`, `resource._sourceId`, `resource.meta`, `_ref`, and `_recorded` only on stubs of entries written after history entries started carrying `_recorded`; never `request` | the whole entry as JSON at `Binary_4_0_0_History/{uuid}/{_ref}.json` in the history bucket |

## Non-goals

- Downloading S3 content or rewriting `raw` during migration.
- Changing the MongoDB history read path.
- Retention. The history table no longer has a TTL, and the script already refuses to run while the
  table still has one.
- Old-format history entries with no `resource` wrapper. They cannot be migrated (no `_uuid`), stay in
  MongoDB and are counted as failed, as today.

## Constraints

- PHI: `raw` and S3 content are PHI. Logs carry resource type, counts and MongoDB `_id` only.
- Tenancy: no new access path. History reads keep the existing checks (`hasHistoryAccess`,
  non-tenant `access/*` scope only, no patient scope, no delegated user) before any query or download.
- The S3 objects that `_ref` and `_blobMeta` point to must last at least as long as the ClickHouse rows.
  The history bucket has no expiry rule, so they do; adding one later would break these reads.

## Approaches

- **A. Resolve `_ref` in the history operations (chosen).** The ClickHouse read collects the `_ref`
  paths of a page and batch-downloads them with the existing `historyResourceCloudStorageClient`, then
  passes them to `buildHistoryBundleAsync`, which already replaces stubs with downloaded entries on the
  MongoDB path. Vread reuses its existing stub branch. Smallest change; same code and behaviour as
  MongoDB.
- B. Resolve in `HistoryClickHouseRepository`. Keeps the operations simpler, but the data layer would
  read two stores, and it would duplicate logic the operations already have for MongoDB.
- C. A shared stub resolver for both stores. Cleanest end state, but it refactors the MongoDB read path,
  which works today; more change than the goal needs.

## Design

### Migration (`src/admin/scripts/migrateHistoryToKafka.js`)

- `findRefusalReason` no longer refuses cloud-storage types. `_ref` stubs are Binary-only (not configurable); a `_ref` stub of any other type stays in MongoDB. `_blobMeta` entries stay configurable per resource type through `base64DataResources.json`.
- The other refusals stay: Kafka produce and ClickHouse reads must be on for Binary, and the table must
  have no TTL.
- `toHistoryEntry` accepts a `_ref` stub. The stub becomes `raw` as is (without MongoDB `_id`), with
  `_ref` kept. `_uuid`, `version_id`, `access_tags` and `_recorded` come from the stub's
  `resource._uuid`, `resource.meta` and `_recorded`, as for any other entry.
- A stub with no `_recorded` takes `resource.meta.lastUpdated`. A stub has no `request`, so a DELETE
  entry is not recognised by `request.method`; it still stays a separate row from the last version
  because a delete stamps its history entry with its own `lastUpdated` (the same `versionId`, a later
  time). The integration test covers a deleted Binary whose stubs have no `_recorded`.
- `_blobMeta` entries need no change.
- Usage text and header comment are updated (they say cloud-storage types and stubs are refused or left in
  MongoDB).

### Read (`src/operations/history/history.js`, `src/operations/searchByVersionId/searchByVersionId.js`)

- The S3 path of a stub is `{resourceType}_4_0_0_History/{resource._uuid}/{_ref}.json` on both
  stores. On the ClickHouse path `collectionName` is the ClickHouse table, so the path is built from the
  resource type, not from `collectionName`.
- `_history` (instance, type-level, `_id` list): after a page is read, the `_ref` paths of its entries
  are downloaded with `downloadInBatchAsync` (batch `CLOUD_STORAGE_BATCH_DOWNLOAD_SIZE`) when the history
  cloud storage client is configured (whatever `CLOUD_STORAGE_HISTORY_RESOURCES` says), and passed to
  `buildHistoryBundleAsync` as `downloadedData`.
- vread: the existing stub branch runs for a ClickHouse result too, with the path above.
- `assertNoCloudStorageStubs` is removed.
- Everything after the stub is replaced is unchanged: `_blobMeta` is resolved from the history
  bucket, attachments are transformed, `_ref`, `_blobMeta` and `_recorded` do not reach the response.
- A missing S3 object behaves as on MongoDB today: the stub is served as is (with `resourceType` set).
- On a ClickHouse read, a stub with no history cloud storage client configured, or whose `resource._uuid` is not a uuid or whose `_ref` is not a plain file
  name (letters, digits, `-`, `_`, `.`, no `..`), fails the read with a 500 (no identifiers in the
  message); the MongoDB read keeps its silent guard and its `CLOUD_STORAGE_HISTORY_RESOURCES` gating.
- A missing S3 object on a ClickHouse read is counted as `missing` in the stub-download metric
  (`fhir_history_stub_downloads_total`, by resource type and outcome; `_history` and vread) and, on a
  `_history` page, warned with counts only, so operators can alert on it.
  A download that throws is counted as `error` (with its duration) and the error is rethrown.

### Consumers of the history topic

- Nothing in this repository consumes `fhir_server.resource-history.events` (`FhirResourceHistory`):
  the repo only produces to it (`HistoryKafkaProducer` and the migration script). The ClickHouse
  ClickPipe that loads the topic into `fhir.Resource_4_0_0_History` is configured outside this
  repository (`readme/clickhouse.md`).
- A migrated `_ref` stub reaches the table as `raw` with `_ref` and no `request`.

### Tests

- Unit (`migrateHistoryToKafka.test.js`): a `_ref` stub converts to an entry with `_ref` in the
  document and correct uuid, version and `_recorded`; Binary is no longer refused.
- Integration (`binaryHistoryClickHouse.test.js`): stubs are created with
  `MigrateToCloudStorageRunner`, migrated by `processDocsAsync` with a mocked Kafka client, loaded into
  the ClickHouse test container; `_history` (instance, type-level, `_id`) and vread then match the
  MongoDB response read before migration, for stubs only, `_blobMeta` only, inline only and a mix in
  one Bundle; plus a stub whose S3 object is missing.

## Left to the builder

- Where the stub-path helper lives (keep it next to the existing history code).
- Exact test fixtures.

## Rollout

1. Done: the TTL has been removed from the history table (the script still
   checks this before each run).
2. This code is deployed. Binary is not yet listed on the server; only the migration job lists it in its own
   environment.
3. The migration runs for the full range with `--keep-mongo` (at most 5 jobs at once), checked with
   `--dry-run` first, so MongoDB keeps serving reads until Binary is listed.
   Listing Binary in `RESOURCE_HISTORY_KAFKA_RESOURCES` also switches its history reads to ClickHouse and
   replaces its MongoDB history write, so ClickHouse must hold the complete history before it is listed.
