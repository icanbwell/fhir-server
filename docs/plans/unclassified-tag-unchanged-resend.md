# Sensitivity labels on an unchanged write: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** For a tagged type without an honoured suppress header, compare the stored copy with the labels saving would give it, so labels never decide whether a write is a change, on every write path.

**Architecture:** `ResourceMerger.applySavedSensitivityLabels` gives a copy of the stored document exactly one `unclassified` when the type is tagged and the header is not honoured. `fastMergeResourceAsync` uses it on its compare base and its patch base, which covers `$merge`, `$import`, PUT, GraphQL mutations and the data-layer callers. `PatchBuilder` uses it on the hydrated copy before its compare. The `$merge`-only mechanism this replaces is removed.

**Tech Stack:** Node 24, CommonJS, Jest, MongoDB Memory Server.

**Spec:** `docs/specs/unclassified-tag-unchanged-resend.md`

## Global Constraints

- No ticket or incident IDs in code, comments, tests, test names, docs or specs.
- No explanatory inline comments; JSDoc on every new or changed function says what it does.
- Synthetic data only in fixtures and tests.
- Multi-input behaviour gets one `test.each`.
- Unit tests: `yarn jest --config jest.unit.config.js --runInBand --forceExit <path>`. Integration
  tests: `yarn jest --runInBand --forceExit <path>`. When Docker is down, use the Mongo-only scratch
  config (a `globalSetup` that calls only `startTestMongoServerAsync`).
- Run only the tests named in a task, never a folder or full sweep.
- Stage your own files with explicit paths after each task. Never commit or push.

## Review Focus

- A `$merge`/PUT whose content changed, onto a classified stored document, must still save exactly
  `[unclassified]`: the patch base, not only the compare base, carries the saved labels (Task 1 unit test, Task 3 rows).
- Data-layer callers (`fastDatabaseUpdateManager`) re-merge the candidate with the stored document
  at write time: their result must keep exactly `[unclassified]`, not the stored label (Task 1 unit test on the merged result).
- `item.stored` and the caller's `currentResource` keep their labels as stored after the merge
  (only copies are changed), so later steps and the history copy are unaffected (Task 1 unit test).
- An untagged type and an honoured header see no change: a labels-only write still writes (Task 1 unit rows, Task 3 honoured rows).
- A PATCH whose ops touch `/meta/security` without the header writes nothing when the content is
  the same (Task 3 PATCH labels-only row).

---

### Task 1: The saved-labels rule in `ResourceMerger`, and removal of the `$merge`-only mechanism

**Files:**
- Modify: `src/preSaveHandlers/handlers/unclassifiedSensitivityTagHandler.js` (export the pure label rule)
- Modify: `src/operations/common/resourceMerger.js`
- Modify: `src/operations/writePipeline/steps/build/smartMergeBuilder.js`
- Test: `src/tests/unit/operations/common/resourceMerger.test.js`

**Interfaces:**
- Produces: `UnclassifiedSensitivityTagHandler.onlyUnclassified(security: Array<Object|null>): Array<Object|null>`,
  the handler's current `_onlyUnclassified` made static in place (same behaviour, same array returned
  when it is already only `unclassified`). The handler calls it; `_unclassifiedTag`/`_unclassifiedId`
  become static in place too.
- Produces: `ResourceMerger.applySavedSensitivityLabels({ resource: Object, requestInfo: FhirRequestInfo }): Object`.
  Mutates and returns `resource`. When `sensitivityLabelsReplacedOnSave({ resourceType: resource.resourceType, preSaveOptions: PreSaveOptions.fromRequestInfo(requestInfo) })`
  is true, sets `resource.meta.security = onlyUnclassified(resource.meta.security ?? [])`, creating
  `meta` when absent and leaving a present non-array `meta.security` alone; otherwise changes nothing.
  Callers pass a copy.

- [ ] **Step 1: Write the failing unit tests**

Replace the `compareSentSensitivityLabels` tests (the `leaves the sent labels as they are with
leaveSensitivityTags` row and the `mergeComparingSentLabelsAsync` block in `overWriteNonWritableFields
sensitivity tags`) with a `describe('fastMergeResourceAsync with the labels saving gives the stored copy')`.
Its merger uses a `preSaveManager` mock that sets `_uuid` and then runs a real
`UnclassifiedSensitivityTagHandler` with the merger's config, and a config that tags `DiagnosticReport`.
Stored: `{ ...stored([OWNER, AUTHORITY, ACCESS, sti]), status: 'final' }`, `meta.lastUpdated` a Date.

