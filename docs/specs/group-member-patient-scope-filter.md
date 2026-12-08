# Group.member under a patient-scoped token - Design

Decision record: `docs/adr/0008-filter-group-member-for-patient-scoped-tokens.md`.
Implementation steps: `docs/plans/group-member-patient-scope-filter.md`.

## Problem

`Group` is patient-filterable on `member.entity.reference` (`src/fhir/patientFilterManager.js`), so
a token with a `patient/` scope finds only the Groups that list one of its patients. Nothing narrows
a Group that is found: the response carries every `member` entry and the true `quantity`, which
exposes the other patients in the Group and its size. Two related paths leak the same roster:

- `Group?member=Patient/<another patient>` returns any Group the caller shares with that patient.
- A patient write that would change the member references is refused with a 400 whose text lists
  every stored reference (`src/operations/common/resourceValidator.js`).

## Who is affected

A request whose token has any `patient/` scope (`requestInfo.isUser === true`), including mixed
member tokens such as `patient/*.* user/*.* access/*.*`. For a patient-filterable type only the
`patient/` scopes are evaluated. User, system and admin tokens are unchanged.

## Authorized members

The caller's patient ids are what `PatientScopeManager.getPatientIdsFromScopeAsync` returns for the
request: the proxy patient `person.<personUuid>` and every Patient reached through `Person.link`. This
is the same set the query filter uses and is cached per request.

A member entry is kept when its `entity` is a Patient whose id is in that set. The id is read from
`entity._uuid`, falling back to `entity.reference`. A `Patient/<sourceId>` with a source assigning
authority resolves to `uuidv5(<sourceId>|<authority>)`, as in the query path. Every other entry is
dropped, including other patients, non-Patient members, and entries with no reference.

## Behavior

### Response
| Response Group | `member` | `quantity` |
|---|---|---|
| Has a `member` array | Only the caller's entries | Number of entries kept (only if `quantity` was present) |
| No `member` array (extended Group, ClickHouse header mode, `_elements` without `member`) | Absent, or streamed separately for an extended Group | Removed |

The filter runs on the per-request copy that is returned. The stored Group is never changed.

### Paths
| Path | Covered by |
|---|---|
| Read by id, search, streaming search, GraphQL v1/v2 Groups | Enrichment provider, context set in `searchById`, `searchBundle`, `searchStreaming` |
| Search with `_elements` | The provider is called in `ResourcePreparer`'s `_elements` branch, after element selection |
| `Patient/$everything`, `Person/$everything` | Provider, context set in `everythingHelper` |
| `$graph` | Provider, context set in `graphHelpers` |
| GraphQL `member` of an extended Group | `getMemberPageAsync` filters on `member.entity._uuid` in the caller's set |
| Read by id of an extended Group (roster streamed from `GroupMember_4_0_0`) | `getMemberCursorAsync` filters on `member.entity._uuid` in the caller's set |
| vread, `_history`, bulk `$export` | Already refused for patient scopes (403); unchanged |

### Search on `member`
For a patient-scoped Group search, every `member` parameter is limited to the caller's patients
before the query is built; `member=` and `member:not=` are restricted separately.
- `member=`: values that don't resolve to one of the caller's patients are dropped. The search
  matches nothing when none remain, or when repeated `member=` (AND) loses a value.
- `member:not=`: values that aren't the caller's are dropped, and the parameter is removed when none
  remain, so excluding another patient doesn't change the result.
- Chained (`member:Patient.identifier=`) or any other modifier: the search matches nothing.

A Patient sourceId with no source assigning authority (`Patient/<sourceId>`) is replaced by
`Patient/<uuid>` for each of the caller's own Patients with that sourceId, combined with OR, and is
dropped when none has it. The query then matches the caller's member entry by `_uuid`, never another
patient's entry with the same sourceId under a different authority. Under repeated `member=` (AND), a
sourceId that maps to more than one uuid makes the search match nothing. `SearchManager` reads the
caller's Patients by `_uuid` (projection `_uuid`, `_sourceId`) only when such a value is present.

A user token searches `member` as before.

### Validation error text
The reference-change OperationOutcome reads `Patient reference cannot be changed`, with no
reference values, for every caller. Severity `error` and code `invalid` don't change.

## Unchanged

- Which Groups a patient token finds (the existing patient filter), tenant access tags, and
  cross-tenant `Person.link` handling.

## Tests

- Unit: membership resolution (proxy, source-id plus authority, missing reference, non-Patient),
  `quantity` rules, provider on resources, bundle entries and `contained`, `_elements` branch,
  `member` search restriction, member-page query.
- Integration (`src/tests/integration/group/groupPatientScopeMemberAccess.test.js`): each path
  above for embedded and extended Groups. Also: linked Patients, another tenant's Patient, user tokens
  unchanged, stored document unchanged, `member=` for another patient, and the 400 error text.
