# Plan: DocumentReference attachments through Base64DataManager

## Goal

Behind a new env flag, write DocumentReference attachment data through `Base64DataManager`
(inline at or below `BASE64_FIELD_DATA_THRESHOLD_KB`, live bucket above it, `_blobMeta` sidecar)
instead of GridFS. Reads keep serving GridFS-backed (`_file_id`), S3-backed (`_blobMeta`) and inline
attachments, also mixed in one document. `Base64DataManager` becomes safe for resources with many
attachments.

## Constraints

- `customSerializers/blobMeta.js` is not changed: `_blobMeta` stays `{ hash, rawSize, lastUpdated }`.
- `_blobMeta` is not added to the shared `complexTypes/attachment.js` serializer; only the
  DocumentReference attachments keep it on the database write.
- Minimal diff. Binary behaviour and Binary live keys do not change.
- `$merge` matches stored and incoming attachments by content hash; nothing is downloaded from the
  live bucket for the merge.
- Old write path tests are separate `oldWrite<Name>.test.js` copies of the new-pipeline tests.
- Rule for every conflict between keeping data and serving it: losing an attachment's data is
  preferred over returning another attachment's bytes.

Applicable org constraints: tenancy (no new query path; the `_elements` projection change only
affects the projected fields), PHI (attachment bytes never in logs; the content hash is logged in
S3 keys as for Binary, see Decisions, Logs; synthetic test data only), public contract (the POST
response starts returning `attachment.data`), no event schema change, no new dependency or
datastore (the live and history buckets already serve Binary).

## Decisions

- **Live key for array paths**: `{Type}_4_0_0/{uuid}/{hash}/{ms}`, built only from
  `_blobMeta.hash` and `_blobMeta.lastUpdated`, so it does not depend on the array index and a
  reordered `content[]` item still reads. Different attachments never share a key prefix, so the
  collision retry budget only covers concurrent writers. Paths without `[]` (Binary) keep
  `{Type}_4_0_0/{uuid}/{ms}`. Both forms are parsed. Confirmed by the team (only Binary is live in
  production), on the condition that every edge case is covered, above all two attachments with
  the same data.
- **Same data in two attachments**: same hash, but each leaf gets its own ms, and `If-None-Match`
  never overwrites an existing key, so every upload has its own key. Two leaves can share a key
  only through a copied pointer (for example a PATCH copy of `/content/0`); the cleanup rule "never
  delete a key that any leaf of the resulting document references" covers that case.
- **Cleanup after a write** (like Binary, confirmed by the team): keep the current and the
  immediately previous object of each attachment, so a concurrent read that already read the
  existing document can still read its live object. A key is deleted only if neither the document
  as this request first read it nor the resulting document references it, and it is older than
  that first read. Resource DELETE: for a path inside an array the bound is the later of the
  pointer's ms and the deleted version's `lastUpdated`, so objects of attachments removed earlier go
  too and a write racing the DELETE keeps its own; Binary keeps its pointer bound.
- **Logs**: S3 keys are logged as they are, like Binary; no masking in this change. Binary already
  logs the content hash (history key `{Type}_4_0_0_History/{uuid}/{hash}` on every history upload
  and vread), and the same history-key logs carry the hash for DocumentReference, so masking only
  the live keys would not keep the hash out of the logs. Masking for both types is a separate task
  if the team or security asks for it (see Open items).
- **Rollback with the flag off** (same as Binary): attachments already in the live bucket are
  returned without `data` and without an error; the `_blobMeta` pointer is never dropped, so turning
  the flag on again returns the same data; no new externalization; new data for a leaf that has a
  pointer drops the pointer and leaves the old live object. With `BASE64_FIELD_CLOUD_STORAGE_ENABLED`
  off the pointers inside arrays still follow their elements, without any S3 call.
- **Write serializers** (team answer): no constructor change. Two custom template copies in
  `generatorScripts/serializers/custom_serializers/` map the DocumentReference attachment paths to
  DocumentReference-only serializers; the base template is unchanged. Both serializer maps point to
  the same serializer, which picks its own map by the operation, so the shared cache cell stays
  correct in any call order.
