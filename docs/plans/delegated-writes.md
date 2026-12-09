# Delegated Writes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a delegated `RelatedPerson` create, update, patch and `$merge` on the shared write pipeline, decided by the Consent's per-resource permissions, with one access-decision function shared with delegated reads, and with every delegated decision audited, logged and counted.

**Architecture:** `DelegatedAccessManager.verifyAccess` is the operation gate (flag, pipeline switch, operation, method, actor type). `ScopesValidator.isScopesValidAsync` calls one new decision function on `DelegatedAccessRulesManager` for reads and writes. A new pipeline step, `delegatedAccessCheck`, checks the stored resource's sensitivity labels. A pre-save handler replaces sensitivity labels on the built document. An ambient helper records each decision as a log line and a counter (the pattern in ADR 0002).

**Tech Stack:** Node.js (CommonJS), Jest, MongoDB memory server, OpenTelemetry metrics.

**Spec:** `docs/specs/delegated-writes.md`. Read it first: it holds the check order, the reasons list and the design choices the tasks below implement.

## Global Constraints

- Code style: Prettier 100 columns, 4-space indent, single quotes, semicolons, ES5 trailing commas, CommonJS. New files are camelCase and go in the folder for their role.
- No ticket or incident IDs (any `ABC-1234` key) in code, comments, tests, test names, docs or specs. They belong in the commit message and PR only.
- No explanatory inline comments. JSDoc on each new class and function saying what it does is wanted.
- Log through `logInfo`, `logDebug`, `logWarn`, `logError` from `src/operations/common/logging.js`. Never log PHI, tokens, Consent content or resource content.
- Metric labels are bounded sets; never an id, actor or Consent id. Labels are added, never renamed.
- Every refusal is a 403 `ForbiddenError` (OperationOutcome code `forbidden`), never a 401.
- New classes are registered in `src/createContainer.js` and get constructor-injected dependencies checked with `assertTypeEquals`.
- Tests: integration tests first; unit tests where the unit is pure. Run only the tests you wrote or changed, with `yarn jest --runInBand --forceExit <path>` (path first, no env prefixes). Do not run the whole suite.
- The test container is built once per test file, so a config override in a `MockConfigManager` applies to the whole file: put flag-off cases in their own file.
- Do not commit. Each task ends by staging its files; the user asks for commits. Commit messages, when asked, start with `DCON-6397`.
- Before finishing, read `review.md` and check the diff against it (this change touches scope checks, writes and tenant data).

## Review Focus

Inputs the spec implies that no single task's main tests would catch. Each has its test in the task named.

- A smart `$merge` onto a stored resource that carries a permitted sensitivity label: the saved document has only `unclassified`, not the permitted label plus `unclassified` (Task 5).
- A PATCH that adds `/meta/security/-` with a sensitivity label: the label is dropped (Task 5).
- A `$merge` batch where one entry is refused and another allowed: HTTP 200, the allowed entry is written, the refused entry carries a 403 `operationOutcome`, and exactly one error AuditEvent exists for the refused entry (Task 7).
- A Consent with an empty `resourcePermissions`, or the type missing from it, with a token whose scope allows the write: 403 (Task 3).
- A patient token and a service token without `access/*.*` sending `x-suppress-unclassified-tag`: the header is ignored and `unclassified` is added, with no 403 (Task 5).

---

### Task 1: Flags, constants and the startup check

**Files:**
- Modify: `src/utils/configManager.js` (next to `enableDelegatedConsentResourcePermissions`, about line 1650)
- Modify: `src/constants.js` (`DELEGATED_ACCESS`)
- Modify: `src/utils/delegatedAccessManager.js`, `src/app.js` (near line 107)
- Test: `src/tests/unit/utils/configManager.envMatrix.test.js`, `src/tests/unit/utils/delegatedAccessManager.test.js`

