# Dates and preSave handlers in the write serializer: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Dates move into `writeSerialize` (strings in memory until the bulk inserter flushes,
`Date`s in place at the flush), then every preSave handler moves into the write serializer and
`PreSaveManager` is deleted.

**Architecture:** A `DATES` write enrichment with a direction in the serializer context
(`dateForm: 'string' | 'date'`). With `DATE_FIELDS_FROM_FIELD_TYPES` off, the root
`serialize` runs today's path-rule walk once in that direction; with it on, generated entries for
every `instant`-typed property convert the value during the serializer's own walk. Part B adds a
root step to `serialize` that does what the preSave chain does today.

**Tech Stack:** Node 24 (CommonJS), Jest with MongoMemoryServer, Python 3 + Jinja2 serializer
generator (`generatorScripts/serializers/`).

**Spec:** `docs/specs/write-serializer-presave-unification.md`. Read it before any task; this plan
argues from it and does not repeat its reasons.

## Global Constraints

- Part A (Tasks 1 to 5) is one PR on its own branch. Part B (Tasks 6 to 8) is a second PR, on a
  branch created from the Part A branch when Part A is done.
- Never `git commit` or `git push`. Each task ends by staging its own files with explicit paths
  (`git add <path> ...`), never `git add -A` or `.`.
- No ticket or incident IDs (`ABC-1234`) in code, comments, tests, test names or docs.
- No explanatory inline comments; JSDoc on every new class and function saying what it does.
- New files and folders under `src/` are camelCase. Tests go under `src/tests/unit/<path of the
  file covered>.test.js` or `src/tests/integration/...`.
- Never edit files under `src/fhir/writeSerializers/4_0_0/{resources,complexTypes,backboneElements}`
  by hand. Change `generatorScripts/serializers/` and regenerate:
  with a Python venv that has `lxml` and `jinja2`, run
  `python generatorScripts/serializers/generate_fast_serializers.py`, then (after `nvm use`)
  `node node_modules/.bin/eslint --fix "src/fhir/writeSerializers/4_0_0/**/*.js"`
  (or `make serializers` with Docker).
- Run a test file with:
  `nvm use && node node_modules/.bin/jest --runInBand --forceExit <path>`.
  Run only the tests the task names plus the existing tests of the files it changes; never the
  whole suite or a whole folder.
- Integration tests use `commonBeforeEach`/`createTestRequest` from `src/tests/integration/common.js`.
  A test that needs the flag on sets `process.env.DATE_FIELDS_FROM_FIELD_TYPES = '1'` before
  `createTestRequest` and deletes it in `afterEach`; the container is built once per file, so put
  flag-on tests in their own file.
- PHI: synthetic ids and values only.
- Lint: `nvm use && node node_modules/.bin/eslint <changed files>` is clean before staging.

## Review Focus

- A date string a client sends in a non-canonical form (`2020-01-01T00:00:00Z`, `2020-01-01T05:30:00+05:30`) for a field already stored with the same instant: an unchanged resend writes no version. Pinned in Task 4.
- A PATCH whose value for an `instant` field is a non-canonical string for the stored instant: no version. Pinned in Task 4.
- A document written in one request and merged again in the same request (same `_uuid`, the bulk inserter's same-request merge): the second merge still sees strings and the stored value ends up a `Date`. Pinned in Task 3.
- An `instant` field holding an unparseable string (`"bad date"`): kept as sent, in both directions, under both rules. Pinned in Task 1 and Task 2.
- An access log write and an AuditEvent write in the same request as a resource write: the access log document is untouched by the flush, `AuditEvent.recorded` is stored as a `Date`. Pinned in Task 3.

---

## Part A: dates in the write serializer

### Task 1: The flag and the date rules

**Files:**
- Modify: `src/utils/configManager.js` (new getter next to `preSaveCodingIdUpdateResources`)
- Create: `src/fhir/dates/dateForm.js`
- Create: `src/fhir/dates/instantValue.js`
- Create: `src/fhir/dates/pathDateRule.js`
- Test: `src/tests/unit/fhir/dates/instantValue.test.js`
- Test: `src/tests/unit/fhir/dates/pathDateRule.test.js`

**Interfaces:**
- Produces:
  - `configManager.dateFieldsFromFieldTypes: boolean`, `isTrue(env.DATE_FIELDS_FROM_FIELD_TYPES)`.
  - `DATE_FORM = Object.freeze({ STRING: 'string', DATE: 'date' })` from `dateForm.js`.
  - `toDateForm(value, dateForm) -> *` from `instantValue.js`: in `STRING`, a `Date` becomes
    `toISOString()`, a string `new Date()` parses becomes `new Date(value).toISOString()`, anything
    else is returned as is; in `DATE`, a parseable string becomes `new Date(value)`, anything else
    (a `Date`, an unparseable string) is returned as is. An array is mapped item by item.
  - `stringifyAllDates(resource) -> void` from `instantValue.js`: in place, every `Date` at any
    depth becomes `toISOString()`, except `resource.meta.lastUpdated`.
  - `applyPathDateRule({ resource, dateForm }) -> void` from `pathDateRule.js`: in place, one walk.
    Selection is today's `DateColumnHandler.shouldUpdate` (path with array indices removed, checked
    with `isColumnDateTimeType(resource.resourceType, path)`), including today's array-item
    behaviour. In `STRING`: every `Date` at any path except root `meta.lastUpdated` becomes an ISO
    string, and a selected string goes through `toDateForm(value, STRING)`. In `DATE`: every
    selected value goes through `toDateForm(value, DATE)`, root `meta.lastUpdated` included.

