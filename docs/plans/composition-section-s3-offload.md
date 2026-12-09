# Composition `section` S3 Offload — Implementation Plan

Spec: `docs/specs/composition-section-s3-offload.md`. Scope here is phase 1 (the Composition entry);
the generic over-15 MiB fallback is phase 2 (last section).

Conventions: CommonJS, camelCase files, no ticket IDs in code or tests, new classes registered in
`src/createContainer.js`. Run tests with
`nvm use && node node_modules/.bin/jest <file> --runInBand --forceExit` (unit tests need
`--config jest.unit.config.js`; integration needs Docker). Each task is test first, then code, then lint.

## Task 0 — Blockers before code (no code)

- Confirm with the team who sends `entry` queries on Composition (3.5% of GETs) and agree the §6
  warning behavior.
- Start the Tech Design Doc and the ADR (`docs/adr/`). Code may proceed on the branch; merge waits on EA.
- Confirm resource bucket policy and encryption cover Composition PHI.

## Task 1 — Read-order fix (security, do first)

`searchById` enriches before `RETRIEVE`, so an offloaded Composition would be filtered while empty and
then restored unfiltered.

- Test (integration): store a Composition with a section carrying a denied sensitive-category code and
  a view-control-excluded section, force it into S3 (low threshold in the test), read by id, search and
  `$everything`; assert the sections are removed. Fails today only once Task 3 exists, so write it
  against a Binary-style stub first and keep it as the regression guard.
- Move `base64DataManager.transformAsync(RETRIEVE)` ahead of `enrichmentManager.enrichAsync` in
  `src/operations/searchById/searchById.js`. Audit `mongoStreamReader.js` (~247), `searchManager.js`
  (~1734), `everythingHelper.js` (~2145), `graphHelpers.js` and `resourcePreparer.js` (~131–156) for the
  same order and fix each.
- Skip the download when `section` is not projected (`_elements`) — assert zero downloads.

## Task 2 — Config and flags

- `src/utils/configManager.js`: `resourceOffloadThresholdBytes` (`RESOURCE_OFFLOAD_THRESHOLD_BYTES`,
  default 15728640), `largeResourceOffloadEnabled` (`LARGE_RESOURCE_OFFLOAD_ENABLED`, default off), and
  a per-request hydration byte budget.
- Unit tests for defaults and parsing next to the existing configManager tests.
- Extend `src/dataLayer/base64DataResources.json` loading to read the optional `encoding`, `mode` and
  `sticky` fields (defaults keep Binary identical). Add the Composition entry behind the flag: when the
  flag is off the entry is ignored.

## Task 3 — JSON codec and size gate in `Base64DataManager`

Files: `src/dataLayer/base64DataManager.js`, `src/utils/contentHash.js` (reuse), unit tests in
`src/tests/unit/dataLayer/blobStorage/base64DataManager.unit.test.js`.

1. Codec: `encode(value, encoding)` → bytes and `decode(bytes, encoding)`; `json` uses a canonical
   key-sorted stringify. Tests: round-trip, unicode, empty array, key-order independent hash.
2. Replace the `typeof value === 'string'` / `Buffer.byteLength` assumptions in `_processEntry`,
   `_uploadFreshLiveObjectAsync`, `_processRetrieveEntry`, `reconcileLeavesAsync`, `_processHistoryEntry`
   with codec calls. Existing Binary tests must pass unchanged (run the full blobStorage unit and
   integration suites after this step).
3. Size gate: for `mode: sizeGated`, offload only when `BSON.calculateObjectSize(resource)` reaches the
   threshold; skip measuring when `sticky && priorBlobMeta`. Tests: below threshold stays inline with no
   S3 call; at/above uploads; other resource types never measured.
4. Sticky: before the "below threshold, clear sidecar" return, keep uploading when `sticky` and a prior
   sidecar exists. Tests: grow past 15 MiB, shrink, still in S3 and still reads; explicit removal still
   clears the sidecar and sweeps the live object; omission under `smartMerge` keeps it.
