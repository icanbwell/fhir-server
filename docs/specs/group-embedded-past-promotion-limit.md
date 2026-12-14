# Groups with members missing `entity.reference` stay embedded past the promotion limit

## Behavior

With `ENABLE_EXTENDED_GROUP` on, a Group whose `member[]` is over `GROUP_MEMBER_PROMOTION_LIMIT`
stays embedded when at least one of its members has no `entity.reference`, up to
`GROUP_NON_PROMOTABLE_MEMBER_LIMIT` members (default 50,000). PATCH, POST, PUT and `$merge` write
`member[]` inline: nothing is promoted, nothing is written to `GroupMember_4_0_0`, and no write is
rejected for exceeding `GROUP_MEMBER_PROMOTION_LIMIT`.

A write that would leave such a Group with more than `GROUP_NON_PROMOTABLE_MEMBER_LIMIT` members is
rejected with `too-costly` on POST, PUT, `$merge` and PATCH. Nothing is stored, and the rejection is
logged once (see Rejection log). The cap has no room
past the promotion limit when it is at or below it. A Group already stored over the cap can only be
changed by a write that brings it to the cap or under.

The members are counted on the document the limit is checked on: the patched Group for PATCH, the
request body for POST and PUT, the merged result for `$merge`.

A Group where every member has `entity.reference` is promoted on PATCH and rejected with
`too-costly` on POST, PUT and `$merge` at the limit, as before; the cap does not apply to it.
Extended Groups, ClickHouse-tracked Groups, Groups at or under the limit and servers with
`ENABLE_EXTENDED_GROUP` off are unchanged.

A member has no reference when `!member.entity?.reference`, the test `promoteGroup` applied.

## Skip log

Each write that keeps such a Group embedded logs once at info level:

```
Group kept embedded past the promotion limit
{ groupId, operation, memberCount, membersWithoutReference }
```

`operation` is the write profile name: `create` (POST), `update` (PUT), `merge` (`$merge`), `patch`,
or the name of another write profile such as `import`. `groupId` is the Group's `id`; a POST has
one before the pipeline starts. `memberCount` is the count in the document the limit is checked
on. The log holds ids and counts only, never member content. The message is stable so a log query
can group on `groupId`. A PUT logs during validation, before its write is built, so a PUT that then
fails a precondition such as `If-Match`, or changes nothing, still logs.

## Rejection log

Each write rejected for exceeding `GROUP_NON_PROMOTABLE_MEMBER_LIMIT` logs once at info level:

```
Group rejected over the non-promotable member limit
{ groupId, operation, memberCount, membersWithoutReference, limit }
```

`limit` is the value of `GROUP_NON_PROMOTABLE_MEMBER_LIMIT`; the other fields are as in the skip log,
and the line holds ids and counts only. The existing `Write check failed for resource` line already
records that a Group write failed with `too-costly`, with its id and operation, but it is written the
same way for a rejection at the promotion limit and for the other `too-costly` rejections, so it does
not say the cap was the reason or give the counts. `$validate` passes no `operation`, so
it reports `too-costly` and logs nothing. Like the skip log it is written during validation, so a
request that would also fail a later check still logs it. A Group over `GROUP_MEMBER_PROMOTION_LIMIT`
whose members all have a reference is rejected as before and logs nothing here.

## Design

`src/utils/groupPromotion.js`

- `getGroupLimitDecision({ doc, configManager, limit, requestInfo, currentResource })` returns
  `{ overLimit, membersWithoutReference }`. It applies the existing checks in their existing order
  (non-Group or flag off, already extended, ClickHouse-tracked, count at or under `limit`), each
  returning `{ overLimit: false, membersWithoutReference: 0 }`. For a Group over the limit it then
  counts members without `entity.reference`: any returns `{ overLimit: false, membersWithoutReference: n }`,
  none returns `{ overLimit: true, membersWithoutReference: 0 }`. The count scan runs only on a
  Group already over the limit.
- `isGroupOverLimit` returns `getGroupLimitDecision(...).overLimit`. Signature unchanged, so the
  single decision point for PATCH and for POST, PUT and `$merge` stays one function.
- `promoteExistingGroupIfNeeded` (PATCH) promotes when `overLimit`. When
  `membersWithoutReference > 0` it logs the skip with `operation: 'patch'` and returns `undefined`.
