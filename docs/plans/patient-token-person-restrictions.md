# Patient-token Person Restrictions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Require an existing Person for patient tokens and restrict Person and patient-reference writes.

**Architecture:** A `CallerPersonLoader` runs inside authentication and leaves the Person in the request context for `PersonToPatientIdsExpander` to reuse. A `PatientWriteRestrictions` class holds the three write rules and is called from `ResourceValidator.validateResourceAsync`, which every create, update, `$merge` and PATCH already goes through with the resulting resource.

**Tech Stack:** Node 24, CommonJS, Express, Passport JWT, MongoDB, express-http-context 2, Jest.

**Spec:** `docs/specs/patient-token-person-restrictions.md`

## Global Constraints

- Flags, all default off, read with `isTrue(env.X)` in `src/utils/configManager.js`: `BLOCK_PATIENT_SCOPE_PERSON_CREATE`, `BLOCK_PROXY_PATIENT_PERSON_LINK`, `ENFORCE_PATIENT_SCOPE_ALL_PATIENT_REFERENCES`.
- No identifiers or PHI in logs or error texts added here.
- No ticket ids in code, tests or docs. The repository is public: tests and comments describe the rule, not how it could be abused.
- New files are camelCase. A JSDoc docstring on each new class and method; no other inline comments.
- Tests: `yarn jest --runInBand --forceExit <paths>`. Run only new tests and files that will surely be affected. Paths go before any array flag.
- Stage files by explicit path. Commit only when the user asks.

## Review Focus

1. The token's person id is not a uuid or is a Person's source id: 401, never a crash (Task 1).
2. The Person lookup throws: 503, not 401 (Task 1).
3. A patient reference written as `Patient/<sourceId>|<authority>` for a linked patient is accepted (Task 2).
4. A list field that mixes Practitioner references with the caller's own patient is accepted (Task 2).
5. In a `$merge` batch only the offending item fails (Task 2).

---

### Task 1: 401 when the caller's Person does not exist

**Files:**
- Create: `src/utils/callerPersonLoader.js`
- Modify: `src/strategies/authService.js` (constructor, `processUserInfo` after the required-claims check)
- Modify: `src/utils/personToPatientIdsExpander.js` (query block in `getPatientIdsFromPersonAsync`, about lines 370-445)
- Modify: `src/constants.js` (`HTTP_CONTEXT_KEYS`), `src/createContainer.js` (`authService`, new `callerPersonLoader`), `src/routeHandlers/healthCheck.js`
- Test: `src/tests/unit/utils/callerPersonLoader.test.js`, `src/tests/integration/patientScope/callerPerson/callerPerson.test.js`
- Update: the unit and integration tests that construct `AuthService`

**Interfaces:**
- Produces: `new CallerPersonLoader({ databaseQueryFactory })` with `async loadAsync({ personId: string }): Promise<Object|null>`. It queries `Person` `4_0_0` by `{ _uuid: personId }` with no read preference override, and sets or clears `HTTP_CONTEXT_KEYS.CALLER_PERSON_PREFIX + personId` with the result. It always queries.
- `AuthService` takes a new constructor argument `callerPersonLoader`.

- [ ] **Step 1: Write the failing unit tests**: `returns the person and caches it in the request context`; `returns null and clears the cached entry when not found`; `propagates a lookup error`.
- [ ] **Step 2: Write the failing integration tests** in `callerPerson.test.js`:
  - `patient token without a Person gets 401 on a patient resource`
  - `patient token without a Person gets 401 on a non-patient resource` (`GET /4_0_0/Practitioner`)
  - `patient token with a non-uuid person id gets 401`
  - `patient token with a Person reads its own data`
  - `token gets 401 after its Person is deleted`
  - `person lookup failure returns 503`
  - `delegated and cms partner tokens without a Person get 401` (`test.each`)
  - `service token is unaffected`
  - `the Person is queried once for a patient resource search` (spy on the database query for `Person`)

  After each write call `postRequestProcessor.waitTillDoneAsync({ requestId })`.
- [ ] **Step 3: Run both, expect FAIL.**
- [ ] **Step 4: Implement the loader and register it.**
- [ ] **Step 5: Call it from `processUserInfo`** when `isUser`. Not found: `logWarn('Auth rejected', { reason: 'person_not_found' })` and `done(null, false, { reason: 'person_not_found', authFailureContext })`, with `authFailureContext` shaped like the delegated refusal there (`isUser`, `subject`, `personIdFromJwtToken`, `userType`, `actor`) so the refusal is audited. A thrown lookup error must reach the existing transient path (503): set `error.isTransient = true` and hand it to `done(error)`.
- [ ] **Step 6: Reuse in the expander.** When the caller has patient scope, `personIds` is exactly the token's person id and the request context holds that Person, iterate over it instead of calling `findAsync`. In every other case behave as today, so a lost context only costs one query.
- [ ] **Step 7: Run the new tests, expect PASS.**
- [ ] **Step 8: Repair existing tests.** Find the files that use a patient scope (`grep -rlE "patient/" src/tests --include=*.test.js`), run them in batches, and for each failure add the token's Person to the fixtures. A shared helper in `src/tests/common.js` is preferred over per-file copies (`getToken` uses the non-uuid id `clientFhirPerson`). If a test asserted empty results for a missing Person, change the expectation to 401. List any other kind of failure for the user instead of adjusting it.
- [ ] **Step 9: Stage.**

