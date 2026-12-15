# Delegated write: patient filter on a Consent letter

## Context

A delegate's data-sharing Consent grants CRUDS letters per resource type. Today
`parseResourcePermissions` (`src/utils/delegatedAccessRulesManager.js`) reads only `action.coding`, so a
letter that carries a `resource-access-permission-filter` extension is read as unfiltered. That is
fail-open for a filtered grant. This change makes a filtered `c` or `u` letter apply only to resources
whose patient reference(s) are inside the filter, on top of every existing check (type letter, patient
scope, sensitive labels, own-Consent guard).

Constraints that apply: tenancy (no new data path; filter values come from the Consent the server already
loads), PHI (log only type, letter and reason, never filter values or references), no new dependency, no
new event.

## Rules

- Write path only (`c`, `u`), clinical resources only. `r` and `s` filters are ignored for now. The `d`
  letter is not read at all, in a filter or as a permission: a delegate never deletes.
- No extension on a letter: no extra restriction. Existing behaviour is unchanged.
- Extension present but unusable: that letter is denied (fail closed) and an error is logged. Unusable
  means any of:
  - `valueExpression.language` is not `application/x-fhir-query`;
  - the expression is not `<Type>?<params>`, or `<Type>` differs from the entry's `class` type;
  - a param is not in the supported-params list for that type (see "Supported params" below), or its
    modifier is not `:exact`;
  - a value is not a patient the filter can name. Each value is read into the patient to compare with the
    way the server reads the same reference off a resource: an id it takes for a uuid (`isUuid`, which
    finds a uuid anywhere in the id, so `person.<uuid>` and any other `<prefix>.<uuid>` is one) compares
    as itself with a `|<sourceAssigningAuthority>` suffix dropped, and any other id compares as
    `generateUUIDv5('<id>|<sourceAssigningAuthority>')`, the way `_uuid` is built. Refused: a reference
    param value that is not `Patient/<id>`, an id param value carrying a resource type prefix, and a
    source id with no authority (it would name a patient in every tenant holding that id);
  - a param is repeated, or a letter carries more than one extension;
  - the same letter appears in two entries of one type with differing filters;
  - the type is not a clinical resource, meaning it has no entry in `PatientFilterManager.patientFilterMapping`.
- Matching is against the stored reference `_uuid`, not `_sourceId` and not link expansion.
- The filter list holds plain patients and proxy patients side by side, for example
  `Patient/<uuid>,Patient/person.<uuid>`. A proxy reference in a resource matches only a proxy that is
  listed; it never matches through the patients linked to that person.
- Where the patient field is an array (for example `Appointment.participant.actor`, `Group.member.entity`),
  every Patient reference in the resource, plain or proxy, must be in the filter list, and at least one must
  exist. Any other Patient reference denies. References of another type (for example a practitioner) are
  ignored.
- Where the patient field is a single value, the array restriction does not apply and the normal rule holds:
  the reference must be a `Patient/<uuid>` or `Patient/person.<uuid>` that is in the filter list, so the writer
  can read back what it created or updated.
- On update the filter must hold for the incoming resource and for the stored resource, so a resource can
  not be moved out of, or into, another patient.
- PATCH and smart `$merge`: the built document (candidate) is checked, as the own-Consent guard does.
- The filter check is in addition to the normal patient checks. A Consent that names a patient the token
  is not linked to still cannot write that patient's resource.

## Supported params

