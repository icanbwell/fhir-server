# Composition `section` and Oversized Resources in S3 — Design

**Status:** Draft for review

## Goal

A Composition (and, as a fallback, any resource) that would exceed MongoDB's 16 MiB document limit is
stored with its large field held in S3, the same way `Binary.data` is today. Writes that are rejected
today are saved, reads return the full resource, and nothing is truncated or dropped.

## Resolved decisions

1. **`Composition.section` is a configured externalized field**, onboarded the way `Binary.data` is
   (`src/dataLayer/base64DataResources.json` → `{ dataPath, blobMetaPath }`), reusing `Base64DataManager`.
2. **Size trigger: 15 MiB.** When the document about to be written reaches 15 MiB (15,728,640 bytes),
   its externalizable fields are moved to S3. 15 rather than 16 leaves room for the sidecar, the
   history wrapper and BSON overhead.
3. **Sticky.** Once a field is in S3 (`_blobMeta` present), every later write of that field goes to
   S3, even if the resource shrinks below 15 MiB. No flip-flopping between inline and S3.
4. **S3 is preferred on read and write.** When `_blobMeta` is present, the S3 object is the source of
   truth. An inline copy of the field found beside it is ignored on read and removed on the next write.
5. **Live objects, history objects, hash-skip, supersede sweep, rollback and delete cleanup are the
   existing Binary mechanics.** This design adds a JSON codec and the sticky/15 MiB rules; it does not
   add a second storage mechanism.

## Non-goals

- Splitting a person's Composition into several Compositions, or "slim" Compositions (separate FHIR
  modeling work; this design is the stopgap that makes the current model storable).
- Raising fhir-server's request body limit (~100 MB). Offload fixes the MongoDB limit only; a
  Composition larger than the request limit is still rejected with 413.
- Searching inside an offloaded `section` (see §6).
- Changing the 200-with-per-entry-`issue` shape of `$merge` results.

## Constraints

- **PHI.** Section content is PHI. Logs and metrics carry resource type, uuid, sizes and counts only,
  never content.
- **Tenancy.** No new access path: S3 is only reached through `_blobMeta` on a document already
  returned by an access-checked Mongo read. The S3 key is built server-side from `resourceType` and
  `_uuid` (as for Binary); a client never supplies a key. The bucket is the existing resource bucket;
  confirm its bucket policy and encryption cover Composition.
- **Public contract.** No API or schema change. `_blobMeta` is internal and is not serialized in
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

`base64DataResources.json` entries gain optional fields (existing entries are unchanged):

```json
{
  "Binary": [{ "dataPath": "/data", "blobMetaPath": "/_blobMeta" }],
  "Composition": [{
    "dataPath": "/section",
    "blobMetaPath": "/_sectionBlobMeta",
    "encoding": "json",
    "mode": "sizeGated",
    "sticky": true
  }]
}
```

| Field | Default | Meaning |
|---|---|---|
| `encoding` | `base64` | `base64`: the leaf is a string (today). `json`: the leaf is any JSON value, stored as canonical UTF-8 JSON. |
| `mode` | `threshold` | `threshold`: offload when the leaf exceeds `BASE64_FIELD_DATA_THRESHOLD_KB` (today). `sizeGated`: offload only when the whole document reaches the resource threshold. |
| `sticky` | `false` | Once externalized, always externalized (decision 3). |

New env vars (read in `configManager.js`, wired like the existing base64 settings):

- `RESOURCE_OFFLOAD_THRESHOLD_BYTES`, default `15728640`.
- `LARGE_RESOURCE_OFFLOAD_ENABLED`, default off. Sits under the existing
  `BASE64_FIELD_CLOUD_STORAGE_ENABLED` (the clients and buckets are the same).

A separate sidecar name (`_sectionBlobMeta`) keeps Composition's sidecar from colliding with any
future Binary-style field. The sidecar is `{ hash, rawSize, lastUpdated }` as today.

### 2. Measuring the 15 MiB trigger

`sizeGated` needs the size of the document that will be written. Use `BSON.calculateObjectSize(doc)`
(from `mongodb`, already a dependency) on the finalized document, in `Base64DataManager` just before
the field is processed. It is exact for the limit that matters, unlike `JSON.stringify().length`.

Cost: one pass over the document, and only for resource types that have a `sizeGated` entry
(Composition). All other types skip it. Benchmark on a 14 MB Composition before enabling; if it shows
up, short-circuit with a cheap pre-check (skip when the incoming payload byte length is under 4 MiB
and no existing `_sectionBlobMeta`).

Because a write measures the final merged document, a small `$merge` that grows an existing
near-limit Composition crosses the trigger correctly, and a write over an existing `_sectionBlobMeta`
never needs to measure (sticky).

### 3. Write path

Inside `_processEntry` for an entry with `encoding: json`:

1. Value absent → unchanged behavior (explicit removal clears the sidecar and sweeps the live
   object; omission under `smartMerge` keeps it, via `reconcileLeavesAsync`).
2. Decide whether to externalize: `sticky && priorBlobMeta` → yes; else `mode === sizeGated` →
   `BSON size ≥ RESOURCE_OFFLOAD_THRESHOLD_BYTES`; else the existing leaf-size rule.