- [ ] **Step 1: Write the failing tests**

`instantValue.test.js`, one `test.each` table for `toDateForm` with rows `[input, dateForm, expected]`:
`'2020-01-01T00:00:00Z'`/STRING → `'2020-01-01T00:00:00.000Z'`;
`'2020-01-01T05:30:00+05:30'`/STRING → `'2020-01-01T00:00:00.000Z'`;
`new Date('2020-01-01T00:00:00.000Z')`/STRING → `'2020-01-01T00:00:00.000Z'`;
`'bad date'`/STRING → `'bad date'`; `'bad date'`/DATE → `'bad date'`;
`'2020-01-01T00:00:00.000Z'`/DATE → `new Date('2020-01-01T00:00:00.000Z')`;
a `Date`/DATE → the same `Date`; `['2020-01-01T00:00:00Z', 'bad date']`/STRING →
`['2020-01-01T00:00:00.000Z', 'bad date']`.
One test for `stringifyAllDates`: a resource with a `Date` in `meta.lastUpdated`, in
`instance[0].expiry` and in `contained[0].issued` keeps `meta.lastUpdated` a `Date` and turns the
other two into ISO strings.

`pathDateRule.test.js`:
- A parity `test.each` over the fixtures in
  `src/tests/integration/operations/preSave/preSaveDate/fixtures/` plus these synthetic resources:
  `{ resourceType: 'CarePlan', instantiatesCanonical: ['PlanDefinition/1'], instantiatesUri: ['urn:oid:1.2.3'], contained: [{ resourceType: 'Observation', issued: '2020-01-01T00:00:00Z' }], period: { start: '2020' } }`,
  `{ resourceType: 'Substance', instance: [{ expiry: '2021-05' }] }`,
  `{ resourceType: 'Contract', signer: [{ signature: [{ when: '2020-01-01T00:00:00Z' }] }] }`,
  `{ resourceType: 'Observation', issued: '2020-01-01T00:00:00Z', meta: { lastUpdated: '2024-04-17T15:18:45.000Z' } }`.
  For each: a deep copy through `new DateColumnHandler().preSaveAsync` and another through
  `applyPathDateRule({ dateForm: DATE })` are `toEqual`.
- `STRING` after `DATE` on the same table gives every selected field as
  `new Date(original).toISOString()` (unparseable kept), root `meta.lastUpdated` still a `Date`.
- `STRING` on `{ resourceType: 'Patient', birthDate: new Date('2020-01-01T00:00:00.000Z') }` gives
  `birthDate: '2020-01-01T00:00:00.000Z'` (a `Date` in an unselected field).

- [ ] **Step 2: Run both test files; expect failures for missing modules**

- [ ] **Step 3: Implement the getter, `dateForm.js`, `instantValue.js` and `pathDateRule.js`**

`applyPathDateRule` keeps `DateColumnHandler`'s walk (`extendPath`, the `\.\d+(\.|$)` clean-up),
synchronous, without the class.

- [ ] **Step 4: Run both test files; expect PASS**

