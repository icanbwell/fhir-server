# Delegated writes, and Consent resource permissions for delegated reads and writes

## Intent

A delegated user (a `RelatedPerson` acting for a grantor under a data-sharing Consent) can today
only read. Every delegated create, update, patch and `$merge` returns 403. This change lets a
delegate write, behind a flag, on the shared write pipeline only, and only as far as the Consent
allows. The same per-resource permissions in the Consent also decide what a delegate may read, in
one function that reads and writes share. Every delegated decision, allowed or refused, is audited,
logged and counted.

The Consent is the authority. There is no operator allowlist of resource types, and no code
refusal for any resource type.

## Goals

- `ENABLE_DELEGATED_ACCESS_WRITES` (default off). Off: every delegated write stays 403, as today.
- With it on, delegated `create`, `update`, `patch` and `merge` pass the operation gate, but only
  for an operation that `WRITE_PIPELINE_OPERATIONS` lists. An operation still on its old path
  stays 403 for a delegate.
- One function decides whether a delegate may do a requested access (`c`, `r`, `u`, `d`, `s`
  letters) on a resource type, from the Consent's per-resource permissions. Reads and writes both
  call it.
- Reads get that restriction only behind a separate flag,
  `ENABLE_DELEGATED_READ_CONSENT_RESOURCE_PERMISSIONS` (default off). Writes always get it.
- A delegate can never choose the sensitivity labels of what it saves.
- An update, patch or `$merge` onto a stored resource is refused when the Consent does not allow
  the stored resource's sensitivity labels.
- Every delegated decision, read and write, is logged and counted. Every delegated write attempt,
  allowed or refused, produces an AuditEvent.
- An integration suite covers each case in the response tables below.

## Non-goals and anti-goals

- No delegated delete: `remove`, `remove_by_query`, `DELETE ...$graph`, history reads and GraphQL
  mutations stay 403. `$import` stays 403 (it is not allowed for a patient scope).
- No write with an Organization actor. A separate change adds that. Organization actors also have
  no per-person Consent, so the read restriction does not apply to them.
- No operator allowlist of resource types and no code refusal for Composition or any other type:
  scopes and the Consent decide.
- No dashboards or alert thresholds. Those use the metrics and logs this change adds.
- Reading the Consent by id from the token's `entitlements` is a separate change. This one reads
  the Consent as the read flow does today and works unchanged when that change lands.
- Anti-goal: a delegate write that skips a check because it ran through an operation the check was
  not wired into.

## Constraints

- Depends on the Consent permission extraction (`resourcePermissions`, `permittedSensitiveCategories`,
  behind `ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS`) and on the v2-letter-scope restriction
  for delegated tokens (`ENABLE_DELEGATED_V2_SCOPES_ONLY`, which needs `ENABLE_SMART_V2_CRUDS_SCOPES`).
  Both stay as they are. When the extraction flag is off, the writes flag and the read flag are ignored
  (they read as off) and the app logs a warning at startup naming them, because there would be
  nothing to check against.
- Every refusal is a 403 with a standard OperationOutcome, never a 401. A refused `$merge` entry
  is reported in that entry's `operationOutcome`, and the request stays 200.
- Tenancy: the Consent lookup is already scoped to the grantor and actor. The stored resource is
  not loaded under the caller's scopes for PUT and `$merge`: `findExisting` looks it up by `_uuid`
  with no access filter (only PATCH uses the access-filtered search). So the
  `delegatedAccessCheck` step first runs the same access and patient scope check that the access
  checkers run (`ScopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes`), on a deep copy
  of the stored resource, and decides its labels only when the caller may access it. A stored
  resource the caller may not access is left to `accessBeforeBuild`, which refuses it with the
  normal access text, so a refusal never tells whether another grantor's resource exists or
  carries a sensitivity label. No new data access path is added.
- No PHI, token or Consent content in logs, metrics or audit details. A Consent is referenced by id
  and version only.
