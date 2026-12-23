# Delegated Login Refusal Audit Agents Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The error AuditEvent for a delegated login refused because its Consent is not found names the grantor, the actor and the Consent, like other delegated AuditEvents.

**Architecture:** The auth strategy attaches an audit-only `authFailureContext` to the refusal (on the `ForbiddenError` for a RelatedPerson 403, on the failure `info` for an Organization 401). The auth middleware copies it to `req.authFailureContext`. The app-level audit hook turns it into `FhirRequestInfoBuilder.build()` overrides, so the existing delegated branch of `AuditLogger.buildAgents` writes both agents.

**Tech Stack:** Node 24, Express, Passport (passport-jwt), Jest, MongoDB Memory Server.

**Spec:** `docs/specs/delegated-login-refusal-audit-agents.md`

## Global Constraints

- No change to status codes (RelatedPerson 403, Organization 401), response bodies, or the AuditEvent `errorMessage`.
- No token or Consent content in the AuditEvent, the response or the logs. Only the Consent reference string is recorded; the actor carries `reference`, `sub`, `consentPolicy` and nothing else (no `entitlements`, no `isOrganizationActor`).
- Never set `req.authInfo` on a failed login.
- Other delegated refusals (`delegated_actor_no_v2_scope`, `delegated_actor_failure`) are unchanged.
- No ticket IDs in code, comments, test names or docs. JSDoc on new functions; no explanatory inline comments.
- Do not commit. Stage each task's files with explicit paths (`git add <paths>`); the user reviews and commits.
- Test commands: unit `yarn jest --runInBand --forceExit --config jest.unit.config.js <path>`; integration `yarn jest --runInBand --forceExit <path>`. Run only the files listed.

## Shared shape

`authFailureContext` (same object on the error, on `info`, and on `req`):

```js
{
    isUser: true,
    subject: context.subject,                         // token sub
    personIdFromJwtToken: context.personIdFromJwtToken,
    userType: AUTH_USER_TYPES.delegatedUser,          // 'delegatedUser'
    actor: {
        reference: result.actor.reference,
        sub: result.actor.sub,
        consentPolicy: consentReferences[0]
    }
}
```

## Review Focus

1. A login refused for any other reason (expired token, missing Consent on a non-delegated path) has no `authFailureContext`: its AuditEvent keeps the single agent. Pinned in Task 2 (middleware leaves `req.authFailureContext` undefined) and Task 3 (builder returns `{}` for undefined).
2. The RelatedPerson actor at refusal time already holds `entitlements` (token content). It must not reach the AuditEvent. Pinned in Task 1 with `toEqual` on the actor.
3. A token without `sub`: the grantor agent is still written with `who`, `altId` undefined. Covered by `buildAgents` as is; no new test.
4. A transient Consent lookup error still rejects (503) with no AuditEvent change. Existing test `propagates (does not swallow into done()) when %s actor's Consent resolution rejects with a transient error` must stay green in Task 1.
5. The 403/401 response body must not carry the Consent id or the actor reference. Pinned in Task 3's integration assertions.

---

### Task 1: Strategy attaches `authFailureContext` to the Consent-not-found refusal

**Files:**
- Modify: `src/strategies/authService.js` (the `resolvedPurposeOfUse === null` branch in `processUserInfo`, ~line 432)
- Test: `src/tests/unit/strategies/authService.test.js` (tests at ~line 945 "403 ... RelatedPerson" and ~line 1176 "rejects auth (401-style) when an Organization actor's Consent/<id> entitlement cannot be resolved")

**Interfaces:**
- Produces: `ForbiddenError.authFailureContext` (via the options bag, which `ForbiddenError` copies onto the instance) and `info.authFailureContext`, shape as above.

- [ ] **Step 1: Extend the RelatedPerson 403 test.** After the existing `toMatchObject`, add:

```js
expect(error.authFailureContext).toEqual({
    isUser: true,
    subject: 'subject-1',
    personIdFromJwtToken: 'person-1',
    userType: 'delegatedUser',
    actor: {
        reference: 'RelatedPerson/rp-1',
        sub: 'delegate-sub',
        consentPolicy: 'Consent/0b0f8a4e-2c7d-4e1a-9f3b-5d6c7e8f9a0b'
    }
});
```

- [ ] **Step 2: Change the Organization 401 test's assertion** to:

```js
expect(done).toHaveBeenCalledWith(null, false, {
    reason: 'delegated_actor_consent_not_found',
    authFailureContext: {
        isUser: true,
        subject: 'subject-1',
        personIdFromJwtToken: 'person-1',
        userType: 'delegatedUser',
        actor: { reference: 'Organization/org-1', sub: 'delegate-sub', consentPolicy: 'Consent/does-not-exist' }
    }
});
```