- [ ] **Step 5: Stage**

`git add src/utils/configManager.js src/fhir/dates src/tests/unit/fhir/dates`

### Task 2: Dates in `writeSerialize`

**Files:**
- Modify: `src/fhir/writeEnrichments.js` (add `DATES: 'dates'`)
- Modify: `src/fhir/baseFhirResourceSerializer.js` (root scope, root date hook, `serializeInstant`, `serializeRootLastUpdated` defaults)
- Modify: `src/fhir/fhirResourceWriteSerializer.js` (write-side `serializeInstant`, `serializeRootLastUpdated`)
- Modify: `generatorScripts/serializers/template.javascript.serializer.jinja2` (`render_property_map`)
- Regenerate: `src/fhir/writeSerializers/4_0_0/**`
- Test: `src/tests/unit/fhir/writeSerializerDates.test.js`

**Interfaces:**
- Consumes: Task 1's `DATE_FORM`, `toDateForm`, `stringifyAllDates`, `applyPathDateRule`,
  `configManager.dateFieldsFromFieldTypes`.
- Produces:
  - `WRITE_ENRICHMENT.DATES = 'dates'`; `ALL_WRITE_ENRICHMENTS` includes it.
  - Context fields: `dateForm` (`DATE_FORM`, default `STRING` when `DATES` is on and it is unset),
    `storedDocument: boolean` (the caller loaded it from Mongo), and an internal
    `insideResource: true` set by `serialize`/`serializeByResourceType` on the context it passes
    down, so a nested resource (`contained`, Bundle entry) is not treated as the root.
  - At the root (`!SerializerClass && !context.insideResource`), when `DATES` is on: with the flag
    off, `applyPathDateRule({ resource: obj, dateForm })` before the walk; with the flag on and
    `dateForm === STRING && context.storedDocument`, `stringifyAllDates(obj)` before the walk. The
    rule is read from `BaseSerializer.configManager` (lazy-required, as `getSerializer` does).
  - Static `serializeInstant({ obj, context })` on `BaseFhirResourceSerializer` returns `obj`; the
    write serializer's version returns `toDateForm(obj, context.dateForm)` when `DATES` is on and
    the flag is on, else `obj`.
  - Static `serializeRootLastUpdated({ obj, context })`: base returns `obj`; write version: inside a
    nested resource, same as `serializeInstant`; at the root, `toDateForm(obj, DATE)` in the `DATE`
    direction with the flag on, else `obj`.
  - Generator: a primitive property with `property.type_ == "instant"` renders as
    `'<name>': () => ({ serializeFunction: 'serializeInstant' })`; `Meta.lastUpdated` renders with
    `serializeFunction: 'serializeRootLastUpdated'`. Nothing else in the generated output changes.

- [ ] **Step 1: Confirm the generator reproduces the current files**

Run the generator command from Global Constraints. `git status --short src/fhir/writeSerializers`
shows nothing. If it shows changes, stop and report them.

- [ ] **Step 2: Write the failing tests**

`writeSerializerDates.test.js`, two `describe` blocks, one per flag value (set
`BaseSerializer.setConfigManager` with a `ConfigManager` whose `dateFieldsFromFieldTypes` is
stubbed). Each uses `FhirResourceWriteSerializer.serialize({ obj, context: { enrich: [WRITE_ENRICHMENT.DATES], dateForm } })`.
- Flag on, `test.each` rows `[resource, dateForm, path, expected]`:
  `Observation.issued '2020-01-01T00:00:00Z'` STRING → `'2020-01-01T00:00:00.000Z'`, DATE → `Date`;
  `Observation.effectiveInstant` same; `Contract.signer[0].signature[0].when` DATE → `Date`;
  `contained[0]` Observation `issued` DATE → `Date`; `contained[0].meta.lastUpdated` string DATE →
  `Date`; `Patient.extension[0].valueInstant` DATE → `Date`;
  `CarePlan.instantiatesCanonical[0] 'PlanDefinition/1'` DATE → `'PlanDefinition/1'`;
  `Substance.instance[0].expiry '2021-05'` DATE → `'2021-05'`;
  `Observation.issued 'bad date'` both directions → `'bad date'`;
  root `meta.lastUpdated` `Date` STRING → the same `Date`; root `meta.lastUpdated` ISO string DATE →
  `Date`.
  One more: `storedDocument: true`, STRING, `Substance.instance[0].expiry` holding a `Date` →
  ISO string.
