# Reference enrichment in the write serializer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `FhirResourceWriteSerializer` adds `_uuid`, `_sourceId` and `_sourceAssigningAuthority` to every `Reference`, and `ReferenceGlobalIdHandler` is deleted, so one serializer pass is the only reference walk on a write.

**Architecture:** A synchronous `enrichReference` function in `src/utils/referenceEnricher.js` does the handler's per-reference work. `ReferenceSerializer.writeSerialize` (generated from a new custom template) calls it when `context.enrich` lists the references enrichment; the serializer entry points read the resource's `_sourceAssigningAuthority` into the context. A new `serialize` pipeline step between "validate new resource" and "access before build" serializes `item.incoming` with every enrichment on. PATCH, admin and every other serialize-then-write caller opt in, and `PatchBuilder` and `SmartMergeBuilder` serialize the patched and the stored document with only the references enrichment.

**Tech Stack:** Node.js (CommonJS), Jest, Python/Jinja2 serializer generator (`make serializers`, runs in Docker).

**Spec:** `docs/specs/reference-enrichment-in-write-serializer.md`. The pipeline's step order is in `docs/specs/unified-write-pipeline.md`, "Step order".

## Global Constraints

- CommonJS; new `.js` files and folders under `src/` are camelCase; Prettier 100 width, 4 spaces, single quotes, ES5 trailing commas.
- No ticket or incident IDs in code, comments, tests, test names, docs or specs.
- No explanatory inline comments; JSDoc saying what each new class or function does is wanted.
- `src/fhir/writeSerializers/` is generated: change the generator and run `make serializers`; never hand-edit the output.
- Tests: integration tests first, unit tests where end-to-end is impossible. Run only the test files you add or change, as `yarn jest --runInBand --forceExit <path>` with the path first. Never run the full suite or a folder sweep.
- Do not `git commit` or push. Stage only your own files with explicit paths (`git add <path>`), never the user's local modifications (`.prettierrc`, `Dockerfile`, `Makefile`, `docker-compose.yml`, `eslint.config.js`, `src/operations/common/logging.js`, `src/strategies/*`, `src/tests/integration/customMatchers.js`, `src/utils/cronTasksProcessor.js`, `tsconfig.json`).
- Test data is synthetic: no real names, ids or PHI.
- Register any new class in `src/createContainer.js`; test overrides go in `src/tests/createTestContainer.js`.
- Work on a branch created off the stacked base branch, never on `main`.

## Review Focus

- A client-sent reference that already carries `_sourceAssigningAuthority`: it keeps it unless the id has `|authority` (pinned in Task 1).
- The same body written twice (PUT, `$merge`): the second write produces no new version, because the stored references already have the fields (Task 4).
- A `$merge` batch where one item is rejected in the access check and the others pass: the rejected item is reported, the others are written (Task 3).
- A resource with no source assigning authority reaching the serializer with the flag on: the same `sourceAssigningAuthority is null for <type>/<id>` message (Task 2).
- A reference whose only extensions are the uuid, sourceId or source assigning authority urls: `extension` is gone afterwards (Task 1).

---

### Task 0: Branch and stored-document check

**Files:** none changed.

- [ ] **Step 1:** Confirm the branch. `git branch --show-current` must not print `main`. If it does, stop and ask the user how to handle any local edit that blocks creating the branch off the stacked base; do not stash or discard it yourself.
- [ ] **Step 2:** Find every path that stores a FHIR resource document without going through `FastDatabaseBulkInserter` or `FastDatabaseUpdateManager`: search `src` (excluding `src/tests`) for `insertOne(`, `insertMany(`, `bulkWrite(`, `replaceOne(`, `updateOne(` on resource collections, and read `src/dataLayer/bulkWriteExecutors/mongoBulkWriteExecutor.js` and `src/admin/runners/`. For each, note whether the document had the preSave chain run on it.
- [ ] **Step 3:** Report the list to the user. If a path stores resources with bare references, stop and ask before continuing.

### Task 1: `enrichReference`

**Files:**
- Modify: `src/utils/referenceEnricher.js`
- Test: `src/tests/unit/utils/enrichReference.test.js`

