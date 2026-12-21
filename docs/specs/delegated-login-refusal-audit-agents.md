# Audit agents for a delegated login refused because its Consent is not found

## Intent

A delegated token whose `entitlements` name a Consent that no longer exists is refused at login:
a RelatedPerson actor gets 403, an Organization actor gets 401. The refusal is audited, but the
AuditEvent has a single agent with no patient, no actor and no policy, so it cannot be found by the
grantor or tied to the Consent. Other delegated AuditEvents name both parties; this one should too.

## Goals

- The error AuditEvent for this refusal has the same two agents as other delegated AuditEvents:
  - the grantor: `who = Patient/person.<grantor person id>`, `altId = <token sub>`, `requestor: false`;
  - the actor: `who = <act.reference>`, `altId = <act.sub>`, `requestor: true`,
    `policy = [<Consent reference>]`.
- Same for the RelatedPerson 403 and the Organization 401, on REST, GraphQL v1 and GraphQL v2.

## Non-goals

- Other delegated refusals (`delegated_actor_no_v2_scope`, `delegated_actor_failure`) keep today's
  single-agent AuditEvent.
- No change to status codes, response bodies or the `errorMessage` recorded on the AuditEvent.

## Anti-goals

- Token content or Consent content in the AuditEvent, the response or the logs. Only the Consent
  reference string from `entitlements` is recorded.
- Setting `req.authInfo` on a failed login. On GraphQL the request continues to `next(err)`, and
  later code could treat a populated `req.authInfo` as a successful login.

## Approaches

1. **Chosen: carry an audit-only context on the refusal.** The strategy attaches what it already
   holds at the refusal to the refusal itself; the auth middleware copies it to a dedicated
   `req.authFailureContext`; the app-level audit hook builds the request info from it. The existing
   delegated branch of `AuditLogger.buildAgents` then produces both agents unchanged.
2. Re-parse `req.jwtPayload` in the audit hook. Rejected: duplicates the act-claim and entitlements
   parsing in a second place that can drift from the strategy.
3. Write the AuditEvent in the strategy and skip it in the hook. Rejected: two places audit failed
   logins, and the auth service would need the audit logger injected.

## Design

- **Strategy** (`AuthService`, Consent-not-found branch): build
  `{ isUser, subject, personIdFromJwtToken, userType: delegatedUser, actor: { reference, sub, consentPolicy } }`
  from the values already in scope (`context`, `result.actor`). `consentPolicy` is the reference
  the resolver could not find (`actor.unresolvedConsentReference`, set by
  `resolvePurposeOfEventCodesAsync`), falling back to `consentReferences[0]`, so an Organization
  token naming several Consents points at the missing one.
  - RelatedPerson 403: pass it as an option on the `ForbiddenError`, beside `reason`.
  - Organization 401: add it to the failure `info`, beside `reason`.
- **Auth middleware** (`authenticateWithJsonFailure`): in the 403 branch and the no-user branch,
  copy that context to `req.authFailureContext` when present. Response handling is unchanged.
- **Audit hook** (`app.js`, response `finish`): when `req.authFailureContext` is set, pass the
  fields `buildAgents` reads (`user`, `alternateUserId`, `isUser`, `userType`, `actor`,
  `personIdFromJwtToken`) as overrides to `FhirRequestInfoBuilder.build()`.
- **Response safety (checked):** the REST 403 body is built from `error.issue` only, the REST 401
  body is fixed, and `graphqlErrorFormatter` reads only `message` and `statusCode`, so the new
  field never reaches the caller.

## Constraints

- Tenancy: no new data access path.
- PHI: the AuditEvent carries the same references other delegated AuditEvents carry; nothing new
  is logged.
- Public contracts and event schemas: unchanged. No new dependencies.

## Tests

- Integration: extend the existing refusal tests to assert the AuditEvent agents, not only that
  the audit call happened, on REST, GraphQL v1 and GraphQL v2, for a RelatedPerson actor (403) and
  an Organization actor (401). Assert the response body is unchanged and carries no Consent or
  token content.
- Unit: the strategy's refusal carries the context; the middleware copies it to
  `req.authFailureContext` in both branches.

## Left to the builder

- Where the override mapping lives (inline in the hook or a small helper beside the builder).
- How the integration test reads the agents (the written AuditEvent, or the entry built from the
  audited request info).