- Flag off: the same table through the path rule gives what `applyPathDateRule` gives (compute the
  expectation with it on a deep copy).
- Without `DATES` in `enrich` (and with no `enrich`), nothing date-related changes in either
  direction.
- `FhirResourceReadSerializer.serialize` and `FhirResourceWriteNormalizeSerializer.serialize` leave
  an `issued` `Date` and string unchanged.

- [ ] **Step 3: Run the test file; expect failures**

- [ ] **Step 4: Implement the enrichment, the base and write serializer methods, the template change; regenerate**

- [ ] **Step 5: Run the new test file and `src/tests/unit/fhir/writeSerializerReferenceEnrichment.test.js`; expect PASS**

- [ ] **Step 6: Stage**

`git add src/fhir/writeEnrichments.js src/fhir/baseFhirResourceSerializer.js src/fhir/fhirResourceWriteSerializer.js generatorScripts/serializers src/fhir/writeSerializers src/tests/unit/fhir/writeSerializerDates.test.js`

### Task 3: Wire the directions in and take `DateColumnHandler` out of the chain

**Files:**
- Modify: `src/createContainer.js:369` (remove `new DateColumnHandler()` from the chain and its require)
- Modify: `src/dataLayer/databaseBulkLoader.js:118`, `src/operations/writePipeline/steps/load/accessFilteredFinder.js:86`, `src/operations/writePipeline/steps/load/anyTenantFinder.js:50`: context `{ enrich: [WRITE_ENRICHMENT.CODING_IDS, WRITE_ENRICHMENT.DATES], dateForm: DATE_FORM.STRING, storedDocument: true }`
- Modify: the stored-doc load of `$import` Task writes (`src/operations/writePipeline/operations/import/importTaskWriter.js`, the supplied stored doc) and the reload in `src/dataLayer/fastDatabaseUpdateManager.js` (concurrency replay): same context
- Modify: `src/operations/writePipeline/steps/build/patchBuilder.js:262-264` and `smartMergeBuilder.js:135-138`: add `WRITE_ENRICHMENT.DATES` to `enrich`
- Modify: `src/dataLayer/fastDatabaseBulkInserter.js` `performBulkForResourceTypeAsync`: before the executor runs, unless `isAccessLogOperation`, `FhirResourceWriteSerializer.serialize({ obj: operation.resource, context: { enrich: [WRITE_ENRICHMENT.DATES], dateForm: DATE_FORM.DATE } })` for each operation, in place
- Modify: `src/dataLayer/fastDatabaseUpdateManager.js` direct writes (`:111`, `:132`, `:244`): the same call on the document before the write
- Modify: `docs/specs/unified-write-pipeline.md`, "Step order": the four lines listed under "Pipeline steps" in the spec
- Test: `src/tests/integration/operations/dates/datesFlagOff.test.js`

**Interfaces:**
- Consumes: Task 2's enrichment, context fields and `DATE_FORM`.
- Produces: stored docs in string form after load (`meta.lastUpdated` a `Date`); every Mongo write
  converts in place at the flush.

- [ ] **Step 1: Write the failing integration test**

`datesFlagOff.test.js` (flag unset):
- POST an `Observation` with `issued: '2020-01-01T00:00:00Z'`; read the Mongo document from
  `Observation_4_0_0`: `issued` is a `Date` equal to `2020-01-01T00:00:00.000Z`,
  `meta.lastUpdated` a `Date`. GET returns `issued: '2020-01-01T00:00:00.000Z'`.
- `$merge` the same Observation twice in one request body (same id, second adds a `note`): the
  stored `issued` is a `Date` and the result is one document with the note.
- POST a resource while access logging writes to Mongo: capture the document `AccessLogger` hands to
  `getOperationForResourceAsync` (jest spy, call through); the stored access-log document has the
  same keys and the same value types. The request's `AuditEvent` in `AuditEvent_4_0_0` has
  `recorded` as a `Date`.
- An unchanged `$merge` resend of the POSTed Observation with `issued: '2020-01-01T05:30:00+05:30'`
  returns `updated: false` and leaves `meta.versionId` `'1'`.

- [ ] **Step 2: Run it before the change; record which assertions fail (some pass today)**