- **A pointer follows its element**: `$merge`, PUT with either flag off, and a write retried after
  a version conflict give each position of the result the `_blobMeta` that the merge carried with
  that element. An element merged by `id` with `data` from one side and `_blobMeta` from the other
  takes this request's side; if that cannot be told, it gets no pointer. Before a retry merge, an
  element with the same hash and metadata as a stored one takes the stored pointer, so an
  attachment that a concurrent PATCH or PUT uploaded again under a new key is not appended twice.
  This retry path runs only when the stored or the written document has a pointer inside an
  array, or one of them has inline data and the other a GridFS file (on any attachment, for the
  written one a file the stored one does not hold); a DocumentReference only on GridFS retries as
  before. There each element keeps the GridFS file of the merged element when the current version
  holds it or the version this request first read did not (this request's own upload); a file this
  request read yields to the current file of the element with the same `id`, also when that element
  has none; an element without `id` keeps it for a full replace (a PUT, or a `$merge` with
  `smartMerge=false`), which sent that element again, and drops it for any other merge. Next to a
  pointer only a file the current version holds next to the same pointer, and none next to this
  request's own inline data; this request's own upload drops the pointer and stored inline data, as
  without a conflict. A file that a retry saw in the current version, or that an earlier write of
  the same request read (a streaming `$merge` that writes the document in two batches), is never
  taken for this request's own upload. With the global flag off no leaf is reconciled, so the retry
  never calls the live bucket. Binary keeps the old retry path.
- **Rollback of a failed write** deletes only this request's own uploads, by the key in its stash
  entry, never by the pointer at a position, so a retry that moved elements never deletes another
  attachment's object. It reads every stash entry of the resource, so an upload the retry moved to
  a later position is deleted too, and keeps a key the last read version points at: a streaming
  `$merge` can write one resource in two batches of one request, and the first write's upload is
  committed.

## Steps (all done)

1. **Flag** `BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED`, a boolean env flag read in
   `src/utils/configManager.js`, off by default. Effective only when
   `BASE64_FIELD_CLOUD_STORAGE_ENABLED` is also on; otherwise one warning and DocumentReference
   stays on GridFS (no startup failure). Both gates read only this effective value.
2. **Gate 1** in `DatabaseAttachmentManager.changeAttachmentWithGridFS`, inside `case INSERT`: with
   the flag on, DocumentReference INSERT leaves `data` in place. RETRIEVE and soft DELETE stay
   driven by `GRIDFS_RESOURCES`.
3. **Config**: three entries in `src/dataLayer/base64DataResources.json` (`content`, `extension`,
   `modifierExtension` attachment `data` to `_blobMeta`), matching
   `generated.databaseAttachmentResources.json`.
4. **Gate 2** in `Base64DataManager`: with the flag off, INSERT externalization, RETRIEVE and the
   `_blobMeta` search projection skip DocumentReference; the methods that protect a stored pointer
   (hash matching, reconcile, history, delete) keep the full path set.
5. **Write serializers**: `customSerializers/documentReferenceAttachment.js` and
   `documentReferenceExtension.js`, wired through the custom templates and regenerated with
   `make serializers` (only `resources/documentReference.js` and
   `backboneElements/documentReferenceContent.js` change). The generator fails on a nested
   `_blobMeta` path that has no custom serializer.
6. **Live keys**: one key builder for both forms; the hash is passed only for a configured path
   with `[]`, decided from the path pattern, never from a resolved path such as
   `content/0/attachment/data`.
7. **Cleanup after a write** as in Decisions: first-read record, referenced keys, parser for
   `{hash}/{ms}` keys.
8. **`$merge` by hash**: before the merge, a stored element with `_blobMeta` whose hash equals the
   hash of an incoming element's `data` gets that `data` on an in-memory copy, so the array merge
   sees equal elements; `reconcileLeavesAsync` takes the merged value by position.
9. **`_elements` projection**: `searchManager.js` no longer projects the nested `_blobMeta` next to
   its projected top-level field (MongoDB path collision).
10. **Tests**, red first, then the fix (see Tests).
11. **Verify**: related unit and integration suites in both write modes, lint, diff checked against
    `review.md`.

Postponed: a log helper that masks the hash in live keys (see Decisions, Logs, and Open items).

## Hypotheses confirmed by a red test before the fix (all fixed)

- The sixth large attachment in one write failed with `LiveKeyCollisionRetriesExhausted`.
- Changing one of two large attachments deleted the other one's live object.
- `clearExternalizedLeaf` cleared `_blobMeta` on every leaf of the entry, not only the one omitted.
- Re-sending an unchanged DocumentReference with `$merge` duplicated an S3-backed attachment, and a
  stored `[A]` plus an incoming `[B]` gave `[B, B]`.
- `_elements=content` failed with a MongoDB path collision once `_blobMeta` paths were projected.

## Tests

Integration, `src/tests/integration/documentReference/blobStorage/` (shared setup
`documentReferenceBlobStorageSetup.js`); every write-path file has an `oldWrite<Name>.test.js` copy:

- `attachmentPaths`: the three paths below and above the threshold, PATCH adding `extension` /
  `modifierExtension`; the POST response includes `attachment.data`.
- `multipleAttachments`: more than five large attachments in one write; changing one of two keeps
  the other.
- `mergeAttachments`: `$merge` by hash (unchanged resend is a no-op, `[A]` + `[B]` gives `[A, B]`),
  `-delete` removals in `content` and `extension`.
- `liveObjectCleanup`: reordering, adding and removing items; two attachments with the same data
  (created together, one changed by `$merge` / PUT / PATCH, one removed, reordered then changed, a
  PATCH copy then a change, an unchanged resend, the second added later); DELETE after an
  attachment was removed earlier.
- `mixedDocument`: documents mixing GridFS, cloud and inline attachments, on write.
- `mixedDocumentReads` (no copy, read path): the same mixed documents on read by id, search,
  `_bundle`, `_history`, vread, `$graph`, `$everything`, GraphQL v1 and v2, MCP search, `$export`.
- `historyAcrossFlag`: `_history` and vread of versions written before and after enabling.
- `flagRollback`: flag turned off after writing with it on (no `data`, no error, pointer kept; on
  again: same data); GET then PUT or `$merge` of the same body; new data with the flag off drops the
  pointer; the same through the global flag.
- `versionConflictRetry`: a write retried after a version conflict, on `$merge` and PUT, with and
  without ids, an item changed by both requests, a real concurrent PATCH or PUT, a retry that fails
  on a live bucket error, a PUT retried with either flag off.
- `clientBlobMeta`: a client-sent `_blobMeta` is never stored.
- `elementsProjection` (no copy, read path): `_elements=content`.

Unit: live key builder and parser (both forms), flag combinations, `$merge` hash matching, cleanup
never deletes a referenced key, `_elements` projection, write serializers (including
`writeNormalize` before `writeSerialize` in the same process).

## Status

All steps done. Verified on the branch: unit `src/tests/unit/dataLayer`, `operations/common` and
`fhir` pass; 59 related integration files, one jest process per file, 744 tests pass, 1 skipped;
lint reports 0 errors.

Extra checks run outside the test suite, both write paths, with a GridFS run of the same race as
the baseline:

- Races: a write (`$merge` / PUT, with and without ids) against a concurrent PATCH, PUT,
  `$merge -delete`, `$merge` with new data or DELETE; two conflicts in a row; a conflict with
  `If-Match`; the same with either flag off. No foreign bytes; where the result differs from GridFS,
  the request's own data wins or GridFS appends an empty duplicate.
- An S3 error injected in each S3 call of a write: a failure before the commit leaves the previous
  version whole; a failure of the history upload after the commit gives a 500 with the new version
  whole and its vread missing, the same as Binary.
- Coverage of the changed functions: every branch no run reaches is a defensive check (a type or
  path not configured, a parent that always exists) or code older than this change.

## Known limits

- The POST response for DocumentReference now includes `attachment.data` (the GridFS path returned
  it without `data`).
- Cleanup runs only after a write that changes stored attachment data, as for Binary. A `$merge` or
  PUT that only adds or removes an attachment leaves the older objects until the next data change.
- Rollback: in a PUT with the flag off, an attachment whose metadata changed (for example its
  title) loses its pointer, and two attachments with identical metadata cannot be told apart; a
  `$merge` of items without ids or titles can append empty elements; a PATCH of
  `.../attachment/data` returns 400 (the read has no data).
- PATCH (both write paths) and PUT on the old write path upload unchanged large attachments again
  under new keys, as Binary does for PATCH. The data is right; the usual cleanup removes the older
  objects.
- With the global flag on, a DocumentReference DELETE lists the live prefix once per attachment,
  also with the DocumentReference flag off (an empty prefix, nothing is deleted).
- A race can leave live objects that no version references, for example the object of a write that
  a concurrent DELETE removed together with the document. They are never read; cleanup, like
  Binary, does not look for them.
- A `$merge` retried after a version conflict re-asserts an attachment it did not send, from its
  first pass, as the retry does for every other field: a 500 when the concurrent write's cleanup
  already removed the old object, otherwise the concurrent change of that attachment is lost.
- A write racing a DELETE of the same resource inserts the resource again (as on `main`); its
  attachments that this request did not upload point to objects the DELETE removed and read without
  data.

## Open items

- Migrating existing GridFS attachments, and enabling the flag in any environment: out of scope.
- Masking the content hash in S3 logs for both types (live and history keys, and the paths the
  shared `S3Client` puts into its own logs and errors), if the team or security asks for it.
- Garbage collection of live objects left by the rollback rule and by races.
- A write racing DELETE: re-upload from the request's stash, or drop, the pointers whose object is
  gone when the resource is inserted again (one `exists` call per pointer, on that path only).
