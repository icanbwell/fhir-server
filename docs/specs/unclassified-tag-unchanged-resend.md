# Unclassified label on an unchanged `$merge` / `$import` resend

## Intent

A client that sends the same document again must not create a new version. Today the incoming
document gets only `unclassified` from preSave before it is compared with the stored one, while
the stored copy keeps the labels the classifier gave it. An unchanged resend therefore always looks
changed: it writes a version with `unclassified`, and the classifier writes another one after it.

## Rule

Applies to `$merge` and `$import` (`SmartMergeBuilder`) for a type in
`resourceTypesForUnclassifiedTagging` when the suppress header is not honoured, for every caller,
delegates included.

- The body is compared with the stored document with its sensitivity labels as sent.
- They match: no version is written and the stored labels are kept.
- They differ: the document is saved with only `unclassified`, by the preSave `AttachmentsStep`
  runs on the candidate.
- Saving would give the stored document back (the stored labels are exactly `unclassified` and
  nothing else differs): no version is written. A change to only the top-level `date` counts as
  none here as in the main comparison (`MERGE_IGNORE_DATE_ONLY_CHANGE_RESOURCE_TYPES`), so a body
  that changes the date and its labels writes nothing either.
- Sent labels are matched with stored ones as `mergeArrays` matches any array item: by deepEqual,
  then by `id`. A label sent without the stored `id` is a difference.

PUT, honoured-header writes, untagged types, the other callers of `fastMergeResourceAsync`,
delegated refusals and the labels that are saved do not change.

## Approach

The two steps of the merger that change the body's labels, `updateSensitivityTags` and
`UnclassifiedSensitivityTagHandler`, both honour `PreSaveOptions.leaveSensitivityTags`. For a
caller whose labels are replaced on save, the merger runs them with that option, so the body is
compared with its labels as sent while every other preSave handler still prepares it. The labels
that are saved are still decided in one place, `UnclassifiedSensitivityTagHandler`, when
`AttachmentsStep` runs preSave on the candidate with the request's own options.

## Design

- `SmartMergeBuilder.sensitivityLabelsReplacedOnSave` returns whether the type is tagged and the
  suppress header is not honoured, and passes it to `fastMergeResourceAsync` as
  `compareSentSensitivityLabels`.
- `ResourceMerger.updateSensitivityTags` returns without changing anything when
  `preSaveOptions.leaveSensitivityTags` is true, as it does when `suppressUnclassifiedTag` is.
- With `compareSentSensitivityLabels`, `fastMergeResourceAsync` uses
  `PreSaveOptions.forStoredCopy(requestInfo)` instead of `PreSaveOptions.fromRequestInfo` for its
  preSave runs and `overWriteNonWritableFields`. This covers delegates too: the swap of a
  delegate's labels for the stored ones is skipped.
- The end check writes nothing when there is no patch, or when the labels were compared as sent, no
  base64 leaf changed and `savesAsStored` holds. `savesAsStored` is a `ResourceMerger` method that
  runs `compareObjects` on the serialized copies the main comparison uses, without their
  sensitivity labels and with the same `ignoreDateOnlyChange`, so the date-only rule applies to it
  too. The raw documents are not used: `compareObjects` sees each of their Date values (such as a
  stored `meta.lastUpdated`) as changed.
- Nothing else sets `leaveSensitivityTags` on `overWriteNonWritableFields`, so the early return
  changes no other flow.

Change from the current branch: `sentTags`, `restoreSentSensitivityTags` and `sensitivityKeyOf` are
removed.

## Cases

Same content, no header, unless the row says otherwise.

| Stored | Sent | Result |
|---|---|---|
| `[]` | `[]` | no version, stays `[]` |
| `[]` | `[]`, a field changed | version, `[unclassified]` |
| `[]` | `[HIVST]` | version, `[unclassified]` |
| `[HIVST]` with `id` | `[HIVST]` without `id` | version, `[unclassified]` |
| `[unclassified]` | `{id:'<id>-delete'}` | no version (`savesAsStored`) |
| `[unclassified]` | `[HIVST]` | no version (`savesAsStored`) |
| `[unclassified]`, a date-only type | `[HIVST]` and a new `date` | no version (`savesAsStored`) |
| `[unclassified]`, a date-only type | a new `date` and a new `title` | version, `[unclassified]` |
| `[HIVST]` | `[MAMMO]`, delegate | version, `[unclassified]` |
| any | anything, header honoured | labels saved as sent, as today |

## Tests

- Unit: `updateSensitivityTags` leaves the labels as sent with `leaveSensitivityTags`, for a default
  and a delegated caller; `fastMergeResourceAsync` with `compareSentSensitivityLabels` returns an
  update for a body that only adds a label and none for an identical body, for both callers. The
  `restoreSentSensitivityTags` tests are removed with the method.
- Unit: `fastMergeResourceAsync`, comparing labels as sent onto a Composition stored with only
  `unclassified` and a Date `meta.lastUpdated`: only a new date, or a new date and a label, returns no update; a new date and a new title, or a new date
  and a label for a type whose date changes count, return one.
- Integration (`unclassifiedTagOnUpdate`): rows for a label sent without the stored `id` and for a
  delegate's label-only resend, both writing a version with `unclassified`; a Composition stored with
  only `unclassified` resent with only a new date, or a new date and a label, writes no version and
  keeps the stored date,
  and one with a new date and a new title writes a version.
- `delegated-writes.md` and `readme/unclassifiedDataTagging.md` describe the rule above.
