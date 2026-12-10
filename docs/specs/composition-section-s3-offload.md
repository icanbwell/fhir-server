# Composition `section` in S3 — Design

**Status:** Draft for review

## Goal

A Composition that would exceed MongoDB's 16 MiB document limit is stored with its whole `section`
field held in S3, the same way `Binary.data` is today. Writes that are rejected today are saved, reads
return the full resource, and nothing is truncated or dropped.

**Scope: the Composition resource and its whole `section` field only.** No other resource type and no
other Composition field is offloaded, and there is no generic "any-oversized-resource" fallback.

## Resolved decisions

1. **`Composition.section` is a configured externalized field**, onboarded the way `Binary.data` is
   (`src/dataLayer/base64DataResources.json` → `{ dataPath, blobMetaPath }`), reusing `Base64DataManager`.
2. **Size trigger: configurable, default 14 MiB.** The threshold is set by `COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES`
   (default 14,680,064). The gate is on the **BSON size of `section` itself** (what MongoDB's 16 MiB limit
   counts), not its JSON size: when `section` reaches the threshold it is moved to S3. 14 rather than 16 MiB leaves about
   2 MiB for the rest of the document, the sidecar and the history wrapper.
3. **Sticky.** Once a field is in S3 (`_blobMeta` present), every later write of that field goes to
   S3, even if the resource shrinks below 14 MiB. No flip-flopping between inline and S3.
4. **S3 is preferred on read and write.** When `_blobMeta` is present, the S3 object is the source of
   truth. An inline copy of the field found beside it is ignored on read and removed on the next write; the state
   should be impossible, so it is logged as an error and counted (`resource_offload_inline_shadow_total`).
5. **Live objects, history objects, hash-skip, supersede sweep, rollback and delete cleanup are the
   existing Binary mechanics.** This design adds a JSON codec and the sticky/14 MiB rules; it does not
   add a second storage mechanism.
6. **Reads fail rather than return a partial Composition.** A missing live object, an S3 failure or an
   over-budget request fails the request (`500`, `503` with `Retry-After`, `413`); a Composition is never
   returned without its `section` (§4).
7. **Hydration budget: 1 GiB per request** (`COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES`), sized in estimated heap bytes (see the factor below). The budget only protects the process if the pod heap can hold it: the repo
   default heap (`k8s-start.sh`, `MAX_OLD_SPACE_SIZE_BYTES` 512 MiB split across workers, about 460 MB
   per worker: 512 MiB × 0.9 divided by `WORKER_COUNT`, default 1) cannot. The budget is counted in **estimated heap bytes**, not JSON bytes: each document is charged
   `rawSize * 1024 * COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR` (S3 buffer, decoded string, parsed object
   graph and serialized response all coexist; the factor is set from the Task 8 benchmark, default 4).
   The effective budget is `min(configured, 25% of the worker's V8 heap limit)`,
   and the rollout must confirm and, if needed, raise the production heap and worker count before the
   flag is enabled (§4).
8. **No compression.** The object is stored as plain canonical JSON (gzip is a non-goal).
9. **Search on `section`/`entry` does not match offloaded Compositions**; the Bundle carries a warning (§6).
10. **Orphaned objects from a crash between upload and commit are out of scope**, as for Binary (§8).
11. **Bucket policy is confirmed.** The resource bucket's retention, encryption and access policy satisfy
    the PHI requirements for Composition, and neither the history prefix nor the ClickHouse history store
    expires data.
12. **Hydrate before enrich, on every read path.** The S3 read (`RETRIEVE`) runs before enrichment, so the
    section filters and the data view control see the real `section`. Today `searchById` enriches first,
    which would restore an offloaded section unfiltered (§4). This is a security requirement, not an
    optimization, and the flag stays off until it is fixed on every path.

## Non-goals

- Splitting a person's Composition into several Compositions, or "slim" Compositions (separate FHIR
  modeling work; this design is the stopgap that makes the current model storable).
- Raising fhir-server's request body limit (~100 MB). Offload fixes the MongoDB limit only; a
  Composition larger than the request limit is still rejected with 413.