- [ ] **Step 3: Make the changes listed under Files**

The same-request merges (`fastDatabaseBulkInserter.js:590/622`) run before the flush and so see
strings; do not convert at queue time.

- [ ] **Step 4: Run the new test, `src/tests/integration/operations/preSave/preSaveDate/preSaveDate.test.js`, `src/tests/unit/operations/writePipeline/steps/serializeStep.test.js`, and the existing tests of every changed file; expect PASS**

`preSaveDate.test.js` calls `PreSaveManager` directly; where it asserts dates come out of preSave,
change it to assert the stored Mongo document after a write instead.

- [ ] **Step 5: Stage**

Every file under Files, by path.

### Task 4: Remove the `Date`-to-string passes and their copies; delete `DateColumnHandler`

**Files:**
- Modify: `src/operations/common/resourceMerger.js:610-617` (both reverse passes and the handler require)
- Modify: `src/operations/writePipeline/steps/build/patchBuilder.js:286-291` and `:322-328`: drop the reverse passes; build one copy of `resource` and use it for both the schema check and the compare
- Modify: `src/operations/common/resourceValidator.js:436-438` (reverse pass; keep the `meta.lastUpdated` delete at `:440`)
- Modify: `src/operations/writePipeline/steps/build/smartMergeBuilder.js:110-111` (the `lastUpdated` ISO conversion)
- Modify: `src/graphql/resolvers/custom/patient.js:1439-1441`, `src/graphql/resolvers/custom/careTeam.js:106-108` (reverse passes), after confirming the documents they get come from a Task 3 load path; if one does not, add the stored-doc context at its load instead
- Modify: `src/dataLayer/fastDatabaseUpdateManager.js:236` (the `deepcopy` that exists only to preSave a copy; keep the preSave on the document itself until Part B)
- Delete: `src/preSaveHandlers/handlers/dateColumnHandler.js`, `src/tests/unit/preSaveHandlers/dateColumnHandler.test.js`; in `pathDateRule.test.js` replace the parity rows with the expected values they produced (inline literals)
- Test: `src/tests/integration/operations/dates/datesUnchangedResend.test.js`

**Interfaces:**
- Consumes: Task 3's string-form stored docs.

- [ ] **Step 1: Write the failing tests**

`datesUnchangedResend.test.js`, `test.each` over `PUT`, `$merge` (smart), `$merge` with
`smartMerge=false` and `PATCH`:
- Create an `Observation` with `issued: '2020-01-01T00:00:00Z'` and `effectiveInstant`; resend it
  unchanged with `issued: '2020-01-01T05:30:00+05:30'` (PATCH: `replace /issued` with that value):
  no new version, `meta.versionId` stays `'1'`, `_history` has one entry.
- Resend with `meta.lastUpdated: '1999-01-01T00:00:00.000Z'` in the body and one real change: the
  stored `meta.lastUpdated` is the server's (after the test start), a `Date`.
- A real change to `issued` writes version `'2'` with the new `Date`.

- [ ] **Step 2: Run it; it should pass already (Task 3 made it green) or fail only where a reverse pass now hides a difference. Record the result**

- [ ] **Step 3: Remove the passes and copies listed under Files**

- [ ] **Step 4: Run the new test, the Task 3 test, `src/tests/unit/operations/common/resourceMerger.test.js`, `src/tests/unit/operations/writePipeline/steps/build/patchBuilder.test.js`, the GraphQL mutation tests under `src/tests/integration/graphql` that cover `patient.js` and `careTeam.js` mutations, and the existing tests of the other changed files; expect PASS**

- [ ] **Step 5: `grep -rn "DateColumnHandler\|dateColumnHandler" src` returns only `src/admin/scripts/migrateAuditEventsToKafkaClickPipes.js:357` (a comment: reword it to name the write serializer)**

- [ ] **Step 6: Stage**

### Task 5: Flag on, flag switching, consumers before the flush

**Files:**
- Test: `src/tests/integration/operations/dates/datesFlagOn.test.js`
- Test: `src/tests/integration/operations/dates/datesFlagSwitch.test.js`
- Modify: whatever the consumer search in Step 3 finds

**Interfaces:**
- Consumes: everything above.

- [ ] **Step 1: Write the flag-on test (its own file, flag set before `createTestRequest`)**

