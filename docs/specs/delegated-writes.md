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
- With it on, delegated `create`, `update`, `patch` and `merge` pass the operation gate. Every
  write runs on the write pipeline.
- One function decides whether a delegate may do a requested access (`c`, `r`, `u`, `d`, `s`
  letters) on a resource type, from the Consent's per-resource permissions. Reads and writes both
  call it. The Consent's `d` letter is not read at all, so delete can never be granted.
- A delegate writes only the resource types an allow mapping lists, each with the filter parameter
  names it accepts. Any other type loses its write letters as the Consent is read, whatever the
  Consent grants. Reads of those types are unaffected.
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

A requested `d` always fails here, because the letters read from a Consent never include `d`. A `c`
or `u` on a resource type a delegate cannot write fails the same way, because those letters are
dropped as the Consent is read.

With the read flag on, `$everything` and `$graph` also check each linked resource type they
traverse through the same function, so the Consent must list those types with `r` and `s`. A
linked type the Consent refuses is skipped, not an error.

A test lists every caller of `isScopesValidAsync` and fails if a read or write path reaches the data
without calling it.

## Check order for a delegated write

| # | Check | Where | Fails with |
|---|-------|-------|------------|
| 1 | Writes flag on, operation is create/update/patch/merge, method is not DELETE, actor is not an Organization | `DelegatedAccessManager.verifyAccess` | 403, before the operation runs |
| 2 | Scope carries the operation letter for the type (v2 letters) | existing `ScopesValidator` | 403 |
| 2a | The resource type is listed in the allow mapping `delegatedWriteFilterParams.json` | the Consent parse, which drops the write letters of any other type | 403 |
| 3 | Consent is valid, and its letters for the type include the operation letter (`c` for create, `u` for update, patch and merge) | `scopeCheck` step, through `isScopesValidAsync` and the decision function | 403 |
| 4 | A create, update, patch or merge that writes a Consent of the data-sharing access category, the Consent that grants the delegate its permissions: refused whatever letters the delegate's own Consent grants for `Consent`. The incoming resource and an accessible stored resource are checked in the `delegatedAccessCheck` step. A patch body is not a resource and a smart merge combines the stored and the incoming elements, so for patch and merge the built document is checked in the `accessOnResult` step. Other Consent categories follow check 3 only | `delegatedAccessCheck` step, `DelegatedResultAccessChecker` | 403 |
| 5 | Update, patch, merge onto a stored resource the caller may access: every sensitivity label on it is permitted by the Consent and none is denied. A label neither permitted nor denied, and `unclassified`, refuse. The resource type does not matter. A create skips this | new `delegatedAccessCheck` step | 403 |
| 5a | A write letter (`c`, `u`) the Consent filters by patient: the stored resource, and the incoming resource of a create or a PUT, must name only patients the filter lists (see "Patient filter on a write letter"). For patch and merge the built document is checked in the `accessOnResult` step | `delegatedAccessCheck` step, `DelegatedResultAccessChecker` | 403 |
| 6 | On the document to save: for a tagged type drop every sensitivity-category label and keep only `unclassified`; for any other type keep the stored labels on an update and save a create with none | `UnclassifiedSensitivityTagHandler` (tagged types), resource merger and `delegatedAccessCheck` step (other types) | not a refusal |

The Consent decision (check 3) runs before the scope-letter evaluation (check 2) inside
`isScopesValidAsync`, so a request that fails both is labelled with the Consent reason, not
`scope_missing`.

## Patient filter on a write letter

A write letter of a resource type can be limited to some patients. The `action` that names the letter carries an
extension `https://fhir.icanbwell.com/4_0_0/StructureDefinition/resource-access-permission-filter` whose
`valueExpression` has the language `application/x-fhir-query` and an expression such as
`QuestionnaireResponse?patient:exact=Patient/<uuid>,Patient/person.<uuid>`.

- Only the write letters `c` and `u` are read. A filter on `r`, `s` or `d` is not read, and neither is the `d` letter
  itself. An action with no extension is not filtered.
- The expression names the entry's resource type and one parameter with the `exact` modifier, the only modifier
  accepted: the check compares the patients the filter lists with the ones the resource names, as written, so a
  listed proxy patient is never expanded into the patients its person links to, a listed patient never reaches its
  person's proxy, and no `Person.link` is followed on either side. An allow mapping,
  `src/utils/delegatedWriteFilterParams.json`, lists the resource types a delegate may write and the parameter
  names each accepts: `Appointment` (`patient`, `actor`), `CareTeam`, `DocumentReference`, `QuestionnaireResponse`
  and `Task` (`patient`, `subject`), `RelatedPerson` (`patient`), and `Patient` and `Person` (`_id`, `id`). Patient
  and Person are matched on their own id, so their filters list plain uuids rather than references. No clinical
  observation type is on the list: a delegate writes the resources of the patient's own care, not its clinical
  record. The field a filter is checked on is not in the mapping: it comes from
  `PatientFilterManager`, the same source the patient-scope checks read.
- A type outside the mapping cannot be written by a delegate at all, with or without a filter, so the mapping is
  the one place that decides both the writable types and what a filter may say about them. A type added to it
  needs a parameter the FHIR search parameters define on the field `PatientFilterManager` maps for it; a unit test
  checks every entry against both.