- Searching inside an offloaded `section` (see §6).
- Compressing the stored JSON (gzip). The object is stored as plain canonical JSON.
- A sweeper for orphaned S3 objects left by a crash between upload and Mongo commit. Binary has none
  today; a shared sweeper can cover both types later.
- Offloading any other Composition field, or any other resource type (a future type needs its own
  config entry, review and trade-off acceptance).
- Changing the 200-with-per-entry-`issue` shape of `$merge` results.

## Constraints

- **PHI.** Section content is PHI. Logs and metrics carry resource type, uuid, sizes and counts only,
  never content.
- **Tenancy.** No new access path: S3 is only reached through `_blobMeta` on a document already
  returned by an access-checked Mongo read. The S3 key is built server-side from `resourceType` and
  `_uuid` (as for Binary); a client never supplies a key. The bucket is the existing resource bucket;
  its retention, encryption and access policy satisfy the PHI requirements for Composition. Neither the
  resource bucket's history prefix nor the ClickHouse history store expires data.
- **Public contract.** No schema change and no change to existing responses for any Composition that
  stays inline. A Composition between 14 MiB and 16 MiB that is inline today is offloaded on its next write
  and then stops matching `section`/`entry` searches (§6); this is an accepted trade-off that needs EA sign-off. Two additive, client-visible behaviors appear: a Bundle warning entry for `section`/`entry`
  searches (§6) and `413`/`503` error responses on reads of offloaded Compositions (§4). `_blobMeta`
  is internal and is not serialized in
  responses (it already isn't for Binary: `src/fhir/writeSerializers/4_0_0/customSerializers/blobMeta.js`).
- **Org review.** Putting a new resource type's payload in S3 is a new use of a datastore: it needs a
  Tech Design Doc approved by EA and an ADR in `docs/adr/` (storage choice, size limits, tenant
  isolation, failure handling). S3 is already approved tech; this is not a registry change. The
  build can start on a branch.

## Current state (verified in code)

- `Base64DataManager` (`src/dataLayer/base64DataManager.js`) externalizes a configured **string** leaf
  above `BASE64_FIELD_DATA_THRESHOLD_KB` (64 KB), replaces it with `_blobMeta { hash, rawSize, lastUpdated }`,
  and uploads it to the live bucket at `{Type}_4_0_0/{uuid}/{lastUpdatedMs}` with `If-None-Match`.
  History objects are keyed by content hash: `{Type}_4_0_0_History/{uuid}/{hash}`.
- Below the threshold it **inlines the value again** and clears the sidecar (`_processEntry`). That is
  the behavior decision 3 changes.
- Reads call `transformAsync(resource, BLOB_OP.RETRIEVE)` in `searchById`, `mongoStreamReader`,
  `searchManager`, `history`, `everythingHelper` and `graphHelpers`. `searchManager` projects
  `_blobMeta` only when the data field is projected (`src/operations/search/searchManager.js`, ~line 863).
- Writes: `create`, `update`, `patch`, `mergeManager`, `resourceMerger` and the write-pipeline builders
  call the manager; `mongoBulkWriteExecutor` runs post-commit cleanup and rollback.
- Today an over-limit write fails in `mongoBulkWriteExecutor` (`isDocumentSizeError`: `RangeError
  ERR_OUT_OF_RANGE … 17825792`) and the `$merge` entry gets an `issue`; the stored Composition is
  unchanged.
- Composition-specific readers of `section`: `compositionSectionFilter`, the data view control and
  section filter enrichment providers (`src/enrich/providers/`), and `projection.section = 1` in
  `searchManager` when a view-control exclusion applies.

## Design

### 1. Config

`Composition.section` is the only field this design offloads, so the config entry carries no extra
options. It is the same `{ dataPath, blobMetaPath }` shape as Binary:

```json
{
  "Binary": [{ "dataPath": "/data", "blobMetaPath": "/_blobMeta" }],
  "Composition": [{ "dataPath": "/section", "blobMetaPath": "/_blobMeta" }]
}
```

`Base64DataManager` picks the behavior from the type of the leaf instead of from config:

- **String leaf (`Binary.data`):** unchanged. Base64 string, `BASE64_FIELD_DATA_THRESHOLD_KB` (64 KB),
  inlined again below the threshold.
- **Non-string leaf (`Composition.section`, an array):** stored as canonical JSON, offloaded when its
  serialized size reaches `COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES`, and sticky (decision 3).

New env vars (read in `configManager.js`, wired like the existing base64 settings):

- `COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES`, default `14680064` (14 MiB of BSON). Validated at startup: must be a positive
  integer below the 16 MiB BSON limit minus headroom for the sidecar and history wrapper; otherwise
  **startup fails** with a clear error (no silent fallback for operator config).
- `COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES` (positive integer) and
  `COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR` (number `>= 1`) are validated the same way; the effective
  budget is also capped at 25% of the worker heap, so neither can disable the guard.
- `COMPOSITION_SECTION_OFFLOAD_ENABLED`, default off. Sits under the existing
  `BASE64_FIELD_CLOUD_STORAGE_ENABLED` (the clients and buckets are the same).

Composition reuses the sidecar name `_blobMeta`; with one offloaded field per type there is nothing to
collide with. The sidecar is `{ hash, rawSize, lastUpdated }` as today, where `rawSize` is in **KiB**
(`Math.ceil(bytes / 1024)`), not bytes; any byte comparison must use `rawSize * 1024`.

**Persistence, not just response hiding.** The generated write serializer for Composition does not list
`_blobMeta`, and `baseSerialize` deletes keys missing from the serializer map, so a Composition's sidecar
would be stripped when the prior document is loaded or a history entry is written, losing the pointer to
S3. After adding the config entry, rerun `generatorScripts/serializers/generate_fast_serializers.py` so
Composition's `allPropertyToSerializerMap` includes `_blobMeta` (the generator adds it for every type in
`base64DataResources.json`). Responses must still never contain `_blobMeta`, via the same custom
serializer mechanism Binary uses.

