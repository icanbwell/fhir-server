# Filter Group.member for Patient-Scoped Tokens

## Status

Accepted

**Scope notes:**
- Covers what a token with a `patient/` scope receives from Group reads, and how it may search
  Group by `member`. Design and behavior table: `docs/specs/group-member-patient-scope-filter.md`.
- Response-only: no resource, profile, extension or stored structure changes.
- Changes a public response for patient tokens (`member`, `quantity`). It can only remove data from
  a response.

## Context

`Group` is patient-filterable on `member.entity.reference`, so a patient token finds only Groups
that list one of its patients, but the Group comes back with its whole roster and true `quantity`.
The roster has three shapes: inline `member[]`; extended Groups, whose members live in
`GroupMember_4_0_0` and reach GraphQL through `resolveGroupMemberAsync`; and ClickHouse-tracked
Groups, where `GroupMemberEnrichmentProvider` replaces `member` with a count. Response paths that
return Group are read, search (with and without `_elements`), streaming search, `$everything`,
`$graph`, and GraphQL v1/v2. vread, `_history` and bulk `$export` already refuse patient scopes.

Three questions:
1. Where the roster is narrowed.
2. What `quantity` says to a patient token.
3. Whether `member=` search may name other patients.

## Options considered

1. **Where**
   - A. An enrichment provider after fetch, plus a filter in the extended member-page query.
   - B. A Mongo projection or aggregation `$filter` on `member`.
   - C. The REST response writer.
2. **`quantity`**
   - Q1. The count of member entries returned.
   - Q2. Always omitted for patient tokens.
   - Q3. The stored value.
3. **`member=` search**
   - S1. Only the caller's own patient ids match.
   - S2. Unchanged.

## Decision

**A, Q1, S1.**

- **A.** The new `GroupMemberPatientScopeFilterEnrichmentProvider` is the last enrichment provider,
  so it runs after the ClickHouse count. It is also called in `ResourcePreparer`'s `_elements`
  branch, which skips the enrichment manager. It narrows the per-request copy using
  `EnrichmentContext.patientScopeIds`, which every Group-returning operation sets from
  `PatientScopeManager.getPatientScopeIdsForRequestAsync`: the same per-request id set the query
  filter uses. Extended Groups are filtered in `MongoGroupMemberRepository.getMemberPageAsync` and
  `getMemberCursorAsync` on `member.entity._uuid`, because their members never pass through
  enrichment. B is rejected because
  `$elemMatch` projection returns only the first match, and an aggregation would change the find
  path every operation shares. C is rejected because GraphQL does not use the REST writer.
- **Q1.** `quantity` equals the number of entries kept, and is removed when the response has no
  `member` array. `member` and `quantity` then always agree. Q3 reveals the group size.
- **S1.** In `SearchManager.constructQueryAsync`, a patient-scoped Group search drops `member`
  values outside the caller's set, and matches nothing when none remain or the parameter is
  chained. Under S2 a patient could find out who shares a Group with them.
- The reference-change validation error stops listing stored references, which closes the last
  read of the roster through a refused write.
- No feature flag: the change only removes data from patient-token responses.

## Consequences

- A patient token sees its own entries only, on every path that returns a Group.
- `quantity` for a patient token is the size of its own view, not the group size.
- A new response path that returns Group must set `patientScopeIds` on its enrichment context, or
  call the provider. The integration suite checks each existing path.