3. Serialize with a canonical, key-sorted `JSON.stringify` so the same content always hashes the same,
   regardless of key order in the request versus Mongo. `computeContentHashAsync(bytes)`.
4. If `!alwaysCreateNew` (`$merge`) and the hash equals `priorBlobMeta.hash` and the live object still
   exists → no upload, strip the inline value (existing hash-skip path).
5. Otherwise `_uploadFreshLiveObjectAsync` with the serialized bytes, set
   `_sectionBlobMeta = { hash, rawSize, lastUpdated }`, and clear the inline `section`.
6. The Mongo write happens after the upload, as today. On a failed or conflicting write,
   `deleteOwnUploadedLiveObjectsAsync` removes what this request uploaded; on success
   `cleanupPreviousLiveObjectAsync` sweeps superseded keys.

The only code that changes in the generic flow: value typing (`string` → bytes of the codec), the
`sticky` branch before the "below threshold, clear sidecar" return, and the size gate. Stash,
rollback, key claim, version-conflict reconcile and sweep are reused unchanged.

### 4. Read path

`_processRetrieveEntry` for a `json` entry downloads the live object by key derived from
`_sectionBlobMeta.lastUpdated`, parses it, and sets `section`. The S3 object wins over any inline value
(decision 4). A missing object degrades as `Binary.data` does: the field is omitted and a metric and
error log fire; it is never an error response that hides the rest of the resource.

Requirements for Composition specifically:

- **Hydrate before enrichment.** `compositionSectionFilter` and the data view control providers must
  see the real `section`. `searchById` currently runs enrichment first and `RETRIEVE` after
  (`src/operations/searchById/searchById.js`, enrich ~line 258, RETRIEVE ~line 297), so an offloaded
  Composition would be filtered while empty and then have its **unfiltered** section restored: a
  sensitive-data leak. The order must be reversed for types with a configured entry. Check the search,
  stream, `$everything` and `$graph` paths for the same order, and add a test that a sensitive-category
  section is still removed from an offloaded Composition on every read path. Not hydrating where `section` is not needed
  (`_elements` without `section`, list searches that project it away) must still skip the download.
- **Projection.** Add `_sectionBlobMeta` whenever `section` is projected (the existing generic loop in
  `searchManager` already does this from the config entry) and keep `projection.section = 1` for the
  view-control case.
- **Bounded memory and fan-out.** Hydration of several 15–100 MB sections in one search page is the
  main new risk. Cap concurrent retrievals per request (reuse `cloudStorageBatchDownloadSize`),
  and add a per-request byte budget for hydrated JSON; over budget returns the Composition without
  `section` plus an `OperationOutcome` warning instead of risking the process heap.
- `$everything`, `$graph`, export and bulk export call the same `RETRIEVE` hooks; no new wiring beyond
  the config entry, but each needs the memory check above.

### 5. History

`transformHistoryAsync` mirrors the bytes to `{Type}_4_0_0_History/{uuid}/{hash}` and stores
`_sectionBlobMeta` on the history entry, so a history document stays small. History patch
diagnostics for the path are replaced by a placeholder, as `<data_value>` is for Binary, and
`rehydrateHistoryDiagnostics` / `historyRead: true` restore them. Without this a 15 MiB resource would
produce a >16 MiB history document, so history handling is in scope, not optional.

### 6. Search

`section` and `entry` Composition search parameters (`Composition.section.code`,
`Composition.section.entry`) cannot match inside an offloaded `section`.

- Real use (groundcover, 7 days, 1.92M `GET /Composition`): `entry` is on 3.5% of requests, `section` on
  none. `type`, `_sort`, `_source`, `_count`, `patient`/`subject` carry nearly all traffic, and none of
  them touch `section`. 3.5% is about 67k requests, so `entry` users must be identified before
  enabling.
- Default behavior: a query that uses `section` or `entry` still runs, but a Composition whose
  `section` is offloaded cannot match. The Bundle carries an `OperationOutcome` warning entry
  ("`section`/`entry` do not match offloaded Compositions") so the gap is visible, not silent. Offloaded
  documents are rare (over 15 MiB), so most results are unaffected.
- If the `entry` callers need full results, the follow-up is a bounded side index of
  `section.code` values only (small). `entry` references are what makes the section large, so they are
  not indexed.

### 7. Generic fallback: any resource over 15 MiB

For resource types with no configured entry, a write whose document reaches the threshold is handled
in the executor, before the bulk write:

1. Compute `BSON.calculateObjectSize`. Only done on the **retry path**: when `isDocumentSizeError`
   fires for a type with no config, or when a cheap pre-check (incoming payload > threshold) says the
   document is large. Computing it for every write of every type is not acceptable cost.
2. Choose **eligible fields**: top-level fields not in the protected set (`id`, `resourceType`, `meta`,
   `_uuid`, `_sourceId`, `_sourceAssigningAuthority`, `_access`, `identifier`, status/date/subject/
   patient references and anything else referenced by a search parameter expression or a MongoDB
   index in `src/indexes`). The search-parameter set is derived from the generated
   `src/searchParameters` data, not hand-listed.