### 2. Size gate on `section`

The gate compares the **BSON size** of the leaf against the threshold, because MongoDB's 16 MiB limit is
on BSON bytes, not JSON bytes. BSON adds a type byte and an index key per array element and a length
prefix per object, so for reference-heavy sections it is larger than the JSON (an estimated 62 JSON bytes
versus 72 BSON bytes for a `{ reference }` entry, to be confirmed by measurement). Size it with
`BSON.calculateObjectSize({ section })` (exported by the `mongodb` package already in use; no new
dependency). It walks the value without allocating a copy. The canonical JSON is still what is hashed
and uploaded, so a section is traversed once for the gate and once for serialization.

Task 3 measures real-shaped sections (JSON bytes, BSON bytes, ratio) before the default is fixed. If the
measured ratio makes 14 MiB of BSON too tight for the rest of the document, lower the default.
Types without a configured entry are never touched.

Residual risk: the gate does not see the rest of the document. A Composition whose non-`section` fields
exceed about 2 MiB (16 MiB minus the 14 MiB default, in BSON bytes) can still fail the Mongo write while
`section` is just under the threshold. This is rare, and an operator can lower
`COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES`. The existing `isDocumentSizeError` handling still reports
such a write as failed rather than dropping it.

A write over an existing `_blobMeta` skips the size check entirely (sticky).

### 3. Write path

Inside `_processEntry` for a non-string leaf (`section`):

1. Value absent → unchanged behavior (explicit removal clears the sidecar and sweeps the live
   object; omission under `smartMerge` keeps it, via `reconcileLeavesAsync`).
2. Decide whether to externalize: `priorBlobMeta` present (sticky) → yes; else `section`
   BSON size `≥ COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES`.
3. Serialize with a canonical, key-sorted `JSON.stringify` so the same content always hashes the same,
   regardless of key order in the request versus Mongo. `computeContentHashAsync(bytes)`.
4. If `!alwaysCreateNew` (`$merge`) and the hash equals `priorBlobMeta.hash` and the live object still
   exists → no upload, strip the inline value (existing hash-skip path).
5. Otherwise `_uploadFreshLiveObjectAsync` with the serialized bytes, set
   `_blobMeta = { hash, rawSize, lastUpdated }`, and clear the inline `section`.
6. The Mongo write happens after the upload, as today. On a failed or conflicting write,
   `deleteOwnUploadedLiveObjectsAsync` removes what this request uploaded; on success
   `cleanupPreviousLiveObjectAsync` sweeps superseded keys.