- A reference field takes `Patient/<uuid>` and the proxy `Patient/person.<uuid>` in one list, each with or without a
  `|<sourceAssigningAuthority>` suffix. A value is read into the patient to compare with exactly as the server reads
  the same reference off a resource: an id the server takes for a uuid compares as itself, with the authority dropped,
  and any other id compares as the v5 uuid derived from `<id>|<sourceAssigningAuthority>`, which is how `_uuid` is
  built. `isUuid` finds a uuid anywhere in an id, so a prefixed id such as a proxy patient's `person.<uuid>`, or any
  other `<prefix>.<uuid>`, is one of those the server keeps verbatim, and the filter keeps it verbatim too. So
  `Patient/<uuid>|client` and `Patient/<uuid>` are the same patient, and a source id such as `Patient/12345|client`
  names the patient whose `_uuid` that pair derives. A source id with no authority is refused, because it would name
  one patient in every tenant that has that id. A proxy matches only a proxy
  that is listed: it is not widened to the patients linked to that person, and a listed patient does not cover its
  person's proxy.
- The check compares the `_uuid` of the references in the resource. Every Patient reference in the resource, plain or
  proxy, must be in the list, and there must be at least one. References to other types (for example a practitioner in
  `Appointment.participant.actor`) are ignored, and a type that is not `Patient` at all, a misspelled `Patients/<uuid>`
  among them, is one of those: a resource whose only reference is of another type names no patient and is refused
  rather than saved under a reference the delegate could never address. A single-valued field is the same rule with
  one reference, so what the delegate writes is a patient it can read back.
- Both sides of the comparison are read by one function, `patientValueOf`. The gate reads the resource's references
  itself rather than through `PatientScopeManager.getValueOfPropertyFromResource`, whose single-valued branch returns
  the bare id without checking the resource type (its array branch does check); that reader also serves the person
  properties, where the type is `Person`, so it cannot simply require `Patient`.
- A reference on the resource is resolved with `enrichReference`, the same function the write serializer uses to give
  a reference its `_uuid`, with the resource's own source assigning authority. The gate therefore compares the patient
  the saved document will name, whether the reference is written as a uuid, as a source id taking the resource's
  authority, or as an `id|authority` of its own. Reading the reference string instead would let a source id next to a
  listed patient pass the filter and be saved as a patient the filter does not list, because the reference has no
  `_uuid` yet: the write serializer adds it after this check runs.
- An update must satisfy the filter for the stored resource and for the incoming one, so a resource cannot be moved out
  of or into a filtered patient. A create through an operation that asks only for `u` (PUT, `$merge`) must also satisfy
  the filter of `c`.
- The filter is in addition to every other check. A Consent that lists a patient the token is not linked to does not
  allow writing for that patient.
- A filter that cannot be used is not applied as "no filter": the letter is not permitted. That covers a language
  other than `application/x-fhir-query`, a resource type other than the entry's, an unsupported type, parameter,
  modifier or value, more than one parameter or extension, a letter filtered in one `action` and unfiltered in another,
  and a letter with different filters in two actions. One error is logged for each resource type and reason, with the
  Consent id and the letters and no filter content. The refusal is the ordinary `resource_type_not_permitted` 403.
- A write that does not satisfy a filter is refused with a 403 and the reason `write_filter_not_satisfied`.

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
`ScopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes` and the base of a smart merge
in `SmartMergeBuilder`) uses `PreSaveOptions.forStoredCopy`, which runs every other handler but
leaves the labels as stored, so the history copy of a deleted version keeps its labels. When the
header is not honoured, `SmartMergeBuilder` passes `compareSentSensitivityLabels` to
`ResourceMerger.fastMergeResourceAsync`, which compares the body with its labels as sent: its
preSave runs and `overWriteNonWritableFields` get `PreSaveOptions.forStoredCopy`, so neither
`UnclassifiedSensitivityTagHandler` nor `updateSensitivityTags` changes the body's labels, for any
caller, a delegate included. Sent labels are matched with stored ones as any array item is, by
equal content or by `id`, so a label sent without the stored `id` is a difference. A
`$merge` or `$import` whose document, labels included, matches the stored one writes no version
and keeps the stored labels, and one that differs in any field or label is saved with only
`unclassified`. Under smart merge a stored label the body leaves out is kept, so it is not a
difference; with `smartMerge=false` it is. A body that differs only in its labels from a resource
stored with only `unclassified` writes no version, because the save would put `unclassified` back;
for a type whose date-only changes are ignored, a new top-level `date` with those labels writes none
either.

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
- **Reasons:** `writes_disabled`, `operation_not_allowed`, `delete_refused`,
  `organization_actor_write`, `no_consent`, `consent_not_active` (revoked or outside its period),
  `scope_missing`, `resource_type_not_permitted`, `sensitive_label_denied`,
  `sensitive_label_not_permitted`, `unclassified_stored`, `own_consent_write`, `write_filter_not_satisfied`. `consent_not_active` is in the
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
  operation runs. Rejected: a pipeline step, because the gate also stops operations that are not
  writes on the pipeline (read-only and unsupported operations), which never reach it.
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