- [ ] **Step 3: Run, expect both to FAIL** (`authFailureContext` undefined / missing key).

Run: `yarn jest --runInBand --forceExit --config jest.unit.config.js src/tests/unit/strategies/authService.test.js -t "Consent"`

- [ ] **Step 4: Implement.** In the refusal branch build the shared-shape object once from `context`, `result.actor` and `consentReferences[0]`; pass it as `authFailureContext` beside `reason` in both the `done(null, false, {...})` info and the `ForbiddenError` options. Add `AUTH_USER_TYPES` to the constants import if not already there. The `logWarn` call is unchanged.

- [ ] **Step 5: Run the whole file, expect PASS** (including the transient-error propagation test).

Run: `yarn jest --runInBand --forceExit --config jest.unit.config.js src/tests/unit/strategies/authService.test.js`

- [ ] **Step 6: Stage** `src/strategies/authService.js src/tests/unit/strategies/authService.test.js`.

### Task 2: Middleware copies `authFailureContext` to `req`

**Files:**
- Modify: `src/middleware/fhir/authentication.middleware.js` (`authenticateWithJsonFailure`: the `err.statusCode === 403` branch and the `!user` branch)
- Test: `src/tests/unit/middleware/fhir/authentication.middleware.test.js`

**Interfaces:**
- Consumes: `err.authFailureContext`, `info.authFailureContext` (Task 1).
- Produces: `req.authFailureContext` (undefined when the refusal carries none).

- [ ] **Step 1: Add one `test.each`** named `'copies the refusal\'s authFailureContext to req for the AuditEvent on %s'` with rows:
  - `'a REST 403'`: callback `(new ForbiddenError('No access', { reason: 'delegated_actor_consent_not_found', authFailureContext: ctx }), null, null)`, expect `req.authFailureContext` toBe `ctx`, `res.status` called with 403.
  - `'a GraphQL 403'`: same with `req.isGraphQLRoute = true`, expect `next` called with the error.
  - `'a 401'`: callback `(null, false, { reason: 'delegated_actor_consent_not_found', authFailureContext: ctx })` with `req.jwtPayload = {}`, expect `res.status` called with 401 and `req.authFailureDetail` `'Invalid Token: delegated_actor_consent_not_found'`.

  where `ctx = { isUser: true, actor: { reference: 'Organization/org-1' } }`.

- [ ] **Step 2: Add a `test.each`** named `'leaves req.authFailureContext unset when the refusal carries none on %s'` with a 403 `ForbiddenError` without the option and a `(null, false, { message: 'jwt expired' })` 401; expect `req.authFailureContext` toBeUndefined.

- [ ] **Step 3: Run, expect the first `test.each` to FAIL.**

Run: `yarn jest --runInBand --forceExit --config jest.unit.config.js src/tests/unit/middleware/fhir/authentication.middleware.test.js`

- [ ] **Step 4: Implement.** In the 403 branch set `req.authFailureContext = err.authFailureContext` next to `req.authFailureDetail`; in the `!user` branch set `req.authFailureContext = info?.authFailureContext` before classifying. Response handling untouched.

- [ ] **Step 5: Run the file, expect PASS.**

- [ ] **Step 6: Stage** both files.

### Task 3: Audit hook builds the request info from `req.authFailureContext`; integration tests

**Files:**
- Modify: `src/utils/fhirRequestInfoBuilder.js` (new static method)
- Modify: `src/app.js` (~line 183, the `FhirRequestInfoBuilder(req).build({ requestId })` in the 401/403 audit block)
- Test: `src/tests/unit/utils/fhirRequestInfoBuilder.test.js` (new `describe('overridesFromAuthFailureContext')`)
- Test: `src/tests/integration/patientScope/search_with_delegated_access/delegated_access_operations.test.js` (the `'a token refused at login with 403 writes one error AuditEvent on %s'` `test.each`, ~line 497)
- Test: `src/tests/integration/patientScope/search_with_delegated_access/delegated_org_connection_type.test.js` (new `test.each`)

**Interfaces:**
- Consumes: `req.authFailureContext` (Task 2).
- Produces: `static FhirRequestInfoBuilder.overridesFromAuthFailureContext(authFailureContext: Object|undefined): Partial<FhirRequestInfo ctor params>`. Returns `{}` for undefined; otherwise `{ user: personIdFromJwtToken, alternateUserId: subject, isUser, userType, actor, personIdFromJwtToken }`.