```js
it.each([
    ['an identical body', (b) => {}, undefined, null],
    ['a body with another label', (b) => b.meta.security.splice(3, 1, { ...mammo }), undefined, null],
    ['a body with no label', (b) => b.meta.security.splice(3, 1), undefined, null],
    ['a body with a changed field', (b) => { b.status = 'amended'; }, undefined, [UNCLASSIFIED]],
    ['a body with a changed field, from a delegate', (b) => { b.status = 'amended'; }, AUTH_USER_TYPES.delegatedUser, [UNCLASSIFIED]],
    ['a body with another label, from a delegate', (b) => b.meta.security.splice(3, 1, { ...mammo }), AUTH_USER_TYPES.delegatedUser, null]
])('%s onto a classified stored document', async (_n, change, userType, savedCodes) => {
    // expect(updatedResource === null).toBe(savedCodes === null)
    // when not null: sensitivity codes of updatedResource.meta.security toEqual(savedCodes)
});

it.each([
    ['the type is not tagged', { taggedTypes: [] }],
    ['the suppress header is honoured', { headers: { 'x-suppress-unclassified-tag': 'true' } }]
])('a body with another label returns an update when %s', ...); // updatedResource not null

it('leaves the caller\'s stored document as stored', ...);
// after a merge with a changed field: currentResource.meta.security still contains sti
```

Keep the Composition date-only `it.each` rows and their expected `written` values, removing only the
`compareSentSensitivityLabels: true` argument; give that merger the same real-handler mock.

- [ ] **Step 2: Run them to verify they fail**

Run: `yarn jest --config jest.unit.config.js --runInBand --forceExit src/tests/unit/operations/common/resourceMerger.test.js`
Expected: FAIL on the identical-body / other-label / no-label rows (an update is returned today without the flag).

- [ ] **Step 3: Implement**