**Partial `$merge` into an offloaded Composition.** A smart merge of a body carrying only some sections
must keep the stored sections it leaves out, as for an inline Composition (`mergeArrays` matches by `id`,
appends new items and honours `-delete`). The stored document reaching the merge has `_blobMeta` but no
`section`, and `excludeExternalizedLeaves` drops `section` from the diff, so `reconcileLeavesAsync` would
overwrite the leaf with the incoming value and delete the omitted sections. For a non-string leaf under
`smartMerge`, hydrate the stored `section` first, run it through the normal array merge, and offload only
the merged result.

Code that changes in the existing flow: in `Base64DataManager`, value typing (`string` → bytes of the
codec), the sticky branch before the "below threshold, clear sidecar" return, the size gate, and the
retrieve, history and reconcile functions that assume a string; plus `resourceMerger` and
`smartMergeBuilder` for the partial `$merge` above. Stash, rollback, key claim, version-conflict
reconcile and sweep are reused unchanged.

### 4. Read path

`_processRetrieveEntry` for a non-string leaf downloads the live object by key derived from
`_blobMeta.lastUpdated`, parses it, and sets `section`. The S3 object wins over any inline value
(decision 4). A Composition is **never returned without its `section`**: a partial clinical
document that looks complete is worse than an error. If the live object is missing or the download fails
or times out, the request fails with an error `OperationOutcome` (`503` with `Retry-After` for a download
failure or timeout, so clients retry; `500` for a missing object, which retrying will not fix). An
error log and `resource_hydrate_missing_total` / `resource_hydrate_failed_total` fire, and the missing
case alerts an operator.

Requirements for Composition specifically:

- **Hydrate before enrichment.** `compositionSectionFilter` and the data view control providers must
  see the real `section`. `searchById` currently runs enrichment first and `RETRIEVE` after
  (`src/operations/searchById/searchById.js`, enrich ~line 258, RETRIEVE ~line 297), so an offloaded
  Composition would be filtered while empty and then have its **unfiltered** section restored: a
  sensitive-data leak. The order must be reversed for types with a configured entry. Check every caller of `BLOB_OP.RETRIEVE` that
  enriches: `searchById`, `searchByVersionId` (vread; enrich ~line 420, `RETRIEVE` ~line 430, with
  `historyRead: true`), search, stream, `$everything`, `$graph` and bulk export, and add a test that a sensitive-category
  section is still removed from an offloaded Composition on every read path, vread included. Not hydrating where `section` is not needed
  (`_elements` without `section`, list searches that project it away) must still skip the download.
- **Projection.** Add `_blobMeta` whenever `section` is projected (the existing generic loop in
  `searchManager` already does this from the config entry) and keep `projection.section = 1` for the
  view-control case.
- **Bounded memory and fan-out.** Hydration of several 15–100 MB sections in one search page is the
  main new risk. Cap concurrent retrievals per request (reuse `cloudStorageBatchDownloadSize`),
  and add a per-request budget in **estimated heap bytes** (`COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES`,
  default 1 GiB). Each document is charged `rawSize * 1024 * COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR`
  (default 4), because one request can hold the S3 buffer, the decoded string, the parsed object graph
  and the serialized response at once. The factor is set from the parse expansion measured in the Task 8
  benchmark; at 4, the 1 GiB default admits about 256 MiB of stored JSON per request, which is two
  100 MB sections, not ten. Checked up front from each sidecar's `rawSize` before anything is downloaded. The budget is a **request-scoped counter owned by the caller** of the
  `RETRIEVE` hook (search, stream reader, `$everything`, `$graph`), not by `_processRetrieveEntry`, which
  sees one document at a time and has no request context. Over budget fails the request with an error
  `OperationOutcome` (`413`, asking the caller to reduce `_count` or fetch by id) and increments
  `resource_hydrate_budget_exceeded_total`. It never returns a Composition without `section`.
  - *Buffered responses:* the total is known from the sidecars before any bytes are written, so the
    `413` is clean.
  - *Streamed responses (cursor readers, `_streamResponse`):* the total is not known up front. The
    counter runs as documents are hydrated; once exceeded, the response is **aborted** (the connection
    is destroyed and the error logged and counted) instead of being ended normally, so the client sees a
    failed transfer, never a clean `200` with a truncated body.
  - *Bulk export:* the budget bounds the in-memory batch, not the whole job; a job is bounded by its
    batch size and processes batches sequentially.
