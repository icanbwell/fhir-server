# Cheaper document copies on the write path

## Why

Most of the CPU time of a large write now goes to copying whole documents. Each copy is made with
the `deepcopy` package, which works out the type of every value and remembers every object it has
seen. FHIR documents need neither.

Copies of the whole document per write, for an Observation:

| | POST | `$merge` update | PUT | PATCH | Unchanged `$merge` |
|---|---|---|---|---|---|
| Copies | 3 | 5 | 6 | 9 | 0 |

One of the nine in a PATCH is hidden: `validate` of `fast-json-patch` copies the document it is given.

Median request time before and after this change (plain Node, outside Jest, two runs at 2 MB and one
at 10 MB):

| | POST | `$merge` update | PUT | PATCH | Unchanged `$merge` |
|---|---|---|---|---|---|
| 2 MB, before | 260 ms | 415 ms | 453 ms | 519 ms | 113 ms |
| 2 MB, after | 162 ms | 245 ms | 245 ms | 219 ms | 112 ms |
| 10 MB, before | 1288 ms | 1962 ms | 2090 ms | 2412 ms | 469 ms |
| 10 MB, after | 778 ms | 1121 ms | 1137 ms | 1031 ms | 474 ms |

A write of 3 KB takes the same time as before. On a document with 10,000 components `copyDocument`
takes 3.1 ms and `deepcopy` 27.6 ms.

## Goals

- Copying a document on the write path costs a small part of what it costs today.
- PATCH no longer copies the document inside `fast-json-patch`.
- The history entry of a create or an update is not serialized a second time.
- Saved documents, history entries, change events, responses and error messages stay the same.

## Non-goals

- Removing the second schema check of PUT and PATCH. The two checks catch different errors, see
  "What stays".
- Removing `deepcopy` from the project. Search, `$everything`, export, summary, async job, GraphQL
  and admin code keep it.
- Making an unchanged `$merge` faster. It makes no copy of the whole document.

## Anti-goals

- Two documents that share an object after a copy, so that changing one changes the other.
- A history entry that differs from the one saved today.

## Constraints

- Tenancy: `_access`, `_sourceAssigningAuthority`, `_uuid`, the owner and access tags and the
  sensitivity labels are copied as they are. No access check changes. The change touches writes, so
  `review.md` applies.
- PHI: benchmarks and tests use synthetic documents only.
- No new dependency, no public contract change and no flag: the results are the same as before.

## Approaches

1. **One small copy function, plus the PATCH and history changes (chosen).** Gives nearly all of
   the gain and leaves every document protected as it is today.
2. **Only the copy function.** The smallest change. Leaves about 5% of a 2 MB write behind in the
   history serialize, and about 5% of a PATCH in the hidden copy.
3. **Remove the copies one by one.** Each copy protects a document that is changed or used again
   later, so each removal is a risk, and with the new function each copy costs only 3 to 6 ms at
   2 MB.

`structuredClone` was measured too: 11.8 ms on the same document.

## Design

### `copyDocument`

A new file, `src/utils/copyDocument.js`, exports `copyDocument(value)`, which returns a deep copy:

| Value | Result |
|---|---|
| Primitive, `null`, `undefined` | The value |
| Array | A new array with each item copied |
| `Date` | A new `Date` with the same time, also when it is invalid or comes from another realm |
| Instance of a BSON class, for example an `ObjectId` | The same object: these are not changed after they are made. A plain object with a `_bsontype` key, which a request body can hold, is copied like any other |
| Plain object | A new object with its own enumerable string keys copied, in the same order. A key with the value `undefined` is kept |
| Anything else, for example a `Buffer` | What `deepcopy` returns |

Plain objects and dates are recognised without `instanceof`, so objects made in another realm, as
Jest does, are copied correctly.

It differs from `deepcopy` in these cases:

| Case | `deepcopy` | `copyDocument` |
|---|---|---|
| `ObjectId` | Turned into a plain object | Stays an `ObjectId` |
| One object used in two places | One shared object in the copy | Two separate copies |
| A key named `__proto__` in the JSON | Sets the prototype of the copy | Kept as an ordinary key |
| An object that contains itself | Copied | Throws a `RangeError` |
| Symbol keys | Copied | Not copied |
| Empty array slots | Stay empty | Become `undefined` |

A document parsed from JSON or read from Mongo cannot have any of the last three. The only symbol key
in the code marks CodeSystem properties while GraphQL reads them, and never reaches a write.