**Interfaces:**
- Produces: `ConfigManager.enableDelegatedAccessWrites` (`ENABLE_DELEGATED_ACCESS_WRITES`), `ConfigManager.enableDelegatedReadConsentResourcePermissions` (`ENABLE_DELEGATED_READ_CONSENT_RESOURCE_PERMISSIONS`), both `boolean`, default off.
- Produces: `DELEGATED_ACCESS.WRITE_OPERATIONS = ['create', 'update', 'patch', 'merge']` in `src/constants.js`.
- Produces: `DelegatedAccessManager.assertValidConfiguration(): void`, which throws an `Error` naming the flags when `enableDelegatedAccessWrites` or `enableDelegatedReadConsentResourcePermissions` is on while `enableDelegatedConsentResourcePermissions` is off.

- [ ] **Step 1: Write the failing tests.** Add the two flags to the env matrix test's table in the existing style (unset, `'0'`, `'1'`). In `delegatedAccessManager.test.js`, add `test.each` for `assertValidConfiguration`: each of the two flags on with the extraction flag off throws; either on with extraction on does not throw; all off does not throw.
- [ ] **Step 2: Run** `yarn jest --runInBand --forceExit src/tests/unit/utils/configManager.envMatrix.test.js src/tests/unit/utils/delegatedAccessManager.test.js`. Expected: the new cases FAIL.
- [ ] **Step 3: Implement** the two getters with `isTrue(env.…)`, the constant, and `assertValidConfiguration` (this task adds no constructor dependency yet). Call `container.delegatedAccessManager.assertValidConfiguration()` in `src/app.js` right after `container.writePipelineSwitch.assertValidConfiguration()`.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Stage** `git add src/utils/configManager.js src/constants.js src/utils/delegatedAccessManager.js src/app.js` and the two test files.

### Task 2: The decision value and the recorder

**Files:**
- Create: `src/utils/delegatedAccessDecision.js`, `src/utils/delegatedAccessDecisionRecorder.js`
- Modify: `src/utils/metrics.js`
- Test: `src/tests/unit/utils/delegatedAccessDecision.test.js`, `src/tests/unit/utils/delegatedAccessDecisionRecorder.test.js`