- `$everything`, `$graph`, export and bulk export call the same `RETRIEVE` hooks and each needs the
  request-scoped budget above wired in its caller.

### 5. History

`transformHistoryAsync` mirrors the bytes to `{Type}_4_0_0_History/{uuid}/{hash}` and stores
`_blobMeta` on the history entry, so a history document stays small. History patch
diagnostics for the path are replaced by a placeholder, as `<data_value>` is for Binary, and
`rehydrateHistoryDiagnostics` / `historyRead: true` restore them. Without this a 14 MiB resource would
produce a >16 MiB history document, so history handling is in scope, not optional.

### 6. Search

`section` and `entry` Composition search parameters (`Composition.section.code`,
`Composition.section.entry`) cannot match inside an offloaded `section`.

- Most Composition searches use `type`, `_sort`, `_source`, `_count` and `patient`/`subject`, none of
  which touch `section`.
- Default behavior: a query that uses `section` or `entry` still runs, but a Composition whose
  `section` is offloaded cannot match. While the flag is on, the Bundle carries an `OperationOutcome`
  warning entry with `entry.search.mode = outcome` ("`section`/`entry` do not match offloaded
  Compositions") for every such query, so the gap is visible, not silent; clients that read only
  `match` entries are unaffected. A counter (`composition_section_search_warning_total`) records emissions.
- **This is a behavior change for existing data.** A Composition between 14 MiB and the 16 MiB limit that
  is inline today moves to S3 on its next write (sticky) and then stops matching `section`/`entry`
  searches. The accepted trade-off is part of the EA sign-off; the mitigation is the `section.code`
  side index below, which should land before the flag is enabled for any consumer that searches on
  `section` or `entry`.
- If the `entry` callers need full results, the follow-up is a bounded side index of
  `section.code` values only (small). `entry` references are what makes the section large, so they are
  not indexed.

### 7. Other readers of the Mongo document

An offloaded Composition in Mongo has `_blobMeta` and no `section`. Anything that reads the stored
document directly, not through the API read path, sees that shape:

| Reader | Behavior |
|---|---|
| FHIR API reads (id, vread, search, stream, `$everything`, `$graph`, export) | Hydrated by `RETRIEVE` (§4). |
| Change events (`ChangeEventProducer`, Kafka) | Carry id, resource type, event type and timestamp only, not the resource body. No change. |
| History (`HistoryKafkaProducer` to ClickHouse, and the Mongo history collection) | Expected to hold `_blobMeta` and no `section` (history is built after `transformHistoryAsync`); the content lives at `{Type}_4_0_0_History/{uuid}/{hash}`. A ClickHouse history read must hydrate the same way as a Mongo history read. Task 4 verifies the order and adds the hydrate. |
| Admin scripts reading Mongo directly | Must go through the manager with `RETRIEVE`; Task 6 audits `src/admin/scripts/`. |
| Out-of-repo readers (analytics, ETL, Atlas queries, backups tooling) | See `_blobMeta` and no `section`. Not covered by this design; owners are told before the flag is enabled (Task 8). |

### 8. Delete, orphans, migration

- **Delete:** `removeHelper` already sweeps the live prefix for a removed resource and relies on
  history objects remaining for the history rows. Same for Composition.
- **Orphans:** an upload followed by a process crash before the Mongo write leaves an unreferenced
  object (in-process rollback only runs when the process survives). Out of scope, same as Binary, which
  has no crash-orphan sweeper either. Do not add an S3 lifecycle expiry on the live bucket (it would
  delete live data).
- **Backfill:** none required. Compositions over 16 MiB were never stored, and the writer can re-send them
  (`$merge`). Under-limit Compositions stay inline until they grow past 14 MiB; sticky applies from
  then on. An optional admin script can offload existing large inline Compositions to relieve Mongo.
- **Rollback of the feature:** `COMPOSITION_SECTION_OFFLOAD_ENABLED` gates only **new** offloads. With it
  off, the Composition entry stays active for reads (`RETRIEVE`, projection of `_blobMeta`) and for writes
  over an existing `_blobMeta` (sticky), so offloaded Compositions keep their `section` and a write never
  leaves an inline `section` beside a stale sidecar. Reads of offloaded documents cannot be switched off
  until an admin "rehydrate to inline" script has run (only possible for documents under 16 MiB).
  **One-way door:** an offloaded Composition whose inline form would exceed 16 MiB can never go back to
  inline. The ADR records this; the rollout accepts it per document, not per environment.

## Failure modes

| Failure | Result |
|---|---|
| S3 upload fails | Write fails; Mongo is untouched (upload is before the commit). |
| Mongo write fails after upload | Rollback deletes the object this request uploaded. |
| Crash between upload and commit | Orphan object left in S3 (out of scope, see §8). |
| Two writers race | Existing `If-None-Match` key claim plus version-conflict reconcile. |
| Live object missing on read | Request fails (`500` error `OperationOutcome`), error log, metric, operator alert. |
| S3 download fails or times out | Request fails (`503` with `Retry-After`), so the client retries; metric and error log. |
| Hydrated size over the request budget | Request fails (`413`, reduce `_count`), metric; nothing is half-returned. |
| Offloaded but over the request limit (~100 MB) | 413 as today; not addressed here. |

## Observability

Metrics (tenant-free, low cardinality, per resource type): `resource_offload_total`
(`outcome=uploaded|hash_skipped|failed`), `resource_offload_bytes`, `resource_hydrate_duration_seconds`,
`resource_hydrate_missing_total`, `resource_hydrate_failed_total`, `resource_hydrate_budget_exceeded_total`, `resource_offload_bson_bytes` (gated BSON size). Metric names use the generic `resource_` prefix with a `resource_type` label so another type can reuse them; the scope is still `Composition.section` only. Reuse the existing logging helpers and
propagate trace context through the S3 calls as the Binary path already does. Hydrate latency is split per stage (S3 fetch, parse, enrich) and the benchmark also records event-loop lag for
serialize/parse at 14 MiB; add a lag metric if it is material. Spans for upload and
hydrate carry size and key prefix, never content.

## Testing

Reuse the blob storage test setup (`src/tests/binary/blobStorage/`, the download-count spies):

- JSON codec round-trip: nested sections, unicode, empty array, key-order independence of the hash.
- Create/PUT/PATCH/`$merge` with a Composition whose `section` is over the threshold: stored with `_blobMeta`, no inline
  `section`, read returns the full resource, history entry is small and its version reads back.
- **Sticky:** shrink the same Composition below 14 MiB; it stays in S3 and a read still works.
- `section` under the threshold from the start: stays inline, no S3 calls. A large non-`section` field
  with a small `section` does not trigger an offload.
- `$merge` with only some sections into an offloaded Composition: omitted sections are kept, new ones
  appended, `-delete` honoured. `$merge` with identical content: no upload (hash-skip). With `section` omitted under smartMerge: kept.
- Explicit `section` removal clears the sidecar and the live object.
- Failed Mongo write after upload: uploaded object deleted. Version conflict: reconcile as for Binary.
- Missing live object: request fails with an error and the metric fires; S3 failure returns `503` with
  `Retry-After`; the resource is never returned without `section`.
- Sensitive-category section removal and data view control exclusion still apply to an offloaded
  Composition.
- `_elements` excluding `section`: zero downloads. Search page with several offloaded Compositions:
  bounded concurrency; over the byte budget the request fails with `413` before any download.
- Searching `entry` returns the warning entry. Cross-tenant: an offloaded Composition is not readable
  through another tenant's token (tenant filter runs on the Mongo read before any download).
- Contract: serialized responses never contain `_blobMeta`, and the sidecar survives create, update,
  `$merge` and history (the persisted document keeps it).
- Flag off with an offloaded Composition present: reads still return `section`; a write keeps it in S3.
- Streamed search over budget: the response is aborted, not ended as a clean `200`.
- Gate uses BSON size: a section whose JSON is under the threshold but whose BSON is over it is offloaded (unit test, reference-heavy data).
- Budget check uses bytes: a sidecar with `rawSize` (KiB) over a small byte budget fails (unit test).