- [ ] **Step 1: Builder unit tests.** One `test.each`:
  - `undefined` → `{}`.
  - the shared-shape object with `subject: 'grantor-sub'`, `personIdFromJwtToken: 'person-1'` → `{ user: 'person-1', alternateUserId: 'grantor-sub', isUser: true, userType: 'delegatedUser', actor: <same actor>, personIdFromJwtToken: 'person-1' }`.

  Plus one test: `new FhirRequestInfoBuilder(createMockRequest()).build(FhirRequestInfoBuilder.overridesFromAuthFailureContext(ctx))` yields `user === 'person-1'`, `userType === 'delegatedUser'`, `actor` equal to `ctx.actor`.

- [ ] **Step 2: Run, expect FAIL** (method not defined).

Run: `yarn jest --runInBand --forceExit --config jest.unit.config.js src/tests/unit/utils/fhirRequestInfoBuilder.test.js`

- [ ] **Step 3: Implement the static method**, then in `app.js` change the build call to `build({ requestId: req.uniqueRequestId, ...FhirRequestInfoBuilder.overridesFromAuthFailureContext(req.authFailureContext) })`.

- [ ] **Step 4: Run the builder tests, expect PASS.**

- [ ] **Step 5: Extend the RelatedPerson integration `test.each`.** Add `sub: 'grantor-sub-123'` to `missingConsentPayload`. In the test, also spy `jest.spyOn(getTestContainer().auditLogger, 'createErrorAuditEntry')` (real implementation), keep the existing polling and `logErrorAuditEntryAsync` assertions, and add:

```js
expect(auditEntrySpy.mock.results[0].value.agent).toEqual([
    {
        who: { reference: `Patient/person.${delegatedPayload.clientFhirPersonId}` },
        altId: 'grantor-sub-123',
        requestor: false,
        network: { type: '2' }
    },
    {
        who: { reference: delegatedPayload.act.reference },
        policy: ['Consent/0b0f8a4e-2c7d-4e1a-9f3b-5d6c7e8f9a0b'],
        altId: delegatedPayload.act.sub,
        requestor: true,
        network: { address: expect.any(String), type: '2' }
    }
]);
const body = JSON.stringify(resp.body);
expect(body).not.toContain('0b0f8a4e-2c7d-4e1a-9f3b-5d6c7e8f9a0b');
expect(body).not.toContain(delegatedPayload.act.reference);
```

  Restore both spies at the end.

- [ ] **Step 6: Add the Organization integration `test.each`** in `delegated_org_connection_type.test.js`, named `'an Organization token naming a Consent that does not exist is refused with 401 and audited with both agents on %s'`, rows REST search (`GET /4_0_0/Observation/` with `getHeadersWithCustomPayload`), GraphQL v1 (`POST /$graphql`, `observation`) and GraphQL v2 (`POST /4_0_0/$graphqlv2`, `observations`) with `getCustomGraphQLHeaders` (add to the `require('../../common')` list). Payload: `{ ...delegatedOrgPayload, sub: 'grantor-sub-456', entitlements: ['Consent/0e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b'] }` (not seeded). Seed with `seedData(request, clientConsent([{ system: connectionTypeSystem, code: 'treatment' }]))`. Same spy and polling pattern as Step 5. Assert status 401, `logErrorAuditEntryAsync` called once with `errorCode: 401, errorMessage: 'Invalid Token: delegated_actor_consent_not_found'`, and agents:

```js
[
    { who: { reference: `Patient/person.${CLIENT_PERSON_ID}` }, altId: 'grantor-sub-456', requestor: false, network: { type: '2' } },
    {
        who: { reference: `Organization/${CLIENT_ORG_ID}` },
        policy: ['Consent/0e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b'],
        altId: 'client-org-sub',
        requestor: true,
        network: { address: expect.any(String), type: '2' }
    }
]
```

  plus the same two `not.toContain` checks on the body (Consent id, `Organization/${CLIENT_ORG_ID}`).

- [ ] **Step 7: Run both integration files, expect PASS.**

Run: `yarn jest --runInBand --forceExit src/tests/integration/patientScope/search_with_delegated_access/delegated_access_operations.test.js src/tests/integration/patientScope/search_with_delegated_access/delegated_org_connection_type.test.js`

  If the Organization rows return something other than 401, stop and report: the refusal path for an unseeded Organization Consent is different from what the unit test shows.

- [ ] **Step 8: Lint and stage.** `make lint` clean, then stage the five files plus the spec and this plan.

## Afterwards (manual, not part of the code change)

Repeat the original QA check on staging: refused delegated login with a deleted Consent, then find the AuditEvent with the grantor's token.