The param names a filter may use are hand-listed per resource type in the allow mapping (see "The allow
mapping" below), not derived. Each listed name must still be a FHIR search parameter defined on the field
`PatientFilterManager` maps for that type, which a unit test checks against the generated search
parameters.

- A reference field takes the names defined on it that can target a Patient: `patient` for most types, and
  often a second name on the same field, such as `subject` for CareTeam and QuestionnaireResponse or
  `actor` for Appointment. A name on another field is not accepted, so Appointment takes `patient` and `actor` but not
  `practitioner` or `location`.
- Patient and Person are matched on the resource's own id, which the universal `_id` parameter covers, and
  `id` is accepted as a second spelling. It is not a reference field, so the values are plain `<uuid>`
  (checked with `isUuid`), not `Patient/<uuid>`, and are compared with the resource's own `_uuid`. A type prefix or a
  `person.` proxy value on it is unusable.
- A type that is not listed, whatever its mapping, has no filter target: a filter on it is unusable and its
  write letters are dropped. That covers types no delegate should write (Composition, a projection of other
  resources), types with no search parameter on their mapped field (Binary, BiologicallyDerivedProduct),
  types whose person link is a query over an extension or identifier rather than a field (the Subscription
  family, which the patient-scope write check refuses in any case, since
  `canWriteResourceWithAllowedPatientIdsAsync` finds no patient property on them), and every type the
  mapping has simply not been widened to yet.

Unit tests of the parser pin what the derived table lets a filter say, so a change in the generated search
parameters or in the mapping shows up as a test diff instead of a silent change.

## Approach

1. **Parser** `src/utils/delegatedWriteFilterParser.js`. `parseWriteFilter({ resourceType, action })` returns
   `{ status: 'none' | 'valid' | 'invalid', reason?, filter? }`, where a valid filter carries the patient field
   and the set of listed patients, each as `PatientScopeManager` reads it from a resource (a uuid, or
   `person.<uuid>` for a proxy). `mergeWriteFilterParses` combines the parses of one letter of one type. The
   same file derives the supported-params table, as described above. Pure, no I/O. The extension url and
   `application/x-fhir-query` are in `DELEGATED_ACCESS.CONSENT_RESOURCE_ACCESS` in `src/constants.js`.
2. **Rules manager.** `parseResourceAccess` in `delegatedAccessRulesManager.js` returns the letters and the
   usable filters of `c` and `u` by type (`writeFilters`, a hidden property of the filtering rules). It drops
   the `d` letter, so a Consent cannot grant a delete and no filter on one is read.
   `parseResourcePermissions` keeps its result. A letter whose filter is unusable, mixed with an unfiltered
   action, or filtered differently in two actions is left out of the permitted letters, so the existing letter
   decision refuses it with `resource_type_not_permitted`, and the reason is logged. `getWriteFilters` returns
   the filters that apply to a write (the operation's write letters, and `c` as well for a create), and
   `decideWriteFilter` decides on the patients read from a resource.
3. **Gate** `DelegatedWriteFilterGate` in `steps/access/`: `decideAsync` gets the filters that apply, returns
   allow without reading when there are none, runs pre-save on a copy of an incoming resource so its
   references have `_uuid`, reads the patients with `PatientScopeManager.getValueOfPropertyFromResource` (the
   reader the patient-scope write check uses) and asks the rules manager. It is the one place that reads and
   compares, for steps 4 and 5.
4. **Create and update gate.** `DelegatedAccessCheckStep` runs the gate after the label decision allows: on the
   stored resource of an update, and on the incoming resource when the profile has no `accessOnResult` step
   (create, PUT). The refusal reason is `WRITE_FILTER_NOT_SATISFIED`, recorded through
   `recordDelegatedAccessDecision` and failed through the existing `_buildFailure` (403, same message).
5. **Built document (PATCH, `$merge`).** `DelegatedResultAccessChecker`, the `accessOnResult` checker for a
   delegate, runs the gate on the built document of each item it does not already refuse as an own-Consent
   write.
6. **Subscription is out of scope.** A patient token cannot write a Subscription today (its link is an
   extension, and `canWriteResourceAsync` has no patient property for it), and a delegate does not get that
   write either. Subscription, SubscriptionStatus and SubscriptionTopic are not in the supported-params table,
   so a filter on them is unusable and the letter is denied. No Subscription-specific code.
7. **Observability.** The new reasons are bounded values on the existing delegated access decision metric.
   One structured error log per unusable letter when the Consent is parsed: resource type, letter, Consent id,
   reason code; no filter values, no references. The rules are parsed once per request (they are cached on the
   actor), so a bulk `$merge` does not log per item.
8. **Docs.** `docs/specs/delegated-writes.md` and `readme/delegatedActorAccess.md`: how a letter filter
   works and the fail-closed list.

## The allow mapping

`src/utils/delegatedWriteFilterParams.json` is the one list that decides both which resource types a
delegate may write and what a filter on them may say: resource type to the parameter names its filter
accepts.

| Resource type | Parameters | Field, from `PatientFilterManager` |
|---|---|---|
| `Appointment` | `patient`, `actor` | `participant.actor.reference` |
| `CareTeam` | `patient`, `subject` | `subject.reference` |
| `DocumentReference` | `patient`, `subject` | `subject.reference` |
| `Patient` | `_id`, `id` | `id` |
| `Person` | `_id`, `id` | `id` |
| `QuestionnaireResponse` | `patient`, `subject` | `subject.reference` |
| `RelatedPerson` | `patient` | `patient.reference` |
| `Task` | `patient`, `subject` | `for.reference` |

A type outside the mapping has no filter target, so its write letters are dropped as the Consent is read
and the write is `resource_type_not_permitted`, with or without a filter extension. No configuration turns
this off; widening it is a code change and a review. The field is deliberately not in the mapping: it
comes from `PatientFilterManager`, so the filter and the patient-scope checks cannot drift onto different
fields, and a listed type `PatientFilterManager` has no field for is dropped. A unit test checks every
entry against the mapping and the generated search parameters, so a typo or a parameter that is not
defined on the field fails the build rather than silently refusing writes.

Dropping the letters at the Consent parse puts the refusal in one place for every write path, each item of
a bundle included, and the caller gets the same 403 as any other delegated refusal. Reads are untouched:
only the `c` and `u` letters are dropped. A Consent that grants a write letter on an unlisted type is
logged at warn, not error, since granting one is a Consent authoring choice rather than a malformed
filter.

## Special handling beyond the stated rules

- Fail closed on duplicate letters, duplicate entries of one type with different filters, a write letter
  on a type with no filter target (with or without a filter on it), and an empty or missing patient
  field.
- A proxy reference is not a way around the filter: it is accepted only when that exact proxy is listed.
  A listed proxy does not widen to the patients linked to that person, and a listed patient does not
  cover the proxy of its person.
- `r` and `s` filters are ignored (no effect, no log noise), and so is everything on a `d` action: the
  letter is not permitted and its filter is not parsed.
- Organization actors are already refused for writes; no change.
- `filteringRules` is request scoped and keyed by Consent id and version, and the parsed filters live
  inside it, so a changed Consent cannot serve a stale filter.

## Critical files

- `src/utils/delegatedAccessRulesManager.js`, `src/constants.js`
- `src/utils/delegatedAccessDecision.js`, `src/utils/delegatedWriteFilterParser.js` (the filter target
  table, which also decides the types a delegate cannot write)
- `src/operations/writePipeline/steps/delegatedAccessCheckStep.js`, `steps/access/`, the merge and PATCH
  profiles
- `src/operations/security/patientScopeManager.js` (patient reader, reused), `scopesValidator.js`
  (preSave-copy pattern)
- `src/fhir/patientFilterManager.js`, `src/createContainer.js`
- New: `delegatedWriteFilterParser.js`, `delegatedWriteFilterGate.js`

## Tests

Integration first, in `src/tests/integration/patientScope/delegated_writes/`, using the Consent fixture
(`fixtures/Consent/consentWrite.json`) with the filter extension on the QuestionnaireResponse `c` and `u`
actions. Cases
as `test.each`:

- create and update inside the filter: allowed;
- patient outside the filter: 403;
- array field with one extra patient: 403;
- update moving a resource out of the filter: 403;
- PATCH changing the patient: 403;
- smart `$merge` adding a patient: 403;
- no extension: unchanged;
- proxy cases: a listed `Patient/person.<uuid>` accepts that proxy on a single-valued field and in an array
  field; an unlisted proxy is denied; a listed plain patient does not accept its person's proxy;
- unusable extension (wrong type, unsupported param, bad uuid, `person.` on a non-Patient value, duplicate
  letter): 403 for that letter, other letters still work;
- Consent names a patient the token is not linked to: still 403;
- a filter on Subscription, Binary or BiologicallyDerivedProduct: letter denied;
- Patient with `_id:exact=<uuid>` and with `id:exact=<uuid>`: the write is allowed only for that Patient's
  own `_uuid`; `Patient/<uuid>` as the value is denied as unusable; Person behaves the same way on its own
  `_uuid`;
- a type whose param is not `patient` (AdverseEvent with `subject:exact`): filter applies; `patient:exact`
  on it is denied as an unsupported param.

Unit tests (`jest.unit.config.js`) for the pure parser, `decideWriteFilter`, the gate and the two checkers
that call it, as `test.each`.

For the types a delegate cannot write: an integration case in the writes-on suite that every Composition
write shape is refused although the Consent grants `u`, while a read of the same Composition still works;
parser cases that each such type is rejected with and without a filter extension; and a `parseResourceAccess`
case that the write letters are dropped while `r` and `s` survive, logged at warn rather than error.

## Decisions still open

1. A refused filtered letter uses the same 403 message as other delegated refusals.
