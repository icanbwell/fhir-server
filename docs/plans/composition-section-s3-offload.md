# Composition `section` S3 Offload — Implementation Plan

Spec: `docs/specs/composition-section-s3-offload.md`. Scope is the Composition resource and its whole
`section` field only; no other type or field, and no generic fallback.

Conventions: CommonJS, camelCase files, no ticket IDs in code or tests, new classes registered in
`src/createContainer.js`. Run tests with
`nvm use && node node_modules/.bin/jest <file> --runInBand --forceExit` (unit tests need
`--config jest.unit.config.js`; integration needs Docker). Each task is test first, then code, then lint.

## Task 0 — Blockers before code (no code)

- Start the Tech Design Doc and the ADR (`docs/adr/`). Code may proceed on the branch; merge waits on EA.
- Link the Tech Design Review (Jira) and the ADR on the PR before any code merges.
- The ADR records the one-way door (spec §8: an offloaded Composition over 16 MiB inline cannot be rehydrated) and the other-readers table (spec §7).

## Task 1 — Read-order fix (security, do first)

`searchById` and `searchByVersionId` (vread) enrich before `RETRIEVE`, so an offloaded Composition would be filtered while empty and
then restored unfiltered.

- Test (integration): store a Composition with a section carrying a denied sensitive-category code and
  a view-control-excluded section, force it into S3 (low threshold in the test), read by id, vread (`/_history/<vid>`), search and
  `$everything`; assert the sections are removed. Fails today only once Task 3 exists, so write it
  against a Binary-style stub first and keep it as the regression guard.
- Rule: hydrate (`RETRIEVE`) always runs before enrichment. Move `base64DataManager.transformAsync(RETRIEVE)`
  ahead of `enrichmentManager.enrichAsync` in `src/operations/searchById/searchById.js` and
  `src/operations/searchByVersionId/searchByVersionId.js` (enrich ~420, `RETRIEVE` ~430). Audit `mongoStreamReader.js` (~247), `searchManager.js`
  (~1734), `everythingHelper.js` (~2145), `graphHelpers.js` and `resourcePreparer.js` (~131–156) for the
  same order and fix each.
- Put hydrate-then-enrich in one shared read-pipeline helper that every caller uses (and that owns the request budget), so the ordering is enforced and tested once.
- Skip the download when `section` is not projected (`_elements`) — assert zero downloads.

## Task 2 — Config and flags

Defaults, failure behavior and metrics are defined in the spec; this plan does not restate them.

- `src/utils/configManager.js`: `compositionSectionOffloadThresholdBytes` (`COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES`,
  default 14680064, configurable; reject values at or above the BSON limit headroom), `compositionSectionOffloadEnabled` (`COMPOSITION_SECTION_OFFLOAD_ENABLED`, default off), and
  `compositionSectionHydrateBudgetBytes` (`COMPOSITION_SECTION_HYDRATE_BUDGET_BYTES`, default 1073741824,
  estimated heap bytes; effective value is `min(configured, 25% of the worker V8 heap limit)`), and `compositionSectionHydrateHeapFactor` (`COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR`, default 4, set from the Task 8 benchmark).
- Unit tests for defaults, parsing, an override and an invalid threshold, budget or factor failing startup next to the existing configManager tests.
- Add the plain `{ dataPath: "/section", blobMetaPath: "/_blobMeta" }` Composition entry to
  `src/dataLayer/base64DataResources.json`. The flag gates only **new** offloads: with it off the entry stays
  active for `RETRIEVE`, `_blobMeta` projection and writes over an existing `_blobMeta` (sticky), so a
  rollback never returns a Composition without `section`. No per-field config keys; behavior follows the leaf
  type (see spec §1). Test: flag off with an offloaded Composition present still reads and writes via S3.
- Rerun `generatorScripts/serializers/generate_fast_serializers.py` so Composition's write serializer map
  includes `_blobMeta` (generated file, not edited by hand).

## Task 3 — JSON codec and size gate in `Base64DataManager`

Files: `src/dataLayer/base64DataManager.js`, `src/utils/contentHash.js` (reuse), unit tests in
`src/tests/unit/dataLayer/blobStorage/base64DataManager.unit.test.js`.

1. Codec: string leaf → as today; non-string leaf → canonical key-sorted JSON bytes (and parse on read). Tests: round-trip, unicode, empty array, key-order independent hash.
2. Replace the `typeof value === 'string'` / `Buffer.byteLength` assumptions in `_processEntry`,
   `_uploadFreshLiveObjectAsync`, `_processRetrieveEntry`, `reconcileLeavesAsync`, `_processHistoryEntry`
   with codec calls keyed on the leaf type. Existing Binary tests must pass unchanged (run the full blobStorage unit and
   integration suites after this step).
3. Size gate: offload a non-string leaf when its BSON size (`BSON.calculateObjectSize({ section })`, from `mongodb`) reaches
   `COMPOSITION_SECTION_OFFLOAD_THRESHOLD_BYTES` (string leaves keep the 64 KB Binary threshold); skip the check
   when a prior sidecar exists. Tests: below
   threshold stays inline with no S3 call; at/above uploads; a large non-`section` field with a small
   `section` stays inline; Binary behavior unchanged; reference-heavy data with JSON under the threshold but BSON over it is offloaded. Measure JSON vs BSON size on real-shaped sections and record the ratio in the ADR; lower the default if 2 MiB headroom is too tight.