`test.each` over the four rows of the spec's "Why" table, asserting the stored Mongo value type and
the GET value: `CarePlan.instantiatesCanonical ['PlanDefinition/1']` stored and returned as sent;
`Substance.instance[0].expiry '2021-05'` stored and returned as sent, and
`GET Substance?expiry=2021-05` finds it; `Contract.signer[0].signature[0].when` stored as a `Date`;
a `contained` Observation's `issued` stored as a `Date` and returned as
`'2020-01-01T00:00:00.000Z'`.

- [ ] **Step 2: Write the switch test**

Insert documents straight into Mongo in the form the other rule saves (for flag on: a `Substance`
with `instance[0].expiry` as a `Date`; an `Observation` with `issued` a `Date`), then with the flag
on: an unchanged resend of the `Observation` writes nothing; the `Substance` resend writes once
(`'2'`) with `expiry` stored as the string sent; a second unchanged resend writes nothing. Mirror
file or `describe` for flag off with a `Contract` whose `when` is stored as a string: written once
as a `Date`, then nothing.

- [ ] **Step 3: Find the consumers before the flush**

`grep -rn "instanceof Date\|getTime(\|toISOString(" src/operations src/dataLayer src/utils src/fhir src/admin`
and list each hit that reads a date field of a write's document before
`performBulkForResourceTypeAsync`. Fix each so it accepts the string form, keeping its output. Also
check `src/dataLayer/repositories/mongoGroupMemberRepository.js:318`, which serializes with
`ALL_WRITE_ENRICHMENTS` (now `DATES` in the `STRING` direction): if it writes to Mongo outside the
bulk inserter, add the `DATE` direction before its write. Write the list, and what was done for
each, into the task report.

- [ ] **Step 4: Run both new tests and the tests of every file changed in Step 3; expect PASS**

- [ ] **Step 5: Stage**

- [ ] **Step 6 (controller, not a subagent): benchmark**

POST, PUT, PATCH and `$merge` of an `Observation`-heavy resource at about 2MB plus a size sweep,
fresh process per run, on `main` and on this branch; report latency and heap in the PR description.

---

## Part B: preSave handlers into the write serializer

Before Task 6: create the Part B branch from the Part A branch (Part A staged and, by then,
committed by the user).

### Task 6: Root-step functions

**Files:**
- Create: `src/fhir/rootStep/` with one file per part: `groupInvariant.js`, `sourceIdColumn.js`,
  `accessColumn.js`, `ownerTag.js`, `sourceAssigningAuthorityTag.js`, `sensitivityLabels.js`,
  `uuidColumn.js`, and `rootStep.js`
- Move: `src/preSaveHandlers/preSaveOptions.js` → `src/fhir/rootStep/rootStepOptions.js`, class renamed
  `RootStepOptions`, with `suppressUnclassifiedTag`, `replaceSensitivityTags`,
  `canSuppressUnclassifiedTag` and `fromRequestInfo`. `leaveSensitivityTags` and `forStoredCopy` are
  dropped: a caller that must leave the labels alone does not ask for `SENSITIVITY_LABELS`
- Test: `src/tests/unit/fhir/rootStep/*.test.js`, moved from `src/tests/unit/preSaveHandlers/**`
  (one per part) plus `rootStep.test.js`