5. S3-preferred read: when the sidecar exists, ignore an inline value and drop it on the next write.
6. Memory guard: bounded concurrency and the byte budget in `_processRetrieveEntry`; over budget returns
   the resource without `section` plus a warning. Test with a mocked client.
7. Missing live object: omit `section`, log and count, never throw. Test.

## Task 4 — Write paths and history

- Verify `create`, `update`, `patch`, `mergeManager`/`resourceMerger` and the write-pipeline builders
  need no change beyond the manager (they already call it for Binary); add an integration test per path
  with a Composition over the threshold (use a low test threshold; also one real >16 MiB case).
- History: assert the history entry holds `_sectionBlobMeta` and stays small, `_history` and vread
  return the full section (`historyRead: true`), and patch diagnostics use the placeholder.
- Failure paths: Mongo write fails after upload (object deleted), version conflict (reconcile),
  duplicate `$merge` (hash-skip, no upload).

## Task 5 — Search, projection and serialization

- Confirm the generic `searchManager` loop projects `_sectionBlobMeta` when `section` is projected,
  including the view-control `projection.section = 1` case.
- Add the `OperationOutcome` warning entry when a search uses `section` or `entry` on a type with an
  offloaded-eligible entry and the flag is on. Test with an offloaded and an inline Composition.
- Test that responses never contain `_sectionBlobMeta` (check the write serializers; add one next to
  `src/fhir/writeSerializers/4_0_0/customSerializers/blobMeta.js` if the generated Composition class
  needs it, via the generator, not by editing generated files).
- Tenant isolation integration test: another tenant's token cannot read an offloaded Composition.

## Task 6 — Admin scripts

In `src/admin/scripts/` with a runner in `src/admin/runners/`, following
`migrateBinaryDataToCloudStorage.js`:

- Orphan sweeper: list the live prefix, delete objects past a grace period that no
  `_sectionBlobMeta` references; `--dryRun` default on.
- Optional offload of existing large inline Compositions; and rehydrate-to-inline (documents under
  16 MiB only) for rollback.

## Task 7 — Observability

Metrics in `src/utils/metrics.js`: `resource_offload_total{outcome}`, `resource_offload_bytes`,
`resource_hydrate_duration_seconds`, `resource_hydrate_missing_total`,
`resource_hydrate_budget_exceeded_total`, `resource_too_large_total`. Logs carry type, uuid and sizes
only. Alert on `resource_hydrate_missing_total` and on any `resource_too_large_total`.

## Task 8 — Rollout

1. Merge with the flag off; run the full suite (`JEST_MAX_OLD_SPACE_SIZE=6144 make tests`) and lint.
2. Enable in a lower environment; replay a >16 MiB Composition through `$merge`; check the metrics and
   the 15 MiB boundary; benchmark `calculateObjectSize` on a 14 MB document.
3. Enable in production after EA approval; watch hydrate latency and memory on the reader pods.
4. Tell the composition service team when writes over 16 MiB start succeeding (their 16 MB
   rejection handling then stops firing).

## Phase 2 — Generic fallback (separate flag and PR)

- Derive the protected field set from `src/searchParameters` and `src/indexes`; unit-test it per type.
- Retry path in `mongoBulkWriteExecutor` at `isDocumentSizeError` (and a cheap large-payload
  pre-check): offload largest eligible fields, multi-field `_blobMeta.fields[]`, retry once, else fail
  with a clear entry issue and `resource_too_large_total`.
- Needs its own read-path review, since sidecars become dynamic.

## Risks to watch

- Read order (Task 1) is the only item that can leak data; do not enable the flag before it lands.
- Hash cost and BSON measurement on 14 MB documents (Task 8 benchmark).
- Reader memory under fan-out (Task 3.6).
- Request body limit (~100 MB) is unchanged; larger Compositions still return 413.
