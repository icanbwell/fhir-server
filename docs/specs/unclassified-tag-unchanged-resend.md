# Sensitivity labels on an unchanged write

## Intent

A client that sends the same document again must not create a new version. For a type tagged
`unclassified` on write, the body was given only `unclassified` by preSave before it was compared
with the stored document, while the stored copy kept the labels the classifier gave it. So every
unchanged write after classification looked changed: it wrote a version that replaced the
classifier's label with `unclassified`, and the classifier wrote another version after it.

`$merge` and `$import` were first fixed by comparing the body with its labels as sent. PUT and PATCH
kept the problem: a no-op PATCH, or a GET followed by a PUT of the document as read, still wrote a
version and dropped the label. This replaces that fix with one rule for every write path.

## Rule

For a type in `resourceTypesForUnclassifiedTagging` when the suppress header is not honoured, for
every caller, delegates included, and every write path that updates a stored document: PUT, PATCH,
`$merge` (with or without `smartMerge=false`), `$import`, and the GraphQL mutations, which write
through `$merge`.

- Sensitivity labels are not a difference. The stored copy is compared with the labels saving would
  give it, exactly one `unclassified`, the same as the body.
- Nothing else differs: no version is written and the stored labels are kept, whatever labels were
  sent.
- Anything else differs: the document is saved with only `unclassified`, as before.

With the suppress header honoured, labels are compared and saved as sent, so a change of only the
labels writes a version, as before. Untagged types do not change: a delegate's update keeps the
stored labels and no caller can add or remove `unclassified`. A create has no stored document and is
saved with only `unclassified`, as before. Delegated refusals do not change.

## Approaches

1. Compare the body with its labels as sent on every path (extend the `$merge` fix to PUT and
   PATCH). A labels-only write still writes a version with only `unclassified`. It keeps two
   mechanisms (an opt-in flag plus a separate "saving gives the stored document back" check), and
   each new path must remember to opt in.
2. Run the same label rule on the stored copy as on the body (chosen). Labels never decide whether
   a non-honoured write is a change. One rule, no flag, and it covers every caller of the merger.
3. Decide labels only in `AttachmentsStep` and leave them everywhere else. No builder changes, but
   every preSave caller outside the pipeline would stop setting labels unless it opted in, which
   could silently save documents without `unclassified`.

Approach 2 also closes a downgrade path: a labels-only write without the header can no longer
replace a classifier's label with `unclassified`.

## Design

- `ResourceMerger.applySavedSensitivityLabels` returns the stored document copy it is given as it
  is, unless the type is tagged and the suppress header is not honoured
  (`sensitivityLabelsReplacedOnSave`); then it replaces that copy's labels with
  `UnclassifiedSensitivityTagHandler.onlyUnclassified`, the static method the handler's preSave
  uses, so the two cannot drift.
- `updateSensitivityTags` changes nothing when the labels are replaced on save. The preSave that
  follows gives the update exactly one `unclassified` where its first label is; moving the tag there
  would only change its position, which an in-order comparison sees.
- `fastMergeResourceAsync` uses that copy as the stored document from the start, which covers
  `$merge`, `$import`, PUT and the data-layer callers. The merged or patched result is built from
  that copy, so the labels it saves are still exactly `unclassified` for every caller.
- `PatchBuilder` compares the patched document with that copy of the hydrated stored document. The
  PATCH writer saves the candidate, so the candidate's labels are unaffected.
- `item.stored`, the access checks, the delegated checks and the history copy of a deleted version
  keep the labels as stored: the copy exists only inside the comparison.
- Removed, since the rule makes them unneeded: the `compareSentSensitivityLabels` option and its
  `SmartMergeBuilder` caller, `savesAsStored` and its helpers, and the `leaveSensitivityTags` early
  return in `updateSensitivityTags`. `PreSaveOptions.forStoredCopy` stays for the access checks and
  the smart merge's preSave of the stored document.

Two edges that do not change: a resource stored with no sensitivity label keeps none until its
content changes, as an identical resend already did; and with PUT or `smartMerge=false`, or a
PATCH that replaces the whole `meta.security` array, the entries are compared in order, so a body
that leaves out the label, or moves it, matches only when the label sits where the stored one does.
A body sent as read, with the label where it is stored, always matches, wherever that is; so does
a PATCH that replaces the label entry in place.

## Cases

Header not honoured unless the row says otherwise.

| Stored | Sent | Result |
|---|---|---|
| `[HIVST]` | same content, `[HIVST]` or no labels (any path) | no version, stays `[HIVST]` |
| `[HIVST]` | a no-op PATCH | no version, stays `[HIVST]` |
| `[MAMMO]` | same content, `[HIVST]` | no version, stays `[MAMMO]` |
| `[]` | same content, `[HIVST]` or `[unclassified]` | no version, stays `[]` |
| `[HIVST]` | a field changed | version, `[unclassified]` |
| `[HIVST]` | same content, `[MAMMO]`, delegate | no version, stays `[HIVST]` |
| `[MAMMO]` | same content, `[HIVST]`, header honoured | version, `[HIVST]` |
| untagged type | anything | as before |

## Tests

- Integration, for each of PUT, PATCH, `$merge`, `$merge?smartMerge=false`, a GraphQL mutation,
  and delegated update, patch and merge: an unchanged write after classification and a labels-only
  write each write no version and keep the stored labels; a write with a changed field saves only
  `unclassified`. A delegated create saves only `unclassified`.
- Integration: a labels-only PUT, PATCH and `$merge` with the header honoured write a version with
  the sent labels.
- The rows that pinned the old rule (a labels-only write writing a version with only
  `unclassified`) change to the new result.
- Unit: the new `ResourceMerger` method for a tagged type, an untagged type and an honoured header,
  and that the result of a merge onto a classified stored document still carries only
  `unclassified`. The unit tests of the removed option go.
- `readme/unclassifiedDataTagging.md`, `readme/delegatedActorAccess.md` and
  `docs/specs/delegated-writes.md` describe the rule for every path.