### Task 2: Patient reference changes must be accessible

**Files:**
- Create: `src/operations/security/patientWriteRestrictions.js`
- Modify: `src/operations/common/resourceValidator.js` (constructor; after the `validatePatientReference` call, about line 489), `src/utils/configManager.js`, `src/createContainer.js`
- Test: `src/tests/unit/operations/security/patientWriteRestrictions.test.js`, `src/tests/integration/patientScope/patientReferences/patientReferences.test.js`

**Interfaces:**
- Produces: `new PatientWriteRestrictions({ configManager, patientScopeManager, patientFilterManager })` with `async validateAsync({ resource, currentResource, requestInfo, base_version }): Promise<OperationOutcome|null>`.
- `resource` is `resourceObj || resourceToValidateJson`; `currentResource` is null for an insert.
- `ResourceValidator` takes a new constructor argument `patientWriteRestrictions` and calls it only when `checkPatientReference` is true and no earlier outcome exists, for every resource type. Its outcome is recorded as `VALIDATION_STAGE.REFERENCE`.
- A violation with the flag off: `logWarn('Patient write restriction not enforced', { rule, resourceType })` and continue.
- `ConfigManager.enforcePatientScopeAllPatientReferences: boolean`

Rule: applies when `requestInfo.isUser` and the type is patient-writable. Read the patient or person-scoped property from both the stored and the resulting resource, and require every id that was added or removed to be in `patientScopeManager.getPatientIdsFromScopeAsync(...)`. Error text: `A patient scope can only add or remove references to patients it can access`, code `invalid`.

- [ ] **Step 1: Write the failing unit tests** (`test.each` over: all accessible, own proxy, one inaccessible, inaccessible only, mixed Practitioner and own patient, service token, non-patient-writable type, `Person.link`).
- [ ] **Step 2: Write the failing integration tests**, with the flag on: create, PUT, `$merge` and PATCH each rejecting an added inaccessible reference on a list field (`Appointment.participant.actor`); `accepts a sourceId|authority reference to a linked patient`; `fails only the offending item of a $merge batch`; `allows a proxy patient of the caller`. With the flag off: the same write succeeds and logs the warning.
- [ ] **Step 3: Run, expect FAIL.**
- [ ] **Step 4: Implement, register and wire.** Update unit tests that construct `ResourceValidator`.
- [ ] **Step 5: Run, expect PASS. Stage.**

### Task 3: Patient tokens cannot create a Person

**Files:** Modify `patientWriteRestrictions.js`, `configManager.js`. Test: the two test files of Task 2.

**Interfaces:** `ConfigManager.blockPatientScopePersonCreate: boolean`. Rule: `requestInfo.isUser`, `resourceType === 'Person'`, no `currentResource`. Error text: `A patient scope cannot create a Person`.

- [ ] **Step 1: Write the failing tests**: unit cases for insert, update and service token; integration with the flag on: PUT insert and `$merge` insert are rejected. The token's Person must pass authentication while the write sees none, so delete it between stubbing the loader and writing, or stub `CallerPersonLoader.loadAsync` to return a Person that is not stored. Flag off: succeeds and logs.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS. Stage.**

### Task 4: No proxy patient links on a Person

**Files:** Modify `patientWriteRestrictions.js`, `configManager.js`. Test: the two test files of Task 2.

**Interfaces:** `ConfigManager.blockProxyPatientPersonLink: boolean`. Rule, for every caller: a `Person` whose `link[].target.reference` values include a `Patient` reference with an id starting `PERSON_PROXY_PREFIX` (parse with `ReferenceParser`) that `currentResource` does not already hold. Error text: `Person.link cannot reference a proxy patient`.

- [ ] **Step 1: Write the failing tests**: unit `test.each` (added on insert, added on update, already stored, `|authority` suffix, ordinary patient link); integration with the flag on for create, PUT, `$merge` and PATCH with a service token, and an update that keeps a stored proxy link succeeding. Flag off: succeeds and logs.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run, expect PASS. Stage.**

### Task 5: Cross-tenant check and documentation

**Files:**
- Test: `src/tests/integration/patientScope/callerPerson/callerPerson.test.js`
- Modify: the environment variable documentation and `docker-compose.yml` where the existing person-link flags are listed

- [ ] **Step 1: Write the tests** `tenant A token cannot read a tenant B patient after deleting its Person and writing it again`, once with PUT and once with `$merge`: expect 401 on the write and no access to the tenant B Patient.
- [ ] **Step 2: Run, expect PASS.**
- [ ] **Step 3: Document the three variables.**
- [ ] **Step 4: Check the diff against `review.md` (`/security-review-diff`), run `make lint`, stage.**

## Follow-up
End-to-end cases go in the `bwell-fhir-server` repository under their own short plan, once these
tasks are done.