4. Sticky: before the "below threshold, clear sidecar" return, keep uploading for a non-string leaf when a prior
   sidecar exists. Tests: grow past 14 MiB, shrink, still in S3 and still reads; explicit removal still
   clears the sidecar and sweeps the live object; omission under `smartMerge` keeps it.
5. S3-preferred read: when the sidecar exists, ignore an inline value and drop it on the next write.
6. Memory guard: bounded concurrency in `_processRetrieveEntry`; the byte budget is a request-scoped
   counter owned by each `RETRIEVE` caller (search, `mongoStreamReader`, `$everything`, `$graph`, export
   batch), charged as `rawSize * 1024 * heapFactor` (`rawSize` is KiB). Buffered: `413` before any download.
   Streamed: abort the response, never a clean truncated `200`. Tests: a sidecar over a small byte
   budget fails; streamed over budget aborts. Mocked client.
7. Missing live object: fail the request (`500`) with an error log, metric and alert; S3 download
   failure or timeout: `503` with `Retry-After`. Never return a Composition without `section`. Test each.

## Task 4 — Write paths and history

- `$merge` with a partial `section`: for a non-string leaf under `smartMerge`, hydrate the stored section,
  run it through the array merge (id match, append, `-delete`), offload only the merged result. This
  needs a change in `resourceMerger` / `smartMergeBuilder` (not just the manager). Test: partial-section
  `$merge` into an offloaded Composition keeps omitted sections.
- Verify `create`, `update`, `patch` and the other write-pipeline builders
  need no change beyond the manager (they already call it for Binary); add an integration test per path
  with a Composition over the threshold (use a low test threshold; also one real >16 MiB case).
- ClickHouse history (`HistoryKafkaProducer`) payload: confirm it is built after `transformHistoryAsync` (so `_blobMeta`, no `section`) and hydrate on ClickHouse history reads. Test it.
- Sidecar persistence: assert `_blobMeta` survives create, update, `$merge` and history (serializer map).
- History: assert the history entry holds `_blobMeta` and stays small, `_history` and vread
  return the full section (`historyRead: true`), and patch diagnostics use the placeholder.
- Failure paths: Mongo write fails after upload (object deleted), version conflict (reconcile),
  duplicate `$merge` (hash-skip, no upload).

## Task 5 — Search, projection and serialization

- Confirm the generic `searchManager` loop projects `_blobMeta` when `section` is projected,
  including the view-control `projection.section = 1` case.
- Add the `OperationOutcome` warning entry when a search uses `section` or `entry` on a type with an
  offloaded-eligible entry and the flag is on. Test with an offloaded and an inline Composition.
- Test that responses never contain `_blobMeta` (check the write serializers; add one next to
  `src/fhir/writeSerializers/4_0_0/customSerializers/blobMeta.js` if the generated Composition class
  needs it, via the generator, not by editing generated files).
- Tenant isolation integration test: another tenant's token cannot read an offloaded Composition.

## Task 6 — Admin scripts

In `src/admin/scripts/` with a runner in `src/admin/runners/`, following
`migrateBinaryDataToCloudStorage.js`:

- Optional offload of existing large inline Compositions; and rehydrate-to-inline (documents under
  16 MiB only) for rollback.
- Audit `src/admin/scripts/` and other direct Mongo readers of Composition; route them through the manager.

## Task 7 — Observability

Metrics in `src/utils/metrics.js`: `resource_offload_total{outcome}`, `resource_offload_bytes`,
`resource_hydrate_duration_seconds`, `resource_hydrate_missing_total`, `resource_hydrate_failed_total`,
`resource_hydrate_budget_exceeded_total`, `resource_offload_bson_bytes`, `resource_offload_inline_shadow_total`, `composition_section_search_warning_total`, per-stage hydrate durations. Logs carry type, uuid and sizes
only. Alert on `resource_hydrate_missing_total` and on a sustained `resource_hydrate_failed_total`.

## Task 8 — Rollout

1. Merge with the flag off; run the full suite (`JEST_MAX_OLD_SPACE_SIZE=6144 make tests`) and lint.
2. Enable in a lower environment; replay a >16 MiB Composition through `$merge`; check the metrics and
   the 14 MiB boundary; benchmark canonical-JSON serialize + hash on a 14 MiB `section`; measure heap
   growth of hydrate (buffer, string, parse, serialize) to set `COMPOSITION_SECTION_HYDRATE_HEAP_FACTOR`.
3. Before enabling in production, confirm the production `MAX_OLD_SPACE_SIZE_BYTES` and `WORKER_COUNT`
   for every reader deployment and raise them if the heap cannot hold the effective hydrate budget.
   Enable after EA approval; watch hydrate latency and memory on the reader pods.
4. Tell owners of any out-of-repo Mongo readers (analytics, ETL, backup tooling) before enabling (spec §7).
5. Tell the upstream writers when writes over 16 MiB start succeeding, so their handling of the
   16 MiB rejection can be revisited.

## Risks to watch

- Read order (Task 1) is the only item that can leak data; do not enable the flag before it lands.
- Serialize and hash cost on 14 MB sections (Task 8 benchmark).
- Non-`section` fields over about 2 MiB can still breach 16 MiB (spec §2); such writes fail as today.
- Reader memory under fan-out (Task 3.6) and the pod heap size (Task 8).
- Request body limit (~100 MB) is unchanged; larger Compositions still return 413.