- Make `onlyUnclassified` a static method of the handler, in place; the handler uses it.
- Add `applySavedSensitivityLabels` to `ResourceMerger`.
- In `fastMergeResourceAsync`: `currentResourceWithAttachmentData = this.applySavedSensitivityLabels({ resource: deepcopy(currentResource), requestInfo })`
  and the `fastApplyPatch` base `this.applySavedSensitivityLabels({ resource: deepcopy(currentResource), requestInfo })`.
  Every other use of `currentResource` stays (the attachment transforms must keep mutating the caller's object).
- Remove `compareSentSensitivityLabels`, `comparingSentLabels`, `savesStoredBack`, `savesAsStored`,
  `sensitivityTagsOf`, `withoutSensitivityTags` (if nothing else uses them) and the
  `leaveSensitivityTags` early return and its docstring clause in `updateSensitivityTags`;
  `preSaveOptions` in `fastMergeResourceAsync` is `PreSaveOptions.fromRequestInfo(requestInfo)` again.
- In `SmartMergeBuilder.buildFromStoredAsync`, remove `compareSentSensitivityLabels: true` and the
  docstring sentence about comparing labels as sent. Keep its `forStoredCopy` preSave of `item.stored`.

- [ ] **Step 4: Run the unit tests to verify they pass**

Run: `yarn jest --config jest.unit.config.js --runInBand --forceExit src/tests/unit/operations/common/resourceMerger.test.js src/tests/unit/preSaveHandlers/unclassifiedSensitivityTagHandler.test.js src/tests/unit/operations/writePipeline/steps/build/replaceBuilder.test.js`
Expected: PASS.

- [ ] **Step 5: Stage**

```bash
git add src/preSaveHandlers/handlers/unclassifiedSensitivityTagHandler.js src/operations/common/resourceMerger.js src/operations/writePipeline/steps/build/smartMergeBuilder.js src/tests/unit/operations/common/resourceMerger.test.js
```

### Task 2: PATCH compares with the saved labels

**Files:**
- Modify: `src/operations/writePipeline/steps/build/patchBuilder.js`
- Test: `src/tests/unit/operations/writePipeline/steps/build/patchBuilder.test.js`

**Interfaces:**
- Consumes: `ResourceMerger.applySavedSensitivityLabels({ resource, requestInfo })` (Task 1).

- [ ] **Step 1: Write the failing unit test**

```js
it.each([
    ['a no-op replace of status', [{ op: 'replace', path: '/status', value: 'final' }], null],
    ['a replace of meta.security with another label', /* stored non-sensitivity entries + MAMMO */, null],
    ['a change of status', [{ op: 'replace', path: '/status', value: 'amended' }], [UNCLASSIFIED]]
])('%s onto a classified stored document of a tagged type', async (_n, patch, savedCodes) => {
    // stored carries [OWNER, ACCESS, AUTHORITY, sti]; no suppress header
    // expect(item.candidate === null).toBe(savedCodes === null); else codes toEqual(savedCodes)
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `yarn jest --config jest.unit.config.js --runInBand --forceExit src/tests/unit/operations/writePipeline/steps/build/patchBuilder.test.js`
Expected: FAIL on the first two rows (a candidate is built today).

- [ ] **Step 3: Implement**

In `PatchBuilder.buildAsync`, call `this.resourceMerger.applySavedSensitivityLabels({ resource: hydrated, requestInfo })`
after `enrichAndMergeMembers` and before `appliedPatchAsync` (after the patch is applied, so the
patch's `meta.security` indexes refer to the stored entries). `hydrated` is already the builder's own
copy. Update the class and `buildAsync` JSDoc.

- [ ] **Step 4: Run it to verify it passes**

Same command. Expected: PASS.

- [ ] **Step 5: Stage**

```bash
git add src/operations/writePipeline/steps/build/patchBuilder.js src/tests/unit/operations/writePipeline/steps/build/patchBuilder.test.js
```

### Task 3: Integration rows for every non-delegated path

**Files:**
- Create: `src/tests/integration/operations/unclassifiedTagOnUpdate/unclassifiedTagOnUpdate.unchangedWrite.test.js`
- Modify: `src/tests/integration/operations/unclassifiedTagOnUpdate/unclassifiedTagOnUpdate.labelOnlyAndUnchanged.test.js`
- Modify (only if a helper is needed by both files): `src/tests/integration/operations/unclassifiedTagOnUpdate/unclassifiedTagOnUpdateHelpers.js`

**Interfaces:**
- Consumes: the helpers in `unclassifiedTagOnUpdateHelpers.js` (`seedAsync`, `readStoredAsync`,
  `sensitivityCodes`, `headersOf`, `HEADER`, `waitForRequestAsync`, `expectWritten`, `label`).

- [ ] **Step 1: Write the new file**

A config that tags `Observation` and `CareTeam`. A `classifyAsync(request, resourceType, id)` that
does what the classifier does: an honoured `$merge` whose `meta.security` is
`[{ id: '<synthetic uuid>', system, code: HIVST }, { id: '<stored unclassified id>-delete' }]`.
Paths: `put`, `patch`, `merge`, `mergeNotSmart` (`$merge?smartMerge=false`) on `Observation`, and
`graphql` (`updatePreferredProviders` on `CareTeam`, seeded through the mutation itself, following
the mutation in `unclassified_sensitivity_tag_with_delegated_access.test.js`). One `test.each` over
paths × these rows, after create + `classifyAsync`:

| Row | Sent | Expected |
|---|---|---|
| unchanged | the created body (PATCH: replace `status` with its value) | `updated`/version unchanged ('2'), codes `[HIVST]` |
| labels only | the body with `MAMMO` (PATCH: replace `meta.security` with the stored non-sensitivity entries + `MAMMO`) | version '2', codes `[HIVST]` |
| a changed field | `status: 'amended'` (GraphQL: another `name`) | version '3', codes `[UNCLASSIFIED]` |

And one `test.each(['put', 'patch', 'merge'])` with `HEADER.honoured`: labels only, sending `MAMMO`
→ version '3', codes `[MAMMO]`.

- [ ] **Step 2: Update the rows that pinned the old rule in `labelOnlyAndUnchanged.test.js`**

- `labelOnlyCases` (update/patch sending the stored labels, update/patch/merge sending another
  label): rename to "...keeps the version and the stored labels" and expect version '1', codes `[MAMMO]`.
- `unchangedContentMergeCases`: `stored with no label, that sends a label` and `...sends unclassified`
  become `{ written: false }` with codes `[]`.
- The "resend of the classifier's label without its id" test: expect `updated: false`, version '2',
  codes `[HIVST]`, and rename it.

- [ ] **Step 3: Run both files**

Run: `yarn jest --runInBand --forceExit src/tests/integration/operations/unclassifiedTagOnUpdate/unclassifiedTagOnUpdate.unchangedWrite.test.js src/tests/integration/operations/unclassifiedTagOnUpdate/unclassifiedTagOnUpdate.labelOnlyAndUnchanged.test.js`
Expected: PASS. (Run the new file against Task 1+2's code; to see it fail first, run it with Task 1
and 2's production changes stashed only if the reviewer asks.)

- [ ] **Step 4: Run the other suites of the folder that pin labels**

Run: `yarn jest --runInBand --forceExit src/tests/integration/operations/unclassifiedTagOnUpdate/unclassifiedTagOnUpdate.honouredHeader.test.js src/tests/integration/operations/unclassifiedTagOnUpdate/unclassifiedTagOnUpdate.dateOnlyChange.test.js src/tests/integration/operations/unclassifiedTagOnUpdate/unclassifiedTagOnUpdate.taggedTypeNoHonouredHeader.test.js src/tests/integration/operations/unclassifiedTagOnUpdate/unclassifiedTagOnUpdate.untaggedTypeNoHonouredHeader.test.js`
Expected: PASS, unchanged.

- [ ] **Step 5: Stage** the files you created or changed, by path.

### Task 4: Delegated rows

**Files:**
- Modify: `src/tests/integration/patientScope/delegated_writes/delegatedWritesSensitivity.test.js`

**Interfaces:**
- Consumes: `delegatedWritesCommon.js` (`seedAsync`, `questionnaireResponse({ labels })`,
  `delegatedHeaders`, `writeOutcome`, `singleMergeEntry`, `readStoredAsync`, `sensitivityCodes`, `LABEL`).

- [ ] **Step 1: Write the rows**

In "Sensitivity labels on what is saved": the existing `$merge that resends the same body with a
label onto a resource stored with no label` row becomes `written: false`, codes `[]`. Add one
`test.each` over `update` (PUT), `patch` and `merge` onto a stored `QuestionnaireResponse` with
`[LABEL.MAMMO]` (a label the write Consent permits):

| Row | Sent | Expected |
|---|---|---|
| unchanged | the stored body (PATCH: replace `status` with its value) | allowed, version '1', codes `[MAMMO]` |
| labels only | the body with `[LABEL.HIVST]` (PATCH: replace `meta.security` likewise) | allowed, version '1', codes `[MAMMO]` |

Add `delegated create of a tagged type saves only unclassified` if no existing row covers it (check
the `create` rows first).

- [ ] **Step 2: Run it**

Run: `yarn jest --runInBand --forceExit src/tests/integration/patientScope/delegated_writes/delegatedWritesSensitivity.test.js`
Expected: PASS.

- [ ] **Step 3: Stage** the file.

### Task 5: Docs

**Files:**
- Modify: `readme/unclassifiedDataTagging.md` (the "Unchanged `$merge` / `$import`" bullet becomes the rule for every path)
- Modify: `readme/delegatedActorAccess.md` (the tagged-types bullet)
- Modify: `docs/specs/delegated-writes.md` (the paragraph on `compareSentSensitivityLabels`)

- [ ] **Step 1:** Replace each description of "compare with the labels as sent" / `savesAsStored` /
  `compareSentSensitivityLabels` with the spec's rule: without an honoured header, labels are not a
  difference for a tagged type on any write path (PUT, PATCH, `$merge` with or without
  `smartMerge=false`, `$import`, GraphQL mutations), for every caller; the same content writes no
  version and keeps the stored labels; a changed field saves only `unclassified`; with the header
  honoured, labels are compared and saved as sent.
- [ ] **Step 2:** `grep -rn "compareSentSensitivityLabels\|savesAsStored\|labels as sent" readme docs src` returns only the intended hits (none in code).
- [ ] **Step 3: Stage** the three files and the spec (`docs/specs/unclassified-tag-unchanged-resend.md`) and this plan.

### Task 6: Lint and security review

- [ ] **Step 1:** `yarn run lint` on the changed files (or `make lint`). Expected: no new errors.
- [ ] **Step 2:** Read `review.md` and check the staged diff against it (writes path). Note that no
  data access path or tenant filter changes.