**Interfaces:**
- Produces: `enrichReference({ reference, sourceAssigningAuthority }) => Object`. Edits `reference` in place and returns it. Exported from `src/utils/referenceEnricher.js` next to `enrichMemberReferences`. Synchronous.

- [ ] **Step 1: Write the failing test** `enrichReference` with `test.each` over these cases (use the real `uid.util`, no mocks), each asserting `_uuid`, `_sourceId`, `_sourceAssigningAuthority` and `extension`:
  - `Patient/123` with authority `A`: `_sourceId` `Patient/123`, `_uuid` `Patient/` + `generateUUIDv5('123|A')`, authority `A`
  - bare `123`: no prefix
  - `Patient/<uuid>`: `_uuid` `Patient/<uuid>`, `_sourceId` `Patient/<uuid>`
  - `Patient/123|B`: id `123`, authority `B` (overrides the resource's `A`)
  - reference with its own `_sourceAssigningAuthority: 'C'` and no `|`: authority `C`
  - reference with extensions `[uuid url, sourceId url, authority url]`: `extension` deleted
  - reference with those three plus one other extension: only the other remains
  - no `reference` string (object with only `display`): returned unchanged, no `_` fields
  - missing `sourceAssigningAuthority` argument: throws `sourceAssigningAuthority is null`
- [ ] **Step 2:** Run `yarn jest --runInBand --forceExit src/tests/unit/utils/enrichReference.test.js`; expect FAIL (`enrichReference` is not a function).
- [ ] **Step 3:** Implement `enrichReference` with the body of `ReferenceGlobalIdHandler.updateReferenceAsync` (`src/preSaveHandlers/handlers/referenceGlobalIdHandler.js`), minus `async`, using `isUuid`/`generateUUIDv5` from `src/utils/uid.util.js`, `IdentifierSystem`, `SecurityTagSystem`, and `assertIsValid` from `src/utils/assertType.js`. Leave `enrichMemberReferences` as it is.
- [ ] **Step 4:** Run the test; expect PASS.
- [ ] **Step 5:** `git add src/utils/referenceEnricher.js src/tests/unit/utils/enrichReference.test.js`.

### Task 2: Serializer opt-in and the `Reference` override

**Files:**
- Modify: `src/fhir/baseFhirResourceSerializer.js` (`serialize`, `serializeByResourceType`)
- Create: `generatorScripts/serializers/custom_serializers/reference.jinja2`
- Modify: `generatorScripts/serializers/generate_fast_serializers.py` (`CUSTOM_SERIALIZERS_CONFIG`)
- Regenerate: `src/fhir/writeSerializers/4_0_0/complexTypes/reference.js` (only that file should change)
- Test: `src/tests/unit/fhir/writeSerializerReferenceEnrichment.test.js`

**Interfaces:**
- Consumes: `enrichReference` (Task 1).
- Produces: `FhirResourceWriteSerializer.serialize({ obj, context: { enrich: ALL_WRITE_ENRICHMENTS } })` and `serializeByResourceType({ obj, resourceType, context: { enrich: ALL_WRITE_ENRICHMENTS } })` enrich every `Reference` of the resource. Flag off or absent: output identical to today.

- [ ] **Step 1: Write the failing test** with `test.each` for flag on, each asserting the three `_` fields on the reference: a reference in a resource field (`Observation.subject`), in an array (`Observation.performer`), in a backbone element (`Patient.link[].other`), in an extension `valueReference`, and in `Bundle.entry[].resource` content. Then single tests:
  - flag off: no `_uuid` on the same references
  - flag on, resource without `_sourceAssigningAuthority`: throws with message containing `sourceAssigningAuthority is null for Observation/<id>`
  - `Immunization.education[0] = { reference: 'http://example.org/leaflet' }`: output has no `_uuid`, `_sourceId` or `_sourceAssigningAuthority` on it, with the flag on
  - the same resource serialized twice with the flag on gives deep-equal output
- [ ] **Step 2:** Run the file; expect FAIL.
- [ ] **Step 3:** In `baseFhirResourceSerializer.js`, in the two resource-level entry points, when `context.enrich` lists the references enrichment and `context.sourceAssigningAuthority` is not already set: `assertIsValid(obj._sourceAssigningAuthority, 'sourceAssigningAuthority is null for ' + obj.resourceType + '/' + obj.id)` and add `sourceAssigningAuthority: obj._sourceAssigningAuthority` to the context passed down.
- [ ] **Step 4:** Add `reference.jinja2` extending `template.javascript.serializer.jinja2` as `coding.jinja2` does: an `additional_imports` block requiring `enrichReference` and an `additional_methods` block with `writeSerialize(obj, context = {})` that calls `super.writeSerialize(obj, context)` and, when the result is non-null and `context.enrich` lists the references enrichment, calls `enrichReference({ reference: result, sourceAssigningAuthority: context.sourceAssigningAuthority })`, then returns the result. Register `"Reference": "custom_serializers/reference.jinja2"` in `CUSTOM_SERIALIZERS_CONFIG`.
- [ ] **Step 5:** Run `make serializers`. Check `git status` shows only `complexTypes/reference.js` changed under `src/fhir/writeSerializers/`; if other files changed, report why before going on.
- [ ] **Step 6:** Run the test file; expect PASS. Also run `src/tests/integration/create/create_fast_serializer/create_fast_serializer.test.js`; expect PASS.
- [ ] **Step 7:** Stage the changed and created files by path.

### Task 3: The `serialize` step, PATCH and admin

**Files:**
- Create: `src/operations/writePipeline/steps/serializeStep.js`
- Modify: `src/operations/writePipeline/writePipeline.js` (`WRITE_STEP_NAMES`, constructor, step calls), `src/createContainer.js`, `src/operations/writePipeline/steps/buildDocumentStep.js`, `src/operations/writePipeline/steps/build/patchBuilder.js`, `src/operations/writePipeline/steps/write/patchWriter.js`, `src/operations/writePipeline/steps/build/adminBuilder.js`, `src/operations/writePipeline/operations/patch/profile.js`, `src/operations/writePipeline/operations/admin/profile.js`
- Test: `src/tests/unit/operations/writePipeline/steps/serializeStep.test.js`, `src/tests/unit/operations/writePipeline/writePipeline.test.js`, plus the existing write integration tests named below.

**Interfaces:**
- Consumes: `FhirResourceWriteSerializer.serialize({ obj, context: { enrich: ALL_WRITE_ENRICHMENTS } })` (Task 2).
- Produces: `SerializeStep` with `runAsync({ items, context, profile }): Promise<void>`; step name `'serialize'`, placed after `'validateNewResource'` and before `'accessBeforeBuild'` in `WRITE_STEP_NAMES` and in the run order of `WritePipeline`. `BuildDocumentStep` no longer serializes `item.incoming`.

- [ ] **Step 1: Write the failing tests.**
  - `serializeStep.test.js`: an item whose `incoming` has an empty array and a bare reference ends with the empty array removed and the reference enriched, and `item.incoming` is the same object it was before; with `profile.itemErrorsFailItem` true a serialize error fails only that item with `WRITE_FAILURE_STAGE.BUILD`; with it false the error rejects; an item with no `_sourceAssigningAuthority` fails/rejects the same way.
  - `writePipeline.test.js`: update the step-order expectations so `serialize` sits between `validateNewResource` and `accessBeforeBuild`, and add a profile with `off: ['serialize']` that skips it.
  - Integration, in `src/tests/integration/writePipeline/referenceEnrichment/referenceEnrichment.test.js` (follow the layout of `src/tests/integration/patch/patch_fast_serializer/patch_fast_serializer.test.js`): POST, PUT and `$merge` of a resource with a bare `subject` reference, then read the stored document from Mongo and assert the three `_` fields; PATCH that `add`s a `subject` reference; a `$merge` batch of two resources where one is rejected by the access check (a resource the token's scopes do not cover) and the other is written; tenant isolation: two resources of different owners each get their own owner's authority on the same bare reference id, and `id|authority` in a reference overrides it.
- [ ] **Step 2:** Run these files; expect FAIL.
- [ ] **Step 3:** Implement `SerializeStep` in `serializeStep.js`: for each active item, `item.incoming = FhirResourceWriteSerializer.serialize({ obj: item.incoming, context: { enrich: ALL_WRITE_ENRICHMENTS } })`, with the failure handling of `BuildDocumentStep.buildOneAsync` (a thrown error becomes a `WriteFailure` at `WRITE_FAILURE_STAGE.BUILD` when `profile.itemErrorsFailItem === true`, otherwise it is rethrown).
- [ ] **Step 4:** Wire it: add `'serialize'` to `WRITE_STEP_NAMES`, take `serializeStep` in the `WritePipeline` constructor, and add `await this._runStepAsync({ run, name: 'serialize', step: this.serializeStep });` between the `validateNewResource` and `accessBeforeBuild` lines. Register `serializeStep` in `createContainer.js` and pass it to `WritePipeline`. Add `'serialize'` to the `off` lists of the PATCH profile and of `ADMIN_STEPS_OFF`.
- [ ] **Step 5:** In `BuildDocumentStep`, remove the serialization of `item.incoming` in `runAsync` and `buildOneAsync` (and the `serializesEachItem` branching it needs). Keep the builder call and its error handling.
- [ ] **Step 6:** In `patchBuilder.buildAsync`, where `item.candidate = resource` is set (after `fastUpdateMeta`), assign the serialized document with every enrichment on, and in `PatchWriter.queueUpdateAsync` remove its own `FhirResourceWriteSerializer.serialize` of `item.candidate`. In `adminBuilder`, add `context: { enrich: ALL_WRITE_ENRICHMENTS }` to its four `FhirResourceWriteSerializer.serialize` calls. If a PATCH test shows a no-op patch now writing a new version or the reverse, stop and report; do not change the no-op step.
- [ ] **Step 7:** Run the Step 1 files and these existing files; expect PASS: `src/tests/integration/patch/patch_fast_serializer/patch_fast_serializer.test.js`, `src/tests/integration/create/create_fast_serializer/create_fast_serializer.test.js`, and the admin write integration tests (find them under `src/tests/integration/admin` by searching for `adminBuilder`/`createPersonToPatientLink`).
- [ ] **Step 8:** Stage the changed and created files by path.

### Task 4: Other serialize-then-write callers

**Files:**
- Modify: `src/utils/auditLogger.js` (two sites), `src/admin/adminResourceWriter.js`, `src/dataLayer/repositories/mongoGroupMemberRepository.js`, `src/dataLayer/databaseExportManager.js` (two sites), `src/operations/import/import.js`, `src/operations/common/resourceValidator.js` (the profile resource), and any further site Step 1 finds.
- Test: `src/tests/integration/writePipeline/referenceEnrichment/referenceEnrichment.test.js` (extend)

**Interfaces:**
- Consumes: the `context.enrich` option (Task 2).

- [ ] **Step 1:** List every place that passes a serialized document to `FastDatabaseBulkInserter` (`insertOneAsync`, `replaceOneAsync`, `mergeOneAsync`) or `FastDatabaseUpdateManager`, by searching `src` for those calls and for `FhirResourceWriteSerializer.serialize`/`serializeByResourceType`. Sites that only read or export are not on the list.
- [ ] **Step 2: Write the failing tests** in the integration file: an audit write (a read request creates an AuditEvent with an `agent.who` reference, and the stored AuditEvent has the three fields), a Group member write (the stored `GroupMember` entity reference has them), an admin write, and an `$import` line. Plus the idempotence case: PUT the same body twice and `$merge` the same body twice; the second write leaves `meta.versionId` unchanged.
- [ ] **Step 3:** Run the file; expect the new cases to FAIL for the sites not yet changed.
- [ ] **Step 4:** At each listed site add `context: { enrich: ALL_WRITE_ENRICHMENTS }` to the serialize call. At each, confirm `_sourceAssigningAuthority` is set on the document when it is serialized; where it is not, serialize after the preSave call that sets it, or report the site if neither works.
- [ ] **Step 5:** Run the file; expect PASS.
- [ ] **Step 6:** Stage the changed files by path.

### Task 5: Remove the handler

**Files:**
- Modify: `src/createContainer.js` (the `ReferenceGlobalIdHandler` require and the chain entry), tests and comments that name the handler
- Delete: `src/preSaveHandlers/handlers/referenceGlobalIdHandler.js`, `src/tests/unit/preSaveHandlers/referenceGlobalIdHandler.test.js`

- [ ] **Step 1: Equivalence run, not committed.** In the scratchpad directory, write a script that loads every `*.json` under `src/tests` that has a `resourceType` (and every resource inside a Bundle or `{ entry: [...] }`), runs a copy through `FhirResourceWriteSerializer.serialize` and then the old handler, and a second copy through `FhirResourceWriteSerializer.serialize` with every enrichment on, then deep-compares. Skip resources without `_sourceAssigningAuthority` and resources the serializer rejects. Run it before deleting the handler. The only expected differences are `Immunization.education` entries. Show the user any other difference and stop.
- [ ] **Step 2:** Remove `new ReferenceGlobalIdHandler()` and its comment from the `preSaveManager` chain in `createContainer.js`, and the require. Delete the handler file and its unit test (its cases are covered by Task 1 and Task 2).
- [ ] **Step 3:** Search `src` for `ReferenceGlobalIdHandler` and `referenceGlobalIdHandler`. Update each remaining mention that is now false: the error text in `src/dataLayer/builders/groupMemberEventBuilder.js`, and the docstrings and comments in `src/utils/groupPromotion.js`, `src/operations/patch/strategies/groupMemberPatchStrategy.js`, `src/operations/common/resourceValidator.js`, `src/operations/common/groupMemberDedupe.js` and `src/utils/referenceEnricher.js`, so they name the write serializer's enrichment. Update the tests that assert on the old text or construct the handler (`src/tests/unit/createContainer.test.js`, `src/tests/unit/dataLayer/builders/groupMemberEventBuilder.test.js`, `src/tests/unit/operations/common/groupMemberDedupe.test.js`, `src/tests/unit/operations/search/proaConsentVulnerabilities.test.js`, `src/tests/integration/security/matrix/matrixFixtures.js`, and the three integration tests under `everything/` and `group/` that mention it).
- [ ] **Step 4:** Update fixtures that contain `Immunization.education` with a `reference` and `_uuid`: change the expected output to the new one (no `_` fields on `education`). Find them by running only the tests that load fixtures from the search in `src/tests` for `"education"` (the graphql immunization fixtures, `graphql_embeddables/immunization`, and the `search_by_multiple_codes` Task fixtures); do not run folders.
- [ ] **Step 5:** Run every test file changed in Steps 3 and 4, and `src/tests/integration/operations/preSave/preSave.test.js/preSave.test.js`; expect PASS.
- [ ] **Step 6:** Stage the changed and deleted files by path (`git add -A <path>` for deletions).

### Task 6: Pipeline spec

**Files:**
- Modify: `docs/specs/unified-write-pipeline.md`

- [ ] **Step 1:** In "Step order", add the serialize step after step 6 (renumbered, or as 6a) with its reason: step 7's patient-scope check reads the enriched reference `_uuid`, and the meta check in step 6 must give its per-resource error before enrichment asserts the authority. State that "Build new doc" no longer serializes the body, that PATCH and admin serialize inside their builders, and that PATCH and admin turn the step off.
- [ ] **Step 2:** Under "Changes to announce", add an entry: `Immunization.education[].reference` no longer gets `_uuid`, `_sourceId` and `_sourceAssigningAuthority`; stored entries lose them at their next write.
- [ ] **Step 3:** Search `adrs/` for the step order; if an ADR lists the steps, add the new step to it. Stage the changed docs by path.

---

## Self-review

- Spec coverage: enrichment function (Task 1), serializer and generator (Task 2), new step, `BuildDocumentStep`, PATCH, admin (Task 3), other callers (Task 4), handler removal, equivalence run and `Immunization.education` fix (Task 5), stored-doc check (Task 0), spec updates (Task 6), tenant isolation (Task 1 authority cases, Task 2 resource-authority test).
- Names: `enrichReference`, `context.enrich`, `SerializeStep` / `'serialize'` are the same in every task.
