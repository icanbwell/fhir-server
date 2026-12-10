# Group.member under a patient-scoped token - Design

Decision record: `docs/adr/0008-filter-group-member-for-patient-scoped-tokens.md`.
Implementation steps: `docs/plans/group-member-patient-scope-filter.md`.

## Problem

`Group` is patient-filterable on `member.entity.reference` (`src/fhir/patientFilterManager.js`), so
a token with a `patient/` scope finds only the Groups that list one of its patients. Nothing narrows
a Group that is found: the response carries every `member` entry and the true `quantity`, which
exposes the other patients in the Group and its size.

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
authority resolves to `uuidv5(<sourceId>|<authority>)`, as in the patient filter. Every other entry is
dropped, including other patients, non-Patient members, and entries with no reference.

## Behavior

### Response
| Response Group | `member` | `quantity` |
|---|---|---|
| Has a `member` array | Only the caller's entries | Number of entries kept (only if `quantity` was present) |
| No `member` array (extended Group, ClickHouse header mode) | Absent, or streamed separately for an extended Group | Removed |

The filter runs on the per-request copy that is returned. The stored Group is never changed.

### Paths
| Path | Covered by |
|---|---|
| Read by id, search, streaming search, GraphQL v1/v2 Groups | Enrichment provider, context set in `searchById`, `searchBundle`, `searchStreaming` |
| Search with `_elements` | The provider is called in `ResourcePreparer`'s `_elements` branch on the whole Group, before element selection, so `quantity` is the caller's count even when `member` isn't selected |
| `Patient/$everything`, `Person/$everything` | Provider, context set in `everythingHelper` |
| `$graph` | Provider, context set in `graphHelpers` |
| GraphQL `member` of an extended Group | `getMemberPageAsync` filters on `member.entity._uuid` in the caller's set |
| Read by id of an extended Group (roster streamed from `GroupMember_4_0_0`) | `getMemberCursorAsync` filters on `member.entity._uuid` in the caller's set |
| vread, `_history`, bulk `$export` | Already refused for patient scopes (403); unchanged |

## Unchanged

- Which Groups a patient token finds (the existing patient filter), `member` search, tenant access
  tags, and cross-tenant `Person.link` handling.

## Tests

- Unit: membership resolution (proxy, source-id plus authority, missing reference, non-Patient),
  `quantity` rules, provider on resources, bundle entries and `contained`, `_elements` branch,
  member-page and member-cursor queries.
- Integration (`src/tests/integration/group/groupPatientScopeMemberAccess.test.js`): each path
  above for embedded and extended Groups. Also: linked Patients, another tenant's Patient, user tokens
  unchanged, stored document unchanged, and vread/`_history` refused.