- `getGroupMemberLimitError` takes an optional `operation`. It runs the decision for every method.
  When `membersWithoutReference > 0` and `member.length` is over
  `configManager.groupNonPromotableMemberLimit` it returns a `too-costly` error whose guidance names
  `entity.reference` instead of PATCH; this covers PATCH too, because the validator sees the patched
  Group before `promoteExistingGroupIfNeeded` runs. PATCH otherwise returns `undefined`, and logs the
  skip itself in `promoteExistingGroupIfNeeded`. For POST, PUT and `$merge` it returns the
  `too-costly` error when `overLimit`; when `membersWithoutReference > 0` and `operation` is set it
  logs the skip, then returns `undefined`.

`src/utils/configManager.js`

- `groupNonPromotableMemberLimit` reads `GROUP_NON_PROMOTABLE_MEMBER_LIMIT` (default 50,000).
- `promoteGroup` no longer checks for a member without `entity.reference`: only Groups whose
  members all have one reach it. Its `logError` and `RethrownError` stay for roster-write failures
  and no longer carry member JSON.

`src/operations/common/resourceValidator.js`

- `validateResourceAsync` takes an optional `operation` and passes it to `getGroupMemberLimitError`.
  `$validate` and `$graph` pass none: a Group with a member missing `entity.reference` passes the
  limit check there and nothing is logged.

`src/operations/writePipeline/steps/validateResultStep.js`, `validateAgainstStoredStep.js`

- Both pass `profile.name` as `operation`. A PUT of an existing Group validates the body once, in
  `validateAgainstStored`; its `validateResult` runs the meta check only. Every write therefore
  reaches the limit check once per item.

## Tests

Unit, `src/tests/unit/utils/groupPromotion.test.js`

- `getGroupLimitDecision`, parameterized: a member without reference over the limit, all members
  referenced over the limit, and the unchanged exits (under limit, extended, ClickHouse-tracked,
  flag off, non-Group).
- `promoteExistingGroupIfNeeded` with a member without reference: no repository call, `doc.member`
  intact, no `_extended`, one skip log with `operation: 'patch'` and no member content. This
  replaces the test that expected a `required` rejection.
- `getGroupMemberLimitError`: no error and one log with an `operation`; no error and no log
  without one; `too-costly` when every member has a reference.
- `getGroupMemberLimitError` with a member without reference over `groupNonPromotableMemberLimit`:
  `too-costly` for a write, a PATCH and a call without `operation`; no skip log; one rejection log
  with `{ groupId, operation, memberCount, membersWithoutReference, limit }` for a write and a
  PATCH, none without `operation`; guidance names `entity.reference`; no error and no rejection
  log at exactly the cap; no cap for a fully referenced Group, an extended Group or
  `ENABLE_EXTENDED_GROUP` off.

Integration, `src/tests/integration/group/group_promotion.test.js`

- A PATCH over the limit with a member without reference returns 200, keeps `member[]` inline, has
  no extended tag and writes no `GroupMember_4_0_0` row. This replaces "a member missing
  entity.reference rejects the whole PATCH".
- POST, PUT and `$merge` of an over-limit Group with such a member succeed and store it embedded;
  each logs once.
- A PATCH that removes the last member without reference from a Group kept embedded promotes it.
- `$validate` of an over-limit Group with such a member passes and logs nothing.
- With `GROUP_NON_PROMOTABLE_MEMBER_LIMIT` at 5: POST at the cap is stored and logs once; POST,
  PUT-update, `$merge`-update (counted on the merged result) and PATCH over the cap return
  `too-costly`, leave the Group unchanged and each log one rejection (`create`, `update`, `merge`,
  `patch`, `limit: 5`); a PATCH that brings a Group back to the cap is accepted; a fully
  referenced Group over the cap is rejected at the promotion limit; `$validate` over the cap
  reports `too-costly` and logs neither a skip nor a rejection.
- Existing `too-costly` and promotion tests for fully referenced Groups stay as they are.

## Docs

`readme/extendedGroups.md`: the `GROUP_MEMBER_PROMOTION_LIMIT` rows and the promotion section state
that a Group with a member missing `entity.reference` stays embedded past the limit, up to
`GROUP_NON_PROMOTABLE_MEMBER_LIMIT`, and what is logged; the settings table lists the new setting.

## Verification

Against a local stack (`make up`), with `GROUP_MEMBER_PROMOTION_LIMIT` set low and an over-limit
Group that has a member identified only by `entity.identifier`: PATCH returns 200 and POST, PUT and
`$merge` succeed, each with one skip log. On `main` the same PATCH returns 400 `required` and POST,
PUT and `$merge` return `too-costly`.