- The pipeline gets one new step (see below). `docs/specs/unified-write-pipeline.md` ("Step
  order") and ADR 0005 are updated in the same change.

## The one decision function

`DelegatedAccessRulesManager` gets one pure method, `decideResourceAccess({ filteringRules,
resourceType, accessRequested })`, that returns a frozen decision `{ allowed, reason }`. It allows
the access when the Consent's letters for the resource type contain every requested letter. A type
with no entry is not permitted. `ScopesValidator.isScopesValidAsync`, which every read and write
path already calls with a requested letter, calls it from its delegated branch, right after the
Consent is found. It applies to:

| Requested letters | Applied when |
|-------------------|--------------|
| `c`, `u`, `d` (writes) | always, for a delegate |
| `r`, `s` (reads) | `ENABLE_DELEGATED_READ_CONSENT_RESOURCE_PERMISSIONS` is on |

With the read flag on, `$everything` and `$graph` also check each linked resource type they
traverse through the same function, so the Consent must list those types with `r` and `s`. A
linked type the Consent refuses is skipped, not an error.

A test lists every caller of `isScopesValidAsync` and fails if a read or write path reaches the data
without calling it.

## Check order for a delegated write

| # | Check | Where | Fails with |
|---|-------|-------|------------|
| 1 | Writes flag on, operation on the pipeline, operation is create/update/patch/merge, method is not DELETE, actor is not an Organization | `DelegatedAccessManager.verifyAccess` | 403, before the operation runs |
| 2 | Scope carries the operation letter for the type (v2 letters) | existing `ScopesValidator` | 403 |
| 3 | Consent is valid, and its letters for the type include the operation letter (`c` for create, `u` for update, patch and merge) | `scopeCheck` step, through `isScopesValidAsync` and the decision function | 403 |
| 4 | A create, update, patch or merge that writes a Consent of the data-sharing access category, the Consent that grants the delegate its permissions: refused whatever letters the delegate's own Consent grants for `Consent`. The incoming resource and an accessible stored resource are checked in the `delegatedAccessCheck` step. A patch body is not a resource and a smart merge combines the stored and the incoming elements, so for patch and merge the built document is checked in the `accessOnResult` step. Other Consent categories follow check 3 only | `delegatedAccessCheck` step, `DelegatedOwnConsentResultChecker` | 403 |
| 5 | Update, patch, merge onto a stored resource the caller may access: every sensitivity label on it is permitted by the Consent and none is denied. A label neither permitted nor denied, and `unclassified`, refuse. The resource type does not matter. A create skips this | new `delegatedAccessCheck` step | 403 |
| 6 | On the document to save: for a tagged type drop every sensitivity-category label and keep only `unclassified`; for any other type keep the stored labels on an update and save a create with none | `UnclassifiedSensitivityTagHandler` (tagged types), resource merger and `delegatedAccessCheck` step (other types) | not a refusal |

The Consent decision (check 3) runs before the scope-letter evaluation (check 2) inside
`isScopesValidAsync`, so a request that fails both is labelled with the Consent reason, not
`scope_missing`.

## The new `delegatedAccessCheck` step

A new step, `delegatedAccessCheck` (the pipeline now has fifteen), runs after `validateNewResource` and before `accessBeforeBuild`, once for the
batch. For a non-delegated request it does nothing. For a delegated one it first removes the
sensitivity-category entries from the body of each item with no stored resource (a create), so a
delegate cannot choose the labels of a new resource of an untagged type, then runs check 4 on each
item and check 5 on each item that has a stored resource, and fails a refused item at the `ACCESS` stage. It is its own step
so that the delegated check is in the one place where every operation runs it, in the fixed
order, and not copied into the two access checkers (one for `$merge`, create and update, one for
patch). No profile turns it off. It runs after `findExisting` and before the build, so a refused
item never reaches the merger.

`findExisting` does not load the stored resource under the caller's scopes for PUT and `$merge`,
so for each item with a stored resource the step first runs the same access and patient scope
check as the access checkers, on a deep copy (the check runs pre-save on the resource it is
given, in place, and the item's stored resource must keep the labels it was saved with). When that
check refuses with a 403, the item stays active and no decision is recorded: `accessBeforeBuild`,
which still runs after this step, refuses it with the normal access text. Any other error fails
the request. Only an item the caller may access gets the label decision, which reads the labels of
the stored resource as loaded, before anything strips them. So the decision log and metric count
delegated decisions, not write outcomes: an item the step allows may still be refused by
`accessBeforeBuild` or a later step.

## Sensitivity labels on what is saved

For a type that is tagged (in `resourceTypesForUnclassifiedTagging`), the saved document carries
exactly one sensitivity label, `unclassified`, for every caller whose suppress header is not
honoured, and a delegate's never is (see the next section). `UnclassifiedSensitivityTagHandler`
does it on the document built by the pipeline, so it covers create, update, patch and `$merge`
(including a smart merge, which would otherwise keep the stored labels), and a label the delegate
read and sends back is dropped like any other. No delegate-specific handler is needed.

For any other type the labels are carried over instead. A delegated update, patch or `$merge`
onto a stored resource keeps the stored resource's sensitivity labels:
`ResourceMerger.overWriteNonWritableFields`, the hook every update goes through (the merger for
PUT, `$merge`, import and the data layer's re-merge, and the patch builder), replaces every
sensitivity-category entry of the update with the stored ones, so a label the delegate adds,
changes or drops is not saved and no `unclassified` is added. One delegate's ordinary edit can
therefore never drop a label and widen what another delegate of the same grantor can see, and the
update is not refused for the labels it carries (a denied label, a label neither permitted nor
denied, or `unclassified` keeps its refusal). A delegated create of such a type has its labels
removed by the `delegatedAccessCheck` step and is saved with none.

## Sensitivity labels for every caller

Tagged types. Every create and every update, by any caller and through any route, is saved with
exactly one sensitivity-category label, `unclassified` with its deterministic id, unless the
suppress header is sent and honoured. Everything the body carries and everything already stored
in that system (compared case-insensitively) is dropped, and the tag takes the place of the first
removed entry; `meta` and `meta.security` are created when absent; entries of other systems are
untouched. When the header is honoured the labels are saved as sent and nothing is added, but
`unclassified` never sits next to another label: it is dropped when one is present (a smart
`$merge` can union a stored `unclassified` with a sent label), and duplicates collapse into one. A
document whose only label is already `unclassified` keeps its `meta.security` as it is, so an
unchanged write stays a no-op. `UnclassifiedSensitivityTagHandler` is the one place that decides
this. A preSave on an already stored document that is not the one to save (the access check
`ScopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes`, the base of a smart merge in
`SmartMergeBuilder` and `MergeManager.mergeExistingAsync`) uses `PreSaveOptions.forStoredCopy`,
which runs every other handler but leaves the labels as stored. So an update is compared with the
labels really stored (an update that changes only the labels writes a new version), and the
history copy of a deleted version keeps its labels.

Other types. An update by any caller cannot add or remove the stored resource's `unclassified`
tag unless the header is honoured: `ResourceMerger.overWriteNonWritableFields` removes an
`unclassified` the update sends and puts back the stored one. When the governed tags of the update
already match the stored ones the update's `meta.security` is left as sent, and otherwise the
stored tags take the place of the first removed one, so an unchanged body stays a no-op. When the
header is honoured the update's tags are saved as sent.

`$import` never honours the header, because the import job builds its request info without the
request's headers: a tagged type is always saved with only `unclassified`, and on any other type an
import line onto a stored resource can never change its `unclassified` tag.

This differs from "overwrite at the start of the write" only in when it runs. The saved result is
the same, and the guarantee holds for patch and smart merge, whose incoming body is not the saved
document.

## `x-suppress-unclassified-tag`

`PreSaveOptions.fromRequestInfo` is the one place the header is read. It honours the header only
when the token is not a user token (`isUser` is false), is not delegated, and carries `access/*.*` or `access/*.cruds`
in its scopes. For every other caller, including a patient token, the header is ignored: the write
goes ahead, a tagged type is saved with only `unclassified` and there is no 403. This narrows the header for all callers,
not only delegates.

## Audit

- **Allowed write.** `WriteAuditor` already writes the create and update AuditEvents, and
  `AuditLogger.buildAgents` already builds the two agents for a delegated caller: the patient
  (`requestor: false`) and the actor (`requestor: true`, `agent.policy` = the Consent reference).
  These tests prove it for each operation. A `$merge` is audited per resource type with the ids of
  the entries, as today.
- **Refused write.** A refusal that throws (the gate, a refused create, update or patch) already
  reaches the route's error audit for every 4xx, which writes a Security Alert AuditEvent with the
  same agents. A refused `$merge` entry does not throw, so `WriteAuditor` writes one error AuditEvent
  for each entry refused with a 403, next to the existing 400 and 413 entries. One per entry,
  not one per request, so a refused entry can be found by its id.
- **Delete.** `DELETE` and `DELETE ...$graph` are refused at the gate, so the route audit covers them.
- The actor agent's `agent.policy` on an allowed write, and on a refusal after the Consent lookup, is
  the looked-up `Consent/<id>?version=<n>`: the lookup overwrites the reference taken from the
  token's `entitlements`. A refusal at the gate, before any lookup, audits the bare `Consent/<id>`
  from the token. When the token has none, there is no policy and the event says so by leaving it
  out.

## Logging and metrics

One ambient helper (the pattern in ADR 0002), `recordDelegatedAccessDecision`, is called from the
three places that decide: the gate, the delegated branch of `isScopesValidAsync`, and the
`delegatedAccessCheck` step. It does both, so no call site builds its own log or label set.

- **Log:** one structured line per decision with `decision` (`allow` or `refuse`), `reason`,
  `resourceType`, `operation`, `accessRequested`, the actor reference, and `consentPolicy` (the
  Consent id plus its version).
  A refusal is `info`; an allow is `debug`, because the counter carries the volume. No token,
  Consent content or resource content.
- **Metric:** `fhir_delegated_access_decision_total`, labelled `decision`, `reason`, `resource_type`
  and `operation` (a short, fixed set: read, write). Refusals per hour by reason and the success
  rate by resource type come from it. The actor and the Consent id are never labels.
- **Reasons:** `writes_disabled`, `pipeline_not_enabled`, `operation_not_allowed`, `delete_refused`,
  `organization_actor_write`, `no_consent`, `consent_not_active` (revoked or outside its period),
  `scope_missing`, `resource_type_not_permitted`, `sensitive_label_denied`,
  `sensitive_label_not_permitted`, `unclassified_stored`, `own_consent_write`. `consent_not_active` is in the
  vocabulary but is not emitted yet: the current Consent query cannot tell an inactive or expired
  Consent from none, so every no-match is recorded as `no_consent`. An ambiguous Consent is also
  recorded as `no_consent`.
- **Where an allow is recorded.** A read's allow in `isScopesValidAsync`, a write's allow in the
  `delegatedAccessCheck` step, so a write is never counted twice. A refusal is recorded where it
  occurs: the gate, the scope check, or the step.
- **Reads:** a delegated read decision is logged and counted by the same helper. Today it is not: a
  missing Consent logs nothing, and the scope check's `Scope check failed` line has no actor or
  Consent.

## Known limits

- A write that races a concurrent create or update of the same document is re-merged by the data
  layer's concurrency fallback without re-running the access checks. This also applies to the
  existing owner and access-tag checks.
- A delegated write on a tagged type is saved `unclassified`, so a later delegated update of that
  resource is refused until it is re-tagged.
- `rejectIfExists` and the data layer's re-merge fallback are unchanged for delegated writes.
- The admin operations' builder (`AdminBuilder`) does not go through the resource merger hook, so
  the carry-over of stored sensitivity labels and the `unclassified` rule on update do not cover
  the documents it builds.

## Tests

One integration suite with delegated tokens, mocking only the external boundaries, with synthetic
fixtures. It covers every case of the response tables in the wiki (sections 4.4 and 4.5), for each
of create, update, patch and `$merge`, flag off and on:

- the operation gate (including `DELETE`, `DELETE ...$graph`, history, a GraphQL mutation and an
  Organization actor), and `$import` refused;
- the scope letter, the Consent letters per type, and each Consent state (none, inactive, expired,
  wrong patient or actor);
- the stored-label check: denied, permitted, neither, `unclassified`, a labelled and an unlabelled
  resource of a type that is not tagged (allowed, the stored labels kept whatever the delegate
  sends), a create skipping it and saved with no label on a type that is not tagged, and another grantor's labelled
  resource refused with the access text, not the delegated Consent text;
- the sensitivity overwrite (a denied label, a permitted label read and sent back, none), and the
  suppress header with a delegated, a patient and a service token;
- the read restriction with its flag off and on, and the same function for a read and a write;
- the `$merge` per-entry outcome with HTTP 200, a cross-tenant write refused, an AuditEvent per
  attempt with the two agents and the policy, and the decision log and metric.

Cases that need the Consent read by id (a deleted Consent id, a token with a purpose code and no
Consent id) are added when that change lands.

## Approaches considered

- **Where the operation gate lives.** Chosen: `DelegatedAccessManager`, because it already owns
  the operation allowlist and the Organization refusal and its refusal happens before the
  operation runs. Rejected: a pipeline step, because the gate must also stop an operation that is
  still on its old path, which never reaches the pipeline.
- **Where the stored-label check lives.** Chosen: a new `delegatedAccessCheck` step. Rejected:
  adding it to both access checkers, because the two copies would drift and the check would not
  show in the step list. Rejected: putting it in `scopeCheck`, because the stored resource is not
  loaded yet.
- **Where the sensitivity overwrite lives.** Chosen: `UnclassifiedSensitivityTagHandler`, the
  pre-save handler on the built document, for every caller of a tagged type. Rejected: a separate
  delegated pre-save handler, which the every-caller rule makes redundant. Rejected: the
  `prepareBody` step, because patch skips that step and a smart merge re-adds the stored labels
  after it.
- **How reads and writes share the Consent letter check.** Chosen: one method on
  `DelegatedAccessRulesManager`, called from `isScopesValidAsync`. Rejected: separate read and
  write checks, which is how they would drift.
- **How decisions are recorded.** Chosen: an ambient helper at the three deciding places, as ADR 0002
  describes. Rejected: injecting a recorder into each consumer, which is the constructor cascade
  that ADR documents.

## Left to the builder

- How the stored-label check tells an update from a create inside `$merge`, where one batch holds both.
- The test file layout inside the integration suite.