3. Move eligible fields largest first, each as a `json` leaf with its own sidecar
   (`_blobMeta.fields[]` naming the field), until the document is under the threshold.
4. If it is still over the limit, or nothing is eligible, fail the write with a clear
   `PayloadTooLarge`-style entry issue and a metric. It does not return success for a write that did
   not happen.

The fallback is conservative on purpose: it never offloads a searchable field, so it cannot break
search. Types that need to offload a searchable field (Composition `section`) opt in explicitly via
config, with the §6 trade-off accepted per type. Ship the Composition entry first; the generic fallback
is a second phase, gated by its own flag, because dynamic sidecars touch every read path.

### 8. Delete, orphans, migration

- **Delete:** `removeHelper` already sweeps the live prefix for a removed resource and relies on
  history objects remaining for the history rows. Same for Composition.
- **Orphans:** an upload followed by a process crash before the Mongo write leaves an unreferenced
  object (rollback only runs when the process survives). Add an admin script that lists a prefix and
  deletes objects older than a grace period whose uuid/key is not referenced by the document's
  `_sectionBlobMeta`. No S3 lifecycle expiry on the live bucket (it would delete live data).
- **Backfill:** none required. Compositions over 16 MiB were never stored, and v3 re-sends them
  (`$merge`). Under-limit Compositions stay inline until they grow past 15 MiB; sticky applies from
  then on. An optional admin script can offload existing large inline Compositions to relieve Mongo.
- **Rollback of the feature:** disabling the flag stops new offloads but keeps reads working. Turning
  off reads would make offloaded Compositions appear without `section`; the flag for reads must stay on
  until an admin "rehydrate to inline" script has run (only possible for documents under 16 MiB).

## Failure modes

| Failure | Result |
|---|---|
| S3 upload fails | Write fails; Mongo is untouched (upload is before the commit). |
| Mongo write fails after upload | Rollback deletes the object this request uploaded. |
| Crash between upload and commit | Orphan object; removed by the §8 script. |
| Two writers race | Existing `If-None-Match` key claim plus version-conflict reconcile. |
| Live object missing on read | `section` omitted, metric and error log, resource still returned. |
| Hydrated size over the request budget | Resource returned without `section` plus a warning. |
| Offloaded but over the request limit (~100 MB) | 413 as today; not addressed here. |

## Observability

Metrics (tenant-free, low cardinality, per resource type): `resource_offload_total`
(`outcome=uploaded|hash_skipped|failed`), `resource_offload_bytes`, `resource_hydrate_duration_seconds`,
`resource_hydrate_missing_total`, `resource_hydrate_budget_exceeded_total`, and
`resource_too_large_total` (the generic fallback giving up). Reuse the existing logging helpers and
propagate trace context through the S3 calls as the Binary path already does. Spans for upload and
hydrate carry size and key prefix, never content.

## Testing

Reuse the blob storage test setup (`src/tests/binary/blobStorage/`, the download-count spies):

- JSON codec round-trip: nested sections, unicode, empty array, key-order independence of the hash.
- Create/PUT/PATCH/`$merge` with a Composition over 15 MiB: stored with `_sectionBlobMeta`, no inline
  `section`, read returns the full resource, history entry is small and its version reads back.
- **Sticky:** shrink the same Composition below 15 MiB; it stays in S3 and a read still works.
- Under 15 MiB from the start: stays inline, no S3 calls, no size measurement for other types.
- `$merge` with identical content: no upload (hash-skip). With `section` omitted under smartMerge: kept.
- Explicit `section` removal clears the sidecar and the live object.
- Failed Mongo write after upload: uploaded object deleted. Version conflict: reconcile as for Binary.
- Missing live object: resource returned without `section`, metric fires.
- Sensitive-category section removal and data view control exclusion still apply to an offloaded
  Composition.
- `_elements` excluding `section`: zero downloads. Search page with several offloaded Compositions:
  bounded concurrency and byte budget.
- Searching `entry` returns the warning entry. Cross-tenant: an offloaded Composition is not readable
  through another tenant's token (tenant filter runs on the Mongo read before any download).
- Generic fallback (second phase): a large type with an eligible field is offloaded; one with none
  fails with a clear issue; a searchable field is never offloaded.
- Contract: serialized responses never contain `_sectionBlobMeta`.

## Open questions

1. Who sends the `entry` queries (3.5% of Composition GETs), and can they work with the §6 warning?
2. Is gzip of the stored JSON wanted? `section` is highly repetitive, so it would cut S3 size and
   download time sharply; the hash stays over the uncompressed canonical bytes. Recommended, but it adds
   a codec flag to the sidecar.
3. Per-request hydration byte budget value, and whether very large responses should stream.
4. Does the existing resource bucket's retention, encryption and access policy satisfy the PHI
   requirements for Composition, and does the history bucket's no-expiry rule hold (the ClickHouse
   history work already depends on it)?
5. Should the generic fallback ship at all in the first release, or only the Composition entry? The
   recommendation is Composition only, then the fallback after its read-path impact is measured.