### Where it is used

It replaces `deepcopy` in these files, all on the write path:

- `src/operations/common/`: `resourceMerger.js`, `groupMemberDedupe.js`
- `src/utils/mergeHelper.js`
- `src/operations/writePipeline/steps/`: `validateAgainstStoredStep.js`, `validateResultStep.js`,
  `build/patchBuilder.js`, `build/adminBuilder.js`, `load/bulkPreloadLoader.js`,
  `access/delegatedWriteFilterGate.js`
- `src/operations/writePipeline/operations/`: `create/responder.js`,
  `singleResource/singleResourceDocument.js`
- `src/operations/patch/strategies/`: `groupMemberPatchStrategy.js`, `embeddedMemberRemoveByEntity.js`
- `src/operations/remove/removeHelper.js`
- `src/dataLayer/`: `fastDatabaseUpdateManager.js`, `base64DataManager.js`
- `src/createContainer.js`: `cloneResource`, the copy made for the history entry

Before each replacement, the builder checks whether the code after it relies on one of the
differences above, in particular an `_id` or an object that is shared inside the document.

### PATCH: one copy less

`PatchBuilder.applyPatchAsync` makes a normalized copy of the stored document only to check that the
patch can be applied, and `validate` copies it again before it tries the patch. The check applies the
patch to our own copy instead, with the validation of `fast-json-patch` turned on, and treats a
`JsonPatchError` as `validate` does today. Any other error is still thrown. The patch itself is
copied first, because applying it can put its values into the document.

`validate` copies through JSON, which turns `meta.lastUpdated` into a string. The check does the same
on its copy, so a `test` operation on that field gives the same answer as today. The error text, which
includes the document, stays the same.

This saves about 9 to 12 ms of a 2 MB PATCH.

### History: serialize once

`FastDatabaseBulkInserter.insertOneHistoryAsync` serializes the whole history entry. For a create or an
update the resource in it was already serialized just before it was saved, also when the write was
retried after a version conflict. A second pass changes one thing only: it drops the `_id` that Mongo
may have added.

- `insertOneHistoryAsync` serializes the entry around the resource (`id` and `request`), and no longer
  the resource. It expects a resource that is ready to be stored, and removes its `_id`.
- `RemoveHelper.deleteManyAsync` serializes its copy of the stored document before it calls
  `insertOneHistoryAsync`, because a stored document has not been through the serializer in that
  request. The history entry of a DELETE stays the same.

The copy for the history entry stays. The entry is saved after the request has gone on using the live
document, and it is the audit record of the change.

This saves about 11 to 12 ms of a 2 MB write.

## What stays

- **Both schema checks of PUT and PATCH.** The first one sees the document before it is normalized and
  rejects a field FHIR does not define, which normalizing would drop. The second one sees the document
  as it will be saved. An Observation with `code: {}` passes the first check; the serializer removes
  the empty `code`, and only the second check finds that it is missing.
- **The two serializer passes of PATCH.** The first one gives changed references their internal fields
  and is needed before the members of a Group are merged. It costs about 7 ms at 2 MB.
- **The copy `$merge` makes before it drops an owner tag.** Without it, both sides of the comparison
  would share objects. It now costs about 3 ms.
- **The copies of the stored document and of the response.** The originals are used again afterwards.

## Testing

- Unit tests for `copyDocument`: one parameterized test for each table above, that a change to the copy
  never reaches the original, and that the copy equals what `deepcopy` gives for FHIR documents of
  different types.
- PATCH: a parameterized test that valid patches, a missing path, a failing `test`, a malformed operation
  and a `test` on `meta.lastUpdated` give the same status and message as before. The stored document and
  the patch are not changed by the check.
- History: integration tests that the entry of a create, an update, a write retried after a version
  conflict and a DELETE is the same as before and has no `_id` in its resource, for a type with
  base64 data in cloud storage too.
- Before and after, across the write operations and for many resource types: the same saved documents,
  history entries, change events and responses.
- Before and after benchmark at 2 MB and 10 MB, outside Jest, one fresh process per run. POST, PUT, PATCH
  and a `$merge` update use less CPU, and an unchanged `$merge` does not use more.

## Left to the builder

- The names of the helpers inside `copyDocument.js`.
- Whether the PATCH check is a method of `PatchBuilder` or a small function next to it.
