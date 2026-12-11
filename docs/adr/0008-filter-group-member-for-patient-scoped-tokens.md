# Hide Group.member From, and Refuse Group Writes By, Patient-Scoped Tokens

## Status

Accepted

**Scope notes:**
- Covers what a token with a `patient/` scope receives from Group reads and which Group writes it
  can make. Design and path table: `docs/specs/group-member-patient-scope-filter.md`.
- Response and authorization only: no resource, profile, extension or stored structure changes.
- Changes a public response for patient tokens (`member`, `quantity`) and refuses writes they could
  make before.

## Context

`Group` is patient-filterable on `member.entity.reference`, so a patient token finds only Groups
that list one of its patients, but the Group came back with its whole roster and true `quantity`.
The roster has three shapes: inline `member[]`; extended Groups, whose members live in
`GroupMember_4_0_0` and are streamed on read or paged in GraphQL; and ClickHouse-tracked Groups,
where `GroupMemberEnrichmentProvider` replaces `member` with a count.

The same token could write a Group it is a member of. The patient-scope write check passes when any
member is the caller's patient, so the caller could add or remove other patients, create a Group
naming other patients, or delete a shared Group.

Two questions:
1. What a patient token sees of a Group's roster.
2. Which Group writes a patient token can make.

## Options considered

1. **Roster**
   - R1. Only the caller's own member entries, with `quantity` as their count.
   - R2. No `member` and no `quantity`.
2. **Writes**
   - W1. Keep the member-based write check and close each gap in the membership comparison.
   - W2. Refuse every Group write for a patient scope.

## Decision

**R2, W2.**

- **R2.** `GroupMemberPatientScopeFilterEnrichmentProvider`, last in the enrichment chain (after the
  ClickHouse count) and also called in `ResourcePreparer`'s `_elements` branch, removes `member` and
  `quantity` from every Group, including Groups in `contained`, when `EnrichmentContext.requestInfo`
  is patient-scoped. Extended Groups skip the roster stream on read, and `resolveGroupMemberAsync`
  returns nothing. No roster or patient-id lookup is made for a patient token. R1 still exposed the
  caller's membership details and needed a patient-id lookup per Group response.
- **W2.** `PatientFilterManager.canWriteResourceWithPatientScope` excludes `Group`.
  `ScopesValidator.isScopesValidAsync` refuses a non-read access on an excluded type for a patient
  scope, which every write path checks per resource type, and
  `PatientScopeManager.canWriteResourceAsync` refuses it per resource. A patient has no use for
  writing a shared roster, and W1 leaves every future write path to get the comparison right.
- No feature flag: the change only removes data from, and refuses writes by, patient tokens.

## Consequences

- A patient token sees which Groups it is in, but not who else is in them or how many members they
  have.
- Group writes need a user, system or admin token.
- A new response path that returns Group must set `requestInfo` on its enrichment context, or call
  the provider. A new write path must run the scope check. The integration suite checks each
  existing path.
- A Group's `contained` resources and `text`, and resources `$graph` reaches through
  `member.entity`, are not covered.