**Interfaces:**
- Produces, each synchronous and in place on `resource`, with the exact behaviour of the handler it
  replaces:
  - `assertGroupInvariant(resource)` (throws today's `BadRequestError`)
  - `setSourceIdColumn(resource)`, `setAccessColumn(resource)`
  - `addOwnerTag({ resource, codingIdResourceTypes })`
  - `setSourceAssigningAuthority({ resource, codingIdResourceTypes })`
  - `applySensitivityLabels({ resource, options, resourceTypesForUnclassifiedTagging })`, plus
    `applyReplacedLabels`, `carryStoredLabels` and `removeSensitivityLabels`, which the resource
    merger, the PATCH builder and the delegated access step call
  - `setUuidColumn(resource)`
  - `applyRootStep({ resource, enrich, options, configManager })` in `rootStep.js`: when
    `ROOT_COLUMNS` is on, runs in this order `assertGroupInvariant`, `setSourceIdColumn`,
    `setAccessColumn`, `addOwnerTag`, `setSourceAssigningAuthority`, then (when
    `SENSITIVITY_LABELS` is on) `applySensitivityLabels`, then (`ROOT_COLUMNS`) `setUuidColumn`
- `WRITE_ENRICHMENT.ROOT_COLUMNS = 'rootColumns'`, `WRITE_ENRICHMENT.SENSITIVITY_LABELS = 'sensitivityLabels'`

- [ ] **Step 1: Move each handler test to its function, changing only the call; add `rootStep.test.js`**

`rootStep.test.js`: a body with only an access tag gets the owner tag, then the source assigning
authority tag from it, then `_uuid` from `id|authority`; with `SENSITIVITY_LABELS` off the labels
are untouched; a Group with `actual: false` and members throws before any field is set.

- [ ] **Step 2: Run them; expect failures for missing modules**

- [ ] **Step 3: Implement the functions and `rootStep.js`; add the two enrichment names**

- [ ] **Step 4: Run them; expect PASS**

- [ ] **Step 5: Stage**

### Task 7: The root step in `serialize`; pipeline callers

**Files:**
- Modify: `src/fhir/baseFhirResourceSerializer.js`: at the root, before `withSourceAssigningAuthority`, call `applyRootStep` with `context.enrich`, `context.rootStepOptions` and `BaseSerializer.configManager`
- Modify: `src/operations/writePipeline/steps/serializeStep.js`: drop the handler calls; pass `rootStepOptions: RootStepOptions.fromRequestInfo(requestInfo)`; keep the fallback to `item.stored._sourceAssigningAuthority` for a body with no tags (set it on the body before serializing when the body has no source assigning authority or owner tag)
- Modify: `src/operations/writePipeline/steps/buildDocumentStep.js:63`: pass `rootStepOptions` from the request
- Modify: `steps/identify/sourceIdentityResolver.js:42-43`, `urlIdentityResolver.js:108-109`, `operations/import/importBatchWriter.js:154`, `steps/build/adminBuilder.js:226-227/338-339`: call the root-step functions
- Remove the preSave calls: `src/operations/security/scopesValidator.js:509-511` (and its `preSaveManager`), `smartMergeBuilder.js:132-134`, `resourceMerger.js:544/555`, `patchBuilder.js:244` (serialize the patched doc with every enrichment instead), `attachmentsStep.js:127`, `fastDatabaseBulkInserter.js:320/434/564`, `fastDatabaseUpdateManager.js:106/130/153/236`, `delegatedWriteFilterGate.js:74` (serialize the copy with `ROOT_COLUMNS` and the options instead)
- Test: `src/tests/integration/operations/rootStep/legacyResend.test.js`, `src/tests/integration/operations/rootStep/groupInvariant.test.js`, `src/tests/integration/operations/rootStep/accessColumn.test.js`

**Where the plain list above is not enough:**
- `applyRootStep` runs before `withSourceAssigningAuthority`, on the root resource only, and before
  `rootMeta` is read, because it can create `meta`.
- `resourceMerger.fastMergeResourceAsync` compares before the next serialize, and
  `overWriteNonWritableFields` changes the tags the root step reads. Its two preSave calls become
  one direct `applyRootStep` call (both parts, the request's options) right after
  `overWriteNonWritableFields`. It is not a walk. The `_uuid` assertion stays before it.
- `buildDocumentStep` serializes the candidate with `ROOT_COLUMNS` and `SENSITIVITY_LABELS` as well,
  so `_access` follows the merged access tags.
- A merge after Build must not leave `_access` behind its tags: the same-request merges in
  `fastDatabaseBulkInserter.mergeOneAsync` and the merge loop of
  `fastDatabaseUpdateManager.replaceOneAsync` run the root step on the merged document.
- `smartMergeBuilder` enriches the references of a stored document that may have no
  `_sourceAssigningAuthority`: it passes `sourceAssigningAuthority` in the context, the stored value
  or else the body's, and does not change the stored document.
- `mongoGroupMemberRepository` lists `REFERENCES`, `CODING_IDS` and `DATES` instead of
  `ALL_WRITE_ENRICHMENTS`, so GroupMember documents do not change.
- Every caller of the bulk inserter's `insertOneAsync`, `replaceOneAsync` and `mergeOneAsync` that is
  not the write pipeline is listed and checked: it must hand over a document that has been through
  the root step.

**Interfaces:**
- Consumes: Task 6's `applyRootStep`, `RootStepOptions`, enrichment names.
- Produces: context field `rootStepOptions: RootStepOptions`.

- [ ] **Step 1: Write the failing tests**

`legacyResend.test.js`: insert straight into Mongo an `Observation` with an access tag but no owner
or source assigning authority tag (and its `_uuid`, `_sourceId`, `_access`); `$merge` it unchanged:
version `'2'`, stored doc now has the owner and source assigning authority tags. Same for PUT. One
row stores the document without `_sourceAssigningAuthority` and with a reference: the `$merge`
succeeds. One row lacks only `_access`: an unchanged resend writes nothing.

`accessColumn.test.js`, `test.each` over PUT, `$merge`, PATCH, two `$merge` entries for one resource in
one request, and a `$merge` replayed after a version conflict: after a write that changes the access
tags, the keys of the stored `_access` are exactly the codes of the stored access tags.

`groupInvariant.test.js`, `test.each` over POST, PUT, `$merge`, PATCH (adding a member to a Group
with `actual: false`): 400 with today's grp-1 message. A stored Group with `actual: false` and
members (inserted straight into Mongo) PATCHed to remove all members: 200.

- [ ] **Step 2: Run them; record failures**

- [ ] **Step 3: Make the changes listed under Files**

- [ ] **Step 4: Run the new tests, the moved unit tests, and the existing tests of every changed file (including `src/tests/unit/operations/writePipeline/steps/serializeStep.test.js`, `resourceMerger.test.js`, `patchBuilder.test.js`, the delegated-writes and unclassified-tag integration tests under `src/tests/integration/operations/preSave/preSaveUnclassifiedSensitivityTag` and `src/tests/integration/delegatedAccess`); expect PASS**

- [ ] **Step 5: Stage**

### Task 8: Callers outside the pipeline; delete `PreSaveManager`

**Files:**
- Modify: `src/utils/auditLogger.js:292/423` (drop the preSave; it already serializes with every enrichment)
- Modify: `src/operations/export/exportManager.js:128`, `src/admin/adminExportManager.js:220-242`, `src/dataLayer/databaseExportManager.js:83/117`, `src/operations/common/resourceValidator.js:741`: serialize with `ALL_WRITE_ENRICHMENTS` and `rootStepOptions` before merging or writing
- Modify: `src/dataLayer/base64DataManager.js:162`: `setSourceAssigningAuthority` then `setUuidColumn`
- Modify: `src/admin/runners/createAccessIndexFieldRunner.js:79-112`, `src/operations/asyncJobs/bulkImport/handler.js:988-989`: the matching root-step functions
- Modify: `src/dataLayer/databaseUpdateFactory.js` and every constructor that takes `preSaveManager` (`grep -rn preSaveManager src`): remove the parameter and its `assertTypeEquals`
- Modify: `src/createContainer.js`: remove the `preSaveManager`, `uuidColumnHandler`, `sourceAssigningAuthorityColumnHandler` registrations and every `preSaveManager:` argument
- Modify: `src/operations/common/resourceMerger.js` its label methods move to `sensitivityLabels.js` (Task 6)
- Modify: `src/tests/integration/createTestContainer.js` and any test that builds a handler or the manager
- Delete: `src/preSaveHandlers/` and `src/tests/unit/preSaveHandlers/`; move the integration tests under `src/tests/integration/operations/preSave` to `src/tests/integration/operations/rootStep`, asserting through writes instead of calling the manager
- Test: `src/tests/integration/operations/rootStep/outsidePipelineWriters.test.js`

- [ ] **Step 1: Write the failing test**

`outsidePipelineWriters.test.js`: an `$export` request creates an `ExportStatus` whose Mongo
document has `_uuid`, `_sourceId`, `_access` matching its access tags and `_sourceAssigningAuthority`;
an `AuditEvent` written by a request has `_access`, `_uuid` and `recorded` as a `Date`.

- [ ] **Step 2: Run it; record which assertions fail**

- [ ] **Step 3: Make the changes listed under Files**

- [ ] **Step 4: `grep -rn "preSaveManager\|PreSaveManager\|preSaveHandlers\|PreSaveOptions" src` returns nothing**

- [ ] **Step 5: Run the new test, the moved integration tests, and the existing tests of every changed file; expect PASS**

- [ ] **Step 6: Stage**
