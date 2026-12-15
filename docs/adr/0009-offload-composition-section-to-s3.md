---
status: accepted
date: 2026-12-10
---

# Offload `Composition.section` to S3

## Context and Problem Statement

MongoDB rejects any document over 16 MiB. Some Compositions, mostly large clinical summaries with
thousands of `section.entry` references, exceed that. Today the write fails in the bulk write
(`isDocumentSizeError`) and the `$merge` entry returns an `issue`, so the data is not stored.

`Binary.data` already avoids the same limit by moving the field to S3 and keeping a small sidecar
(`_blobMeta { hash, rawSize, lastUpdated }`) in Mongo, through `Base64DataManager`. Can the same
mechanism store an over-limit Composition, and what does it cost?

## Decision Drivers

- Writes over 16 MiB must succeed and reads must return the full resource, never a partial one.
- Reuse the proven Binary mechanics (live and history objects, hash-skip, rollback, cleanup).
- No new datastore or vendor; PHI stays in the existing, approved resource bucket.
- Sensitive-section filtering and data view control must keep working on offloaded documents.
- Rollback of the feature must not lose data.

## Considered Options

1. Offload the whole `Composition.section` to S3 through `Base64DataManager` (chosen).
2. Split one Composition into several linked documents.
3. Compress `section` inline (gzip) and keep it in Mongo.
4. Raise nothing, keep rejecting over-limit Compositions and ask writers to send smaller ones.
5. A generic "any oversized resource" fallback for all types.

## Decision Outcome

Chosen option: **1**. Only `Composition.section` is offloaded; no other type or field, and no generic
fallback.

- **Gate:** the BSON size of `section` (`BSON.calculateObjectSize`) reaching
  `COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES` (default 14 MiB, leaving about 2 MiB for the rest of
  the document). BSON is what MongoDB's limit counts, not JSON.
- **Storage:** canonical key-sorted JSON in the live and history prefixes of the existing resource
  bucket; sidecar `_blobMeta` on the document.
- **Sticky:** once offloaded, a Composition stays in S3 even if it later shrinks.
- **Reads fail rather than return a Composition without `section`:** `413` over the request budget,
  `503` with `Retry-After` on S3 failure, `500` for a missing object.
- **Hydrate before enrich on every read path**, vread included, so the section filters see the real
  `section` (otherwise an offloaded section would be restored unfiltered).
- **Hydrate budget** per request in estimated heap bytes, capped at 25% of the worker heap.
- **Feature flag** `COMPOSITION_SECTION_OFFLOAD_ENABLED`, default off. It gates only new offloads;
  reads and sticky writes stay active when it is off.

Details: `docs/specs/composition-section-s3-offload.md` and `docs/plans/composition-section-s3-offload.md`.

### Consequences

- Good: over-limit Compositions are stored and returned in full; Binary code paths are reused.
- Bad: reads of offloaded Compositions add an S3 round trip and memory use (bounded by the budget);
  offloaded sections are not matched by `section`/`entry` searches (the Bundle carries a warning).
- Bad: a Composition between 14 and 16 MiB that is inline today moves to S3 on its next write and then
  stops matching `section`/`entry` searches. A `section.code` side index is the mitigation and should
  land before the flag is enabled for any consumer that searches on those parameters.
- **One-way door:** an offloaded Composition whose inline form would exceed 16 MiB can never be moved
  back to Mongo. Rehydrate-to-inline only works under 16 MiB.
- **Other readers of the Mongo document** see `_blobMeta` and no `section`. Change events carry ids
  only (no change); history in ClickHouse needs a hydrate on read; admin scripts must go through the
  manager; owners of out-of-repo readers are told before the flag is enabled.
- Crash orphans (upload then process crash before the Mongo write) are out of scope, as for Binary.

## Pros and Cons of the Options

1. **S3 offload (chosen).** Reuses mechanics; pays an S3 read and a search gap on offloaded documents.
2. **Split into linked documents.** Changes the FHIR resource model and every reader of Composition;
   needs an FDR and breaks clients that expect one document.
3. **Inline gzip.** Does not bound size: a 100 MB section still exceeds 16 MiB; adds CPU to every read.
4. **Keep rejecting.** No change, but the data stays unstored and writers keep failing.
5. **Generic fallback.** Larger blast radius (every type, every field) and no per-type review of search,
   filtering and history effects.
