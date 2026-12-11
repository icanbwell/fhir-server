# Group under a patient-scoped token - Design

Decision record: `docs/adr/0008-filter-group-member-for-patient-scoped-tokens.md`.

## Problem

`Group` is patient-filterable on `member.entity.reference` (`src/fhir/patientFilterManager.js`), so
a token with a `patient/` scope finds only the Groups that list one of its patients. A Group that is
found came back with every `member` entry and the true `quantity`, exposing the other patients in the
Group and its size. The same token could also create, update, patch, merge and delete Groups it is a
member of, which changes other patients' membership.

## Who is affected

A request whose token has any `patient/` scope (`requestInfo.isUser === true`), including mixed
member tokens such as `patient/*.* user/*.* access/*.*`. User, system and admin tokens are unchanged.

## Behavior

### Reads
A patient-scoped caller gets each Group without `member` and without `quantity`. Everything else on
the Group is returned as stored. Which Groups it finds is unchanged.

| Path | Covered by |
|---|---|
| Read by id, search, streaming search, GraphQL v1/v2 Groups, `$graph` | `GroupMemberPatientScopeFilterEnrichmentProvider`, last in the enrichment chain, using `EnrichmentContext.requestInfo` |
| Search with `_elements` | The provider is called in `ResourcePreparer`'s `_elements` branch |
| A Group in another resource's `contained`, including on `Patient/$everything` and `Person/$everything` (which do not return Group itself) | The provider walks `contained` |
| Read by id of an extended Group | The roster is not streamed from `GroupMember_4_0_0` |
| GraphQL `member` of any Group | `resolveGroupMemberAsync` returns nothing without reading the roster |
| vread, `_history`, bulk `$export` | Already refused for patient scopes (403); unchanged |

The provider changes the per-request copy that is returned. The stored Group is never changed.

### Writes
A patient-scoped caller cannot write a Group. Create, update, patch, `$merge`, delete (by id or by
search) and `$graph` delete are refused with 403. In a `$merge` with several resources, each Group
entry fails with a forbidden outcome and the other entries are processed as usual.

| Check | Where |
|---|---|
| Scope check for the resource type, before anything is read or written | `ScopesValidator.isScopesValidAsync`: a non-read access on a type that `PatientFilterManager.canWriteResourceWithPatientScope` excludes fails with `Write not allowed for <type> using patient scope` |
| Per-resource patient-scope check | `PatientScopeManager.canWriteResourceAsync` returns false for the same types |

`PatientFilterManager` holds the set of patient-filterable types that a patient scope can read but
not write. Today it is `Group`.

## Unchanged

- Which Groups a patient token finds (the existing patient filter), `member` search, tenant access
  tags, and cross-tenant `Person.link` handling.
- A Group's `contained` resources and `text`, and resources `$graph` reaches by following
  `member.entity`, are returned as for any other resource.

## Tests

- Unit: the provider on resources, bundle entries and `contained`; the `_elements` branch; the
  extended read and GraphQL member page skipping the roster; the scope check and
  `canWriteResourceAsync` for Group and for a writable type.
- Integration (`src/tests/integration/group/groupPatientScopeMemberAccess.test.js`): each read path
  above for embedded and extended Groups, a Group in a List's `contained`, every write path refused,
  user tokens unchanged, the stored document unchanged, and vread/`_history` refused.