**Interfaces:**
- Produces in `delegatedAccessDecision.js`: `DELEGATED_ACCESS_REASON` (frozen object whose values are the spec's reasons: `writes_disabled`, `pipeline_not_enabled`, `operation_not_allowed`, `delete_refused`, `organization_actor_write`, `no_consent`, `scope_missing`, `resource_type_not_permitted`, `sensitive_label_denied`, `sensitive_label_not_permitted`, `unclassified_stored`); `allowDecision(): {allowed: true, reason: null}` and `refuseDecision(reason: string): {allowed: false, reason}`, both frozen; `delegatedOperationKind(accessRequested: string): 'read' | 'write'` (`'write'` when the letters include `c`, `u` or `d`, else `'read'`; the legacy literal `'write'` is `'write'`, `'read'` is `'read'`).
- Produces in `metrics.js`: `recordDelegatedAccessDecisionCount(decision, reason, resourceType, operation)` on counter `fhir_delegated_access_decision_total` with labels `decision` (`allow`/`refuse`), `reason` (`none` for an allow), `resource_type`, `operation`.
- Produces in `delegatedAccessDecisionRecorder.js`: `recordDelegatedAccessDecision({ decision, resourceType, accessRequested, actor }): void`. It increments the counter and writes one log line with `decision`, `reason`, `resourceType`, `operation`, `accessRequested`, `actorReference` (`actor.reference`) and `consentPolicy` (`actor.consentPolicy`); a refusal at `logInfo`, an allow at `logDebug`.

- [ ] **Step 1: Write the failing tests.** `delegatedAccessDecision.test.js`: `test.each` of `delegatedOperationKind` over `['c','write'], ['u','write'], ['d','write'], ['r','read'], ['s','read'], ['rs','read'], ['read','read'], ['write','write']`; the factories are frozen and carry the expected shape. Recorder test, spying on the OTel instrument's own `add` (see the test-seam note in `metrics.js`) and on the logging module: a refusal increments once with labels `{decision: 'refuse', reason: 'no_consent', resource_type: 'Observation', operation: 'read'}` and logs at info; an allow increments with `reason: 'none'` and logs at debug; no logged field value contains the string `Bearer` or the token scope, and the log has no property other than those listed.
- [ ] **Step 2: Run** both files with `yarn jest --runInBand --forceExit`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the modules per the Interfaces block. Follow the instrument and label-constant pattern already in `metrics.js`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Stage** the new and modified files.

### Task 3: One decision function for reads and writes

**Files:**
- Modify: `src/utils/delegatedAccessRulesManager.js`, `src/operations/security/delegatedAccessScopeManager.js`, `src/operations/security/scopesValidator.js` (the delegated branch of `isScopesValidAsync`, about line 119)
- Test: `src/tests/unit/utils/delegatedAccessRulesManager.test.js`, `src/tests/integration/patientScope/delegated_resource_permissions/delegatedResourcePermissionsRead.test.js` (new, with flag-on config) and `…/delegatedResourcePermissionsReadFlagOff.test.js` (new, flag off)

**Interfaces:**
- Consumes: `allowDecision`, `refuseDecision`, `DELEGATED_ACCESS_REASON`, `delegatedOperationKind`, `recordDelegatedAccessDecision` (Task 2); `ConfigManager.enableDelegatedReadConsentResourcePermissions` (Task 1).
- Produces: `DelegatedAccessRulesManager.decideResourceAccess({ filteringRules, resourceType, accessRequested }): {allowed, reason}`. Allowed when `filteringRules.resourcePermissions` has an entry for `resourceType` whose letters contain every letter of `accessRequested`. An entry missing, a letter missing, or `resourcePermissions` undefined: refused with `resource_type_not_permitted`. The legacy `'read'` is `r` and `s`; `'write'` is `c` and `u`.
- Produces: `DelegatedAccessScopeManager.decideAccessAsync({ actor, personIdFromJwtToken, base_version, resourceType, accessRequested }): Promise<{allowed, reason}>`. It reads the filtering rules through the existing `hasValidConsentAsync` path: no Consent is `no_consent`; an Organization actor is allowed without the letters check; otherwise the letters check applies to write letters always and to read letters only when `configManager.enableDelegatedReadConsentResourcePermissions` is on. Replace `isAccessAllowedAsync` (remove it and its tests if `isScopesValidAsync` is its only caller).

- [ ] **Step 1: Write the failing tests.** Unit, `test.each` over `decideResourceAccess`: letters `['r','s']` for `Observation` allow `r`, `s`, `rs`, refuse `u`; type absent refuses; `resourcePermissions` undefined refuses; empty map refuses. Integration (flag on, delegated token with `patient/Observation.rs` and a Consent permitting `Observation` `r` and `s` only): search and search by id on Observation return 200; search on Condition returns 403 with the OperationOutcome text `User does not have valid permission for delegated access`; the same Condition search with the flag off (second file) returns 200; an Organization-actor token is unaffected with the flag on.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement** the two methods. In `isScopesValidAsync`, replace the `isAccessAllowedAsync` call with `decideAccessAsync` and return the existing `ForbiddenError('User does not have valid permission for delegated access')` on refusal. Record exactly one decision per delegated call: a refusal (including `scope_missing` when the scope evaluation fails) at the point it is returned; an allow only when `accessRequested` is a read, because a write's allow is recorded by the new step (Task 6).
- [ ] **Step 4: Run** the three files. Expected: PASS. Then run the existing delegated read tests `src/tests/integration/patientScope/search_with_delegated_access/search_with_delegated_access.test.js` and `delegated_access_operations.test.js`. Expected: PASS unchanged.
- [ ] **Step 5: Add a caller audit test**, `src/tests/unit/operations/security/scopesValidatorCallers.test.js`: it reads the source of `src/operations` and `src/graphql*` and fails if a file that reads or searches resources by type does not reach `ScopesValidator` (use the list of the wrappers `isScopesValidAsync` and its read helpers in `scopesValidator.js` as the allowed entry points). Keep the list of known callers explicit so a new path must be added to it deliberately.
- [ ] **Step 6: Stage** the files.

### Task 4: The operation gate

**Files:**
- Modify: `src/utils/delegatedAccessManager.js`, `src/createContainer.js` (registration at about line 435, add `writePipelineSwitch: c.writePipelineSwitch`)
- Test: `src/tests/unit/utils/delegatedAccessManager.test.js`

**Interfaces:**
- Consumes: `DELEGATED_ACCESS.WRITE_OPERATIONS`, `assertValidConfiguration` (Task 1); `refuseDecision`, `DELEGATED_ACCESS_REASON`, `recordDelegatedAccessDecision` (Task 2); `WritePipelineSwitch.useNewPathFor(operation: string): boolean`.
- Produces: `DelegatedAccessManager.verifyAccess({ requestInfo, resourceType, operation })` with these refusals for a delegated user, in this order, each a `ForbiddenError(\`User does not have access to ${operation.toUpperCase()} method\`)` and each recorded: operation not in the read allowlist or the write operations: `operation_not_allowed`; `requestInfo.method === 'DELETE'` for any operation: `delete_refused`; a write operation with `enableDelegatedAccessWrites` off: `writes_disabled`; a write operation whose `useNewPathFor(operation)` is false: `pipeline_not_enabled`; a write operation with an Organization actor: `organization_actor_write`. The existing Organization read rules stay as they are.

- [ ] **Step 1: Write the failing tests** as `test.each` rows of `{ operation, method, writesFlag, pipelineOps, actorType, expected }`, covering: flag off, every write operation refuses `writes_disabled`; flag on and the operation not in `pipelineOps` refuses `pipeline_not_enabled`; flag on and listed: `create`, `update`, `patch`, `merge` pass for a RelatedPerson; the same with an Organization actor refuses `organization_actor_write`; `remove`, `remove_by_query`, `history`, `historyById`, `searchByVersionId`, `import` and `mutation` refuse `operation_not_allowed`; operation `graph` with method `DELETE` refuses `delete_refused`; operation `graph` with method `GET` and `POST` passes; a non-delegated user is never refused. Assert the recorder is called once per refusal with the expected reason.
- [ ] **Step 2: Run** `yarn jest --runInBand --forceExit src/tests/unit/utils/delegatedAccessManager.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** with `writePipelineSwitch` as a constructor dependency checked with `assertTypeEquals`. Update every place that constructs `DelegatedAccessManager` in tests to pass a `WritePipelineSwitch`.
- [ ] **Step 4: Run** the same file. Expected: PASS. Then run `delegated_access_operations.test.js`: the existing create, update, merge and patch denied cases must still pass with the flag off.
- [ ] **Step 5: Stage** the files.

### Task 5: Sensitivity labels and the suppress header

**Files:**
- Create: `src/preSaveHandlers/handlers/delegatedSensitivityTagHandler.js`
- Modify: `src/preSaveHandlers/preSaveOptions.js`, `src/createContainer.js` (register the handler ahead of `UnclassifiedSensitivityTagHandler`, about line 330)
- Test: `src/tests/unit/preSaveHandlers/delegatedSensitivityTagHandler.test.js`, `src/tests/unit/preSaveHandlers/preSaveOptions.test.js`, `src/tests/unit/preSaveHandlers/unclassifiedSensitivityTagHandler.test.js`

**Interfaces:**
- Produces: `PreSaveOptions` gains `replaceSensitivityTags: boolean`, true when `requestInfo.userType === AUTH_USER_TYPES.delegatedUser`. `suppressUnclassifiedTag` becomes true only when the header is true and `requestInfo.isUser` is not true and `requestInfo.userType` is not `delegatedUser` and `requestInfo.scope.split(' ')` includes `access/*.*`.
- Produces: `DelegatedSensitivityTagHandler.preSaveAsync({ resource, options })`: when `options.replaceSensitivityTags` is true, removes every `meta.security` entry whose `system` equals `SENSITIVE_CATEGORY.SYSTEM` (compared case-insensitively), then returns the resource. Otherwise returns it untouched.

- [ ] **Step 1: Write the failing tests.** Unit, `preSaveOptions`: `test.each` over `{isUser, userType, scope, header, expectedSuppress}`: service token with `access/*.*` and header `true` is `true`; the same with `isUser: true` is `false`; delegated is `false`; service token with `access/*.read` only is `false`; no header is `false`. Handler: with the option, `meta.security` of `[owner, access, HL-SENS-HIVST, unclassified]` becomes `[owner, access]`; without the option unchanged; no `meta.security` unchanged. Add the interplay case to the unclassified handler test: after the replace handler then the unclassified handler, a tagged type ends with exactly one `unclassified` and no other sensitivity entry, and an untagged type ends with none. Integration (delegated token, flag on, Task 8's harness): a `$merge` with `smartMerge=true` onto a stored Observation carrying a permitted label saves only `unclassified`; a PATCH adding `/meta/security/-` with `HL-SENS-HIVST` saves only `unclassified`.
- [ ] **Step 2: Run** the three unit files. Expected: FAIL.
- [ ] **Step 3: Implement** the handler, the options change and the registration. Then find existing tests that send the header: `grep -rln "x-suppress-unclassified-tag" src/tests` and update any whose token is not a non-user token with `access/*.*`, or leave them and add `access/*.*` to the token's scope, whichever keeps their intent.
- [ ] **Step 4: Run** the unit files and the two tests in `src/tests/integration/patientScope/unclassified_sensitivity_tag_with_delegated_access/`. Expected: PASS.
- [ ] **Step 5: Stage** the files.

### Task 6: The `delegatedAccessCheck` pipeline step

**Files:**
- Create: `src/operations/writePipeline/steps/delegatedAccessCheckStep.js`
- Modify: `src/operations/writePipeline/writePipeline.js` (`WRITE_STEP_NAMES`, constructor, `processAsync`), `src/utils/delegatedAccessRulesManager.js`, `src/createContainer.js` (the `writePipeline` registration, about line 814)
- Test: `src/tests/unit/operations/writePipeline/steps/delegatedAccessCheckStep.test.js`, `src/tests/unit/operations/writePipeline/writePipeline.test.js`, `src/tests/unit/utils/delegatedAccessRulesManager.test.js`

**Interfaces:**
- Consumes: `refuseDecision`, `allowDecision`, `DELEGATED_ACCESS_REASON`, `recordDelegatedAccessDecision` (Task 2); `WriteFailure`, `WRITE_FAILURE_STAGE.ACCESS`, `WriteFailure.subjectOf(item.incoming)`; `buildOperationOutcomeFromIssues`.
- Produces: `DelegatedAccessRulesManager.decideStoredLabels({ filteringRules, storedResource }): {allowed, reason}`. Let `labels` be the codes of the stored resource's `meta.security` entries in `SENSITIVE_CATEGORY.SYSTEM`. No labels allows. A label equal to `unclassified` refuses `unclassified_stored`; a label in `filteringRules.deniedSensitiveCategories` refuses `sensitive_label_denied`; a label not in `filteringRules.permittedSensitiveCategories` refuses `sensitive_label_not_permitted`; otherwise allow. Checked in that order for each label.
- Produces: `DelegatedAccessCheckStep` with constructor `({ delegatedAccessRulesManager })` and `runAsync({ items, context }): Promise<void>`. For a request whose `userType` is not `delegatedUser` it does nothing. For a delegated one it gets the filtering rules for `context.requestInfo.actor` and `personIdFromJwtToken` through `getFilteringRulesAsync`, and for each item: no `item.stored` records an allow; a refusal fails the item with `new WriteFailure({ stage: ACCESS, subject: WriteFailure.subjectOf(item.incoming), operationOutcome: buildOperationOutcomeFromIssues(new ForbiddenError(message).issue) })` and records the refusal; otherwise records an allow. It records every decision through `recordDelegatedAccessDecision`.
- Produces: step name `'delegatedAccessCheck'` placed after `'validateNewResource'` and before `'accessBeforeBuild'` in `WRITE_STEP_NAMES` and in `processAsync`, as one explicit `_runStepAsync` line.

- [ ] **Step 1: Write the failing tests.** Rules manager, `test.each` over `decideStoredLabels` with the Consent from the wiki (denied `HL-SENS-HIVST`, `HL-SENS-MHSM`; permitted `BWELL-SENS-MAMMO`, `HL-SENS-GD`, `HL-SENS-STI`): `[]` allows; `[MAMMO]` allows; `[STI]` allows; `[HIVST]` refuses `sensitive_label_denied`; `[HIVST, MAMMO]` refuses; `[UNLISTED]` refuses `sensitive_label_not_permitted`; `[unclassified]` refuses `unclassified_stored`. Step: not delegated leaves items active and records nothing; delegated with no stored resource stays active and records an allow; delegated with a denied stored label fails the item at `ACCESS` with a 403 OperationOutcome. `writePipeline.test.js`: update the expected `WRITE_STEP_NAMES` list and the "fourteen steps" title to fifteen, and give every constructed `WritePipeline` a `delegatedAccessCheckStep`.
- [ ] **Step 2: Run** the three files. Expected: FAIL.
- [ ] **Step 3: Implement** the three pieces and wire the step in `createContainer.js` with `new DelegatedAccessCheckStep({ delegatedAccessRulesManager: c.delegatedAccessRulesManager })`. No profile lists the step in `off`; `WritePipeline._assertValidProfile` already rejects unknown names, so this stays true.
- [ ] **Step 4: Run** the three files plus `src/tests/unit/operations/writePipeline/operations` profile tests. Expected: PASS.
- [ ] **Step 5: Stage** the files.

### Task 7: Audit of refused `$merge` entries

**Files:**
- Modify: `src/operations/writePipeline/writeAuditor.js` (`auditResourceTypeAsync`, the loop over `results.filter((r) => r.issue)`)
- Test: `src/tests/unit/operations/writePipeline/writeAuditor.test.js`

**Interfaces:**
- Produces: for a delegated request (`requestInfo.userType === delegatedUser`), an entry whose `issue.code` is `forbidden` is audited with `errorCode: 403` and `errorMessage: \`${resourceType}/${entry.id}: Forbidden\``. A non-delegated request keeps today's 400 and 413 for every entry.

- [ ] **Step 1: Write the failing test.** `test.each` of `{userType, issueCode, expectedErrorCode}`: delegated + `forbidden` is 403; delegated + `too-long` is 413; delegated + `invalid` is 400; non-delegated + `forbidden` is 400.
- [ ] **Step 2: Run** the file. Expected: FAIL.
- [ ] **Step 3: Implement** the branch in the existing loop.
- [ ] **Step 4: Run** the file. Expected: PASS.
- [ ] **Step 5: Stage** the files.

### Task 8: The delegated write integration suite

**Files:**
- Create: `src/tests/integration/patientScope/delegated_writes/delegatedWritesFlagOn.test.js`, `…/delegatedWritesFlagOff.test.js`, `…/delegatedWritesNotOnPipeline.test.js`, and fixtures under `…/delegated_writes/fixtures/` (Person, Patient, Consent, Observation, Condition, Composition, one Consent per scenario). Synthetic data only.

**Interfaces:**
- Consumes: everything above. Each file defines its own `MockConfigManager` (see `delegated_access_operations.test.js`) overriding `enableDelegatedAccessDetection`, `enableDelegatedConsentResourcePermissions`, `enableDelegatedV2ScopesOnly`, `enableSmartV2CrudsScopes` (use the actual getter name in `configManager.js`), `enableDelegatedAccessWrites`, and sets `process.env.WRITE_PIPELINE_OPERATIONS` per file.

- [ ] **Step 1: Write the tests** (one `describe` per area, `test.each` where one behavior has several inputs, every refusal asserting the 403 OperationOutcome body):
  - *Flag off file:* create, update, patch and `$merge` return 403 with `User does not have access to <OP> method`.
  - *Not on the pipeline file:* flag on, `WRITE_PIPELINE_OPERATIONS` empty: all four return 403.
  - *Gate (flag on):* `DELETE` on a resource, `DELETE ...$graph`, history, `$import` and a GraphQL mutation return 403; an Organization-actor token returns 403 for create, update, patch and `$merge`.
  - *Consent letters:* a Consent without `Observation` `c` refuses create, without `u` refuses update, patch and `$merge`; with the letters each succeeds with 200 or 201; a type absent from the Consent refuses. A Composition write follows the Consent: allowed with `Composition` `u`, refused without it, for update, patch, `$merge` and `$merge` with `smartMerge=false`.
  - *Consent state:* no Consent, inactive, expired, wrong patient, wrong actor each return 403.
  - *Stored labels:* the wiki's 4.5 table, for update, patch and `$merge`: `HIVST` 403, `MHSM` 403, `MAMMO` allowed, `HIVST`+`MAMMO` 403, `STI` allowed, no label allowed, `unclassified` 403; a create onto no stored resource is allowed.
  - *Sensitivity overwrite:* create, update, patch and `$merge` each with a body that carries `HL-SENS-HIVST`, and each with a permitted label read and sent back, end saved with only `unclassified`; plus the two Review Focus cases for smart merge and patch.
  - *Suppress header:* delegated token, patient token (no `access/*.*`) and a service token with `access/*.*`: the first two ignore it and `unclassified` is added with 200/201; the service token honours it.
  - *Batch:* one refused and one allowed `$merge` entry: HTTP 200, per-entry `operationOutcome` for the refused one, the allowed one saved.
  - *Tenancy:* a delegate for grantor A writing a resource owned by grantor B's Patient gets 403 and the stored resource is unchanged.
  - *Audit:* after an allowed write, one AuditEvent exists with two agents (patient `requestor: false`, actor `requestor: true`) and `agent.policy` equal to the Consent reference; after a refused write, a Security Alert AuditEvent with the same agents; after a refused `$merge` entry, one error AuditEvent per refused entry. Use the helpers in `src/tests/integration/internalAuditLogs/auditLogIsCreated/`, and `waitTillDoneAsync({ requestId })` after each write as CLAUDE.md describes.
  - *Observability:* a refused write increments `fhir_delegated_access_decision_total` once with the expected `reason` (spy on the instrument's `add`), and a delegated read decision does the same with `operation: 'read'`.
- [ ] **Step 2: Run** each file. Expected: the tests that depend on earlier tasks PASS; fix any that fail by correcting the test or the implementation, not by weakening the assertion.
- [ ] **Step 3: Add a `test.todo`** in `delegatedWritesFlagOn.test.js` for each by-id Consent case that cannot be covered until that change lands: a deleted Consent id, and a token whose `entitlements` carry only a purpose code.
- [ ] **Step 4: Stage** the files.

### Task 9: Documentation

**Files:**
- Modify: `docs/specs/unified-write-pipeline.md` ("Step order"), `docs/adr/0005-unified-write-pipeline.md` (the step count wording, if it states one), `readme/delegatedActorAccess.md` (Operation Access Control and the flag table), `docs/resource-authorization.md` section 10

- [ ] **Step 1: Update** each document to describe: the fifteenth step and where it runs; the two new flags and the startup rule; the gate's refusals and reasons; the one decision function and which letters apply when; the sensitivity-label rule and the suppress-header rule; the audit, log and metric names. Keep to what the code does; no ticket IDs.
- [ ] **Step 2: Check** with `grep -n "read-only\|read only" readme/delegatedActorAccess.md docs/resource-authorization.md` that no statement still says a delegate cannot write.
- [ ] **Step 3: Stage** the files.

---

## Self-review notes

- Every spec section has a task: flags and startup rule (1), reasons, log and metric (2), one decision function and the read flag (3), gate (4), sensitivity labels and header (5), new step and stored-label check (6), audit (7), tests (8), docs (9).
- The spec lists a `consent_not_active` reason. The current Consent query cannot tell "none", "inactive" and "expired" apart, so this plan emits `no_consent` for all three; the reason is added when the by-id Consent read lands.
- The spec's "an allow is recorded by one of three places" is made precise here: reads record an allow in `isScopesValidAsync`, writes record it in the step, so a write is never counted twice.
