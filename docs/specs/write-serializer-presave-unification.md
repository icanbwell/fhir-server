# Dates and preSave handlers in the write serializer

## Why

Write latency on large resources is dominated by passes over the whole document that repeat the
same work:

- `DateColumnHandler` runs in every `PreSaveManager.preSaveAsync` call. For a large resource it is
  nearly the whole cost of the chain: a full walk that builds a path string for every leaf, runs a
  regex replace on it and tests it with `/instant/i`. A `$merge` update runs about 8 of these walks
  (5 string to `Date` on the stored doc, the body and the candidate, 3 `Date` to string), PATCH
  about 7 and POST about 4.
- Most whole-document `deepcopy` calls on the write path exist only to undo that conversion.
  `fast-json-patch` `compare` cannot diff `Date` objects (it recurses into them and emits a garbage
  patch) and the ajv schema expects strings, so every diff and every schema check copies the
  document, turns its `Date`s back into strings and strips `_` fields. A `$merge` update makes
  about 5 such copies, PUT 6 and PATCH 8.
- The preSave chain is called from about 25 places, several times per document, and one of them
  (`scopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes`) rewrites `item.stored` in
  place while it looks like a read-only check.

We accept more memory per request in exchange for lower latency.

The date rule itself is also wrong. `isColumnDateTimeType` picks fields by path, not by FHIR type:

| Field | Today | By FHIR type |
|---|---|---|
| `instantiatesCanonical`, `instantiatesUri`, `instantiates` (and `Contract.instantiatesCanonical.reference`) | match `/instant/i`; a value that `new Date()` can parse is stored as a `Date` (`"PlanDefinition/1"` becomes a 2001 date, `"urn:oid:1.2.3"` a 2003 date) and read back as a timestamp. A list holding such a value fails the schema check, so a create is rejected with "should be string" | strings, untouched |
| `Substance.instance.expiry` (`dateTime`) | stored as a `Date`, so `"2021-05"` reads back as `"2021-05-01T00:00:00.000Z"`, and the `expiry` search (a string query) never matches it | string, untouched |
| `Signature.when` outside Bundle and Provenance (Contract, VerificationResult, ...) | not converted | `Date` |
| `instant` fields and `meta.lastUpdated` of a `contained` resource | not converted (the rule uses the root resource type and the root path) | `Date` |

## Goals

- Until the bulk inserter flushes, the write path holds one form of every document: FHIR JSON,
  with every date as a string, except `meta.lastUpdated`, which stays a `Date` as today. The
  flush turns the date fields into `Date`s in place, so everything after the flush sees the
  documents exactly as it does today.
- The write serializer is the only place that changes a document before it is saved. It applies
  the date rule and does what the preSave handlers do today. `PreSaveManager`, `PreSaveHandler`
  and every handler class are deleted.
- The `Date`-to-string passes, and every `deepcopy` that exists only to feed them, are removed.
- A flag picks the date rule: today's path rule (the default) or the field-type rule. With the
  flag off, the documents saved and the responses returned are the same as today, except for the
  changes listed under "Changes to announce".

## Non-goals

- Fixing documents already saved with a wrong `Date` (the `instantiates*` values cannot be
  recovered: the original string is gone, from history too).
- Removing copies and passes that are not tied to dates or preSave: the duplicate schema check of
  PUT (`validateAgainstStored`), the history entry's second write-serialize
  (`fastDatabaseBulkInserter.js:512`), the double serialize of the PATCH candidate
  (`patchBuilder.js:262` and `buildDocumentStep.js:63`), and the copy for
  `removeOwnerTagIfDisplayFieldMissing` (`resourceMerger.js:589`). They are listed under
  "Follow-ups".
- Changing the read path. Search and read keep returning documents from Mongo as they are;
  `Date`s become strings when Express serializes the response, as today.
- Changing which fields search treats as `instant` (`src/searchParameters`).

## Anti-goals

- A document reaching Mongo with a string where the active rule wants a `Date`, or the reverse.
- A change to `_access`, `_sourceAssigningAuthority`, `_uuid`, `_sourceId`, the owner or source
  assigning authority tags, or the sensitivity labels that a write produces. These drive tenant
  isolation and access filtering.
- A change to which error, at which stage, a caller gets for the same bad input, other than the
  Group invariant changes listed under "Group invariant".
- Two copies of a document that both get edited and must be kept in sync.

## Constraints

- Tenancy: `_access` comes from the `access` tags, `_sourceAssigningAuthority` from the source
  assigning authority tags with the owner tags as fallback, and `_uuid` from the id and that
  authority, with the same rules and the same order as today. `review.md` applies to the whole
  change (writes, access columns).
- PHI: no resource content in logs, fixtures or test names.
- No public contract changes: API responses, GraphQL, Kafka events and history rows keep their
  shape and their date strings.
- `src/fhir/writeSerializers/` is generated by `generatorScripts/serializers/`. Typed date fields
  and the root-resource step come from the generator and its `custom_serializers` templates, never
  from editing generated files.
- The serializer is synchronous. Every handler being moved awaits nothing today.
- The step order in `docs/specs/unified-write-pipeline.md`, "Step order", is updated in the same
  change.

## Approaches

1. **Strings in memory until the flush (chosen).** Stored docs become strings once when they are
   loaded for a write, the serializer normalizes incoming date strings, and the bulk inserter's
   flush turns them into `Date`s in place, with the same `writeSerialize`. Every diff, schema check
   and no-op test then works on one form, so the `Date`-to-string passes and the copies they need
   go away. Consumers after the flush are unchanged; the ones before it must accept strings.
2. **`Date`s in memory, with string-to-`Date` moved into the serializer.** This is the ticket as
   written. It is smaller, and a typed walk is cheaper than today's path strings, but every
   `Date`-to-string pass and the copies behind it stay, and they account for most of the copies.
3. **Two copies per write item (JSON and Mongo form), built in one pass.** Every later edit (the
   merge, the patch, attachments, `_access` and `_uuid`) would have to change both copies. This is
   the sync bug the anti-goals rule out. Approach 1 gets the same benefit from one copy.

A separate function that builds the Mongo copy (a `toStorage` next to `writeSerialize`) was
considered and rejected (user decision): only dates have a separate Mongo form, so a direction flag
in the `writeSerialize` context does the job without a new function.

For the preSave handlers: moving only the date handler and deduplicating the other handlers' calls
was considered. It was rejected (user decision) in favour of one place that prepares a document for
saving: the write serializer.

For the rollout: a full switch between the old and the new path was rejected (user decision). The
new path ships for everyone; the flag picks only the date rule.

## Design

### The flag

`DATE_FIELDS_FROM_FIELD_TYPES`, read through a `configManager` getter, defaults to off.

- Off: **path rule**, the fields `isColumnDateTimeType` selects today, except `instantiates*`: a
  short list of paths from the root per root resource type, the root `meta.lastUpdated`, and every
  property whose name ends in "Instant" (`effectiveInstant`, `valueInstant`), at any depth.
- On: **field-type rule**, every field whose FHIR type is `instant`, in every type and in every
  resource, including `contained` resources, Bundle entry resources and `Meta.lastUpdated`.
  `date` and `dateTime` stay strings.

`instantiatesCanonical`, `instantiatesUri` and `instantiates` are saved as sent with either rule
(user decision). Keeping today's conversion with the flag off would make things worse than today:
with the body already in string form, the schema check no longer sees a `Date` in a list, so a
create that is rejected today would be accepted and saved with a wrong date.

**Turn the flag on only when every pod runs this version.** The previous version cannot patch or
smart-merge a document whose `Date`s the field-type rule stored in a field its own rule does not
select. Pods of this version can, with the flag on or off.

### `meta.lastUpdated` stays a `Date`

The root `meta.lastUpdated` is the one exception to strings in memory: it stays a `Date` from
the moment a builder sets it, as today (`insertBuilder.js:38`, `resourceMerger.fastUpdateMeta`,
`smartMergeBuilder.js:184`, the concurrency replay all keep `new Date(...)`), and a stored
document keeps its `Date` when it is loaded. `overWriteNonWritableFields` (`resourceMerger.js:248`)
copies the stored value onto the body before the comparison, but the two sides of the diff are
deep-copied separately, so they hold two equal but distinct `Date` objects, and `fast-json-patch`
reports two distinct `Date`s as a change (a garbage patch). The diff therefore ignores every
operation under the root `/meta/lastUpdated` (`resourceMerger.compareObjects`). That is safe: the
stored value is copied onto the body, and the server sets a new value after the comparison, so a
client can never change it through the diff. Operations on a `contained` resource's
`meta.lastUpdated` and on the root `meta.versionId` are kept. The schema check already deletes
`meta.lastUpdated` first (`resourceValidator.js:440`, `patchBuilder.js:291`). If the copy, the
filter or the delete stops happening, this exception breaks; the tests under "Testing" pin them.

### Dates in `writeSerialize`

The date rule runs inside `writeSerialize`, driven by the `DATES` enrichment and a direction in the
serializer context (for example `context.dateForm`, the builder picks the name):

- **`string`**, at the Serialize step and when a stored document is loaded for a write: every
  selected field that holds a string `new Date()` can parse becomes
  `new Date(value).toISOString()`, so the body compares equal to the stored value, and every
  selected field that holds a `Date` becomes `date.toISOString()`; any other value is left as it
  is. With either rule, a stored document loaded for a write has every `Date`, in any field, turned
  into an ISO string, so a `Date` the other rule stored does not fail the schema check. Loading never parses a string into a date, so a value saved as a string under one
  rule stays a string when loaded under the other.
- **`date`**, at the flush: every selected field that holds a parseable string becomes a `Date`,
  in place.

The root `meta.lastUpdated` stays a `Date` in the `string` direction (see above). In the `date`
direction it is converted to a `Date` when it is a string.

With the field-type rule, the generator gives every `instant`-typed property a serializer entry
that reads the direction. No date rule adds a walk of its own; what the typed entries do not
cover also runs inside the serializer's walk:

- **Stored document, either rule.** A `Date` left in a field the rule does not select (stored by
  the other rule or an older one) is turned into an ISO string as the walk passes that property.
- **Path rule.** The listed paths are followed directly from the root before the walk, and the walk
  converts each property named after an instant. This code (`src/fhir/dates/pathDateRule.js`) is
  deleted once the flag has been on everywhere.

A write therefore runs one serializer walk more than before this change, the flush of the main
document, and none of the separate date walks. History documents are not walked at the flush: a
history document copies a resource that was already converted when it was written, or, for a
DELETE, the stored document.

### Where the forms change

| Point | Today | New |
|---|---|---|
| Stored doc loaded for a write (`databaseBulkLoader.js:118`, `accessFilteredFinder.js:86`, `anyTenantFinder.js:50`, the supplied stored doc of `$import` Task writes, the document `fastDatabaseUpdateManager` reloads for its concurrency replay) | `Date` form | serialized as today, in the `string` direction |
| Incoming body, Serialize step | string form, turned into `Date`s by later preSaves | `string` direction in the same pass: canonical strings |
| Candidate | mixed, made all `Date` by the attachments-step and bulk-inserter preSaves | string form, `meta.lastUpdated` a `Date` |
| Flush: `FastDatabaseBulkInserter.executeAsync`, before the operations go to the executors | none (the preSave ran when the write was queued) | `writeSerialize` in the `date` direction, in place, on the resource document of each operation. The queued writes, the same-request merges (`:590/:622`, which run between queue and flush and so still see strings) and the audit logger (`auditLogger.js:460`, which flushes through `executeAsync`) all pass through it. Access log operations (`isAccessLogOperation`) are not FHIR resources and are skipped |
| Direct writes in `fastDatabaseUpdateManager.js` (`insertOne` `:111`, `replaceOne` `:132` and `:244`: ExportStatus, the profile cache, the concurrency replay) | preSave in the update manager | `writeSerialize` in the `date` direction, in place, before the write |
| Response, Kafka history, change events, post-save handlers, ClickHouse | read the `Date`-form doc after the flush | unchanged: they still run after the flush |

Only consumers that run before the flush and read a date field other than `meta.lastUpdated` must
accept a string. The builder finds them by searching the pipeline steps, the builders and the
merger for `instanceof Date`, `getTime(` and `toISOString(`.

The flush call is a full `writeSerialize`, so it also removes fields its map does not list. The
candidate was already serialized at Build, and the internal fields (`_uuid`, `_access`,
`_sourceId`, `_sourceAssigningAuthority`, `_file_id`, `_blobMeta`) are in the maps, so this
changes nothing as long as no step adds an unmapped field between Build and the flush. The builder
confirms that, for the attachments step in particular.

### Removed passes and copies

With both sides of every comparison in string form:

- `resourceMerger.fastMergeResourceAsync`: the two reverse passes (`:614-617`); the no-op
  `deepEqual` (`:562`) compares string forms.
- `patchBuilder.js`: the reverse passes at `:288-290` and `:322-326`; the two copies of `resource`
  at `:286` and `:325` become one.
- `resourceValidator.js:436-438`: the reverse pass. `validateResultStep.js:112/145` and
  `validateAgainstStoredStep.js:80` still copy, because normalize mutates, but no longer convert.
- `smartMergeBuilder.js:110-111`: the `lastUpdated` ISO conversion, which is overwritten anyway.
- `graphql/resolvers/custom/patient.js:1439-1441` and `careTeam.js:106-108`: the reverse passes,
  once the documents they get are loaded in string form (the builder confirms the load path they
  use).
- The `deepcopy` in `fastDatabaseUpdateManager.js:236`, which exists to preSave a copy.

The copies that remain are needed for other reasons: `resourceMerger.js:567` (the GridFS/base64
transforms mutate the working copy), `:652-653` (`applyPatch` mutates its target),
`bulkPreloadLoader.js:52`, the delegated-only copies, and the response copies.

### Serializer

The serializer gets the preSave handlers' work as a **root step**: it runs once, on the resource
`serialize` or `serializeByResourceType` is called with, before the walk, and never on a
`contained` resource or a Bundle entry (the handlers never ran on those). In the chain's order
(`createContainer.js:363`):

1. `_sourceId` and removal of the sourceId identifier (`SourceIdColumnHandler`)
2. `_access` (`AccessColumnHandler`)
3. owner tag (`OwnerColumnHandler`)
4. source assigning authority tag and `_sourceAssigningAuthority`
   (`SourceAssigningAuthorityColumnHandler`)
5. `_uuid` and removal of the uuid identifier (`UuidColumnHandler`); it asserts
   `sourceAssigningAuthority is null for <type>/<id>` as today
6. sensitivity labels (`UnclassifiedSensitivityTagHandler`). The chain set them before `_uuid`;
   neither reads the other

The reference enrichment already reads `_sourceAssigningAuthority` at the start of `serialize`, so
it comes after step 4. That is why `SerializeStep.deriveSourceAssigningAuthorityAsync` runs the
owner and source assigning authority handlers by hand today. That code becomes the root step; its
fallback to the stored document's authority for a body with no tags stays in the step.

Each part is a named enrichment in `src/fhir/writeEnrichments.js`, next to `references` and
`codingIds`, so a caller asks for exactly what it needs: for example `ROOT_COLUMNS` (steps 1 to 5),
`SENSITIVITY_LABELS` (step 6) and `DATES` (see "Dates in `writeSerialize`").
`ALL_WRITE_ENRICHMENTS` keeps meaning everything, with dates in the `string` direction. The flush
asks for `DATES` alone, in the `date` direction.

There is no fallback that prepares a document a caller forgot to prepare: the bulk inserter assumes
its input was serialized. Two places change a document after it was serialized and run the root
step again, as a direct call that does not walk the document. `fastMergeResourceAsync` copies stored
tags onto the body and then compares, so it runs it on the body in between. A merge that happens
after Build (two entries for one resource in a request, a replay after a version conflict) runs it
on the merged document, with the reference enrichment, so `_access` always follows the saved access
tags and the internal fields of a reference follow the reference. Every writer outside the
pipeline serializes with every enrichment itself, before it merges or queues the document (see "Callers"). The request options the handlers read today (`suppressUnclassifiedTag`,
`replaceSensitivityTags`, `leaveSensitivityTags`) go in the serializer context, built from
`requestInfo` by today's `PreSaveOptions` logic, renamed `SensitivityLabelOptions`. A caller that must leave
the labels alone does not ask for `SENSITIVITY_LABELS`, so `leaveSensitivityTags` is dropped. The coding id config (`preSaveCodingIdUpdateResources`) and
`resourceTypesForUnclassifiedTagging` are read from `BaseSerializer.configManager`, which the
serializers already hold.

The handler code moves into functions in `src/fhir/rootStep/`: `internalColumns.js` (the columns, the
owner and authority tags, and `_uuid`), `sensitivityLabels.js` (the labels and the request options
that decide them), and `rootStep.js`, which calls the parts a caller asks for. The handler classes,
`PreSaveHandler`, `PreSaveManager` and its container registration are deleted, along with every
`preSaveManager` constructor parameter.


### Callers

Every current preSave caller, and what replaces it:

| Caller | Today | New |
|---|---|---|
| `scopesValidator.js:511` (access and patient-scope checks on stored docs, linked docs, the body, the candidate) | full chain, in place, on what it is given | nothing: it reads `meta.security` and `_uuid`, which stored docs have and the body has after Identify. It stops mutating its input |
| `writePipeline` Serialize step (`serializeStep.js:49-50`) | owner and SAA handlers, then serialize | serialize with every enrichment |
| `smartMergeBuilder.js:132`, `resourceMerger.js:544/555`, `patchBuilder.js:244`, `attachmentsStep.js:127`, `fastDatabaseBulkInserter.js:320/434/564`, `fastDatabaseUpdateManager.js:106/130/153/236` | full chain | removed: the body is serialized at Serialize, the candidate at `buildDocumentStep.js:63`, and the flush converts the dates |
| `sourceIdentityResolver.js:42-43`, `urlIdentityResolver.js:108-109`, `bulkImport/handler.js:988-989` | SAA and uuid handlers | the root-step functions for those two parts |
| `importBatchWriter.js:154`, `adminBuilder.js:226-227/338-339` | owner (and SAA) handlers | the root-step functions |
| `delegatedWriteFilterGate.js:74` (on a copy) | full chain | serialize the copy with the parts the gate reads |
| `auditLogger.js:292/423` | chain, then serialize | serialize only (it already serializes with every enrichment) |
| `exportManager.js:128` | chain | serialize with every enrichment |
| `adminExportManager.js:220-242` (ExportStatus, relied on the preSave inside `fastMergeResourceAsync`) | chain, inside the merge | serialize with every enrichment before the merge |
| `databaseExportManager.js:83/117`, `resourceValidator.js:741` (profile cache), via `fastDatabaseUpdateManager` | chain, inside the update manager | serialize with every enrichment before calling the update manager; the update manager converts the dates before its write |
| `accessLogger.js:366` | none today | unchanged; the flush skips access log operations |
| `base64DataManager.js:162` (needs `_uuid` to build a key) | chain | the root-step functions for the owner tag, the authority and the uuid, in that order |
| `createAccessIndexFieldRunner.js:79-112` (admin backfill) | individual handlers | the matching root-step functions |
| `mongoGroupMemberRepository.js` (GroupMember rows) | chain, inside the bulk inserter | serialize with references, coding ids and dates, then the root step for the columns and tags GroupMember has today |
| `databaseUpdateFactory.js` | passes the manager on | parameter removed |

### Stored documents are not re-derived

Today the scope check's hidden preSave adds missing `_access` entries, owner and source assigning
authority tags, and so on, to a stored document before it is compared with the body. That is why
an unchanged resend of a document saved under older rules writes no new version. The new path does
not do this (user decision): a stored document is only serialized, in the `string` direction, when it
is loaded. A legacy document that lacks something the root step now adds to the body is written on
its next resend, even with the same data, and so gets the missing fields. See "Changes to
announce".

### Group invariant

`GroupInvariantHandler` (grp-1: a Group with `actual` not true has no members) only throws a 400. It
is a validation, so it leaves the serializer: Validate result checks the built document
(`src/operations/common/groupInvariant.js`) and fails only that item, with an `OperationOutcome` that
names the rule. Two writes are built after that step and check the document themselves: two entries of
one request that are merged into one queued write, and a write retried after a version conflict.

It no longer runs on the stored document (today the scope check's hidden preSave runs it there), so
a stored Group that already breaks grp-1 can be written again, and a write that fixes it succeeds.

### Pipeline steps

`docs/specs/unified-write-pipeline.md`, "Step order", is updated:

- 6b Serialize: "write-serialize each body with every enrichment: the root step, the references
  and the dates".
- 7 Access before build: no longer changes the stored doc or the body.
- 5 Find existing: the stored doc is loaded in string form (dates other than `meta.lastUpdated`).
- 8 Build: the candidate is serialized once more as today; it stays in string form.
- 9 Validate result: also checks the Group invariant.
- 12 Write: the flush serializes each document in the `date` direction, in place, before the
  operations go to Mongo, history and ClickHouse.

## Changes to announce

With the flag **off**:

- **Unchanged resends of legacy documents write a version.** A stored document missing an owner
  tag or a source assigning authority tag is written on a resend with the same data, gets a new
  version, and is brought up to date. Today such a resend writes nothing. A document that lacks only
  an internal column (`_access`, `_sourceId`, `_sourceAssigningAuthority`) or differs only in its
  sensitivity labels still writes nothing, because the comparison ignores both; the column is added
  by the next write that changes something.
- **A stored Group that breaks grp-1 can be fixed or deleted.** Today every write to it, and a DELETE,
  is refused, because the scope check runs the invariant on the stored document. Now only the
  document to save is checked, so sending such a Group again unchanged writes nothing and is no error.
- **A `$merge` that creates a Group that breaks grp-1 fails only that entry.** Today the whole request is
  a 400 and nothing is written. POST, PUT and PATCH still answer 400 with the same message.
- **A `$merge` that sends members without `actual` for a stored Group with `actual: true` is accepted.**
  Today that entry is refused, because the body alone is checked.
- **The issue of a `$merge` or `$import` entry refused for grp-1 has the code `invalid` and names
  `Group.actual` and `Group.member`.** Today it has the code `exception`
  and names the Group, and for an update in `$import` its text holds the whole Group.
- **`_access` follows the access tags when one `$merge` names a resource by its id in one entry and
  by its uuid in another.** Entries with the same id are combined before the write and are not
  affected. Today the access tag that only the second entry sends is saved without its `_access`
  code. If the merge
  of the two gives a Group that breaks grp-1, that entry now fails with the grp-1 message; today the
  Group is saved.
- **When those two entries change a reference, its internal fields follow it.** Today the stored
  `_uuid` and `_sourceId` can still name the first entry's Patient, and an added reference has none.
- **An unchanged PUT of a document that still stores a sourceId or uuid `identifier` writes one new
  version without it.** An unchanged `$merge` writes nothing.
- **DELETE removes the document that was asked for when its tags no longer give its `_uuid`.** Today
  the access check recomputes the `_uuid` of such a document from its tags, so the DELETE removes
  another document with the recomputed `_uuid`, or nothing, and still reports one deleted.
- **An access check no longer changes the document it checks.** The history row of a DELETE holds the
  document as it was stored. A DELETE leaves out a document stored without a `_uuid`, as today, but
  no longer writes a history row or audit entry for it. A document with a source
  id whose tags give no source assigning authority is still refused by the check, as today.
- **ExportStatus updates and cached remote profiles are saved with enriched references.**
- **A PATCH or PUT that changes only `meta.lastUpdated` writes no version.** `meta.lastUpdated` is
  not writable and the diff ignores it (see "`meta.lastUpdated` stays a `Date`"). Today such a
  request writes a new version.
- **A PATCH `test` operation on a date field the path rule selects compares against the canonical
  ISO string.** The patch is checked against the stored document in its string form. Today it was
  compared against the stored `Date` and failed.
- **`instantiatesCanonical`, `instantiatesUri`, `instantiates` and everything in
  `Contract.instantiatesCanonical` are saved as sent.** Today a value `new Date()` can parse is
  saved as a `Date`, and a create with such a value in a list is rejected.
- **A PATCH that puts a partial date in an `instant` field is rejected with a 400.** For example
  `"2021-01-01"` in `Observation.issued`: the schema check now sees the value as sent. Today the
  value is completed to midnight UTC and saved. POST, PUT and `$merge` already reject it.
- Whatever the builder finds where a consumer read a `Date` from the in-memory document and its
  output would change, each listed with today's and the new value. The goal is none.

- **The flush cleans up documents that were not serialized before.** The flush runs the write
  serializer, which drops unknown fields, nulls and empty arrays. Documents from the write pipeline
  were already cleaned; one that reaches the flush another way (for example an AuditEvent from the
  audit logger) was stored as given before.

With the flag **on**, in addition:

- `Substance.instance.expiry` is saved as sent (for example `"2021-05"`), and the `expiry` search
  matches newly written documents.
- `Signature.when` in every resource, the `instant` fields and `meta.lastUpdated` of `contained`
  resources, and every other `instant` field the path rule missed, are saved as `Date`s. Responses show the canonical ISO form
  (`2020-01-01T00:00:00.000Z`) for them, as they already do for the other `instant` fields.
- **Documents saved under the old rule are not rewritten cleanly.** A document already saved with a
  `Date` in a field the new rule keeps as a string (an `instantiates*` value,
  `Substance.instance.expiry`) is written as an ISO string only when a write changes it. With a
  smart `$merge`, an array item holding such a value does not equal the item sent, so the sent item
  is appended as a second item instead of replacing it (for example a second
  `Substance.instance`). A legacy string in a field that is now `instant` stays a string until a
  real change rewrites the document.
- **Turning the flag back off has the mirror effect.** A `Date` saved under the field-type rule in a
  field the path rule does not select (for example `Signature.when`) is loaded as an ISO string: a
  PATCH or a `$merge` that changes something else is accepted and saves it as that string. A smart
  `$merge` that sends the array item again in another form (`2020-01-01T00:00:00Z`) appends it as a
  second item.

## Testing

- Unit, per rule: `writeSerialize` in both date directions against a table of fields and values
  (valid, partial, invalid, already a `Date`, arrays, `contained`, Bundle entries, extensions, a
  legacy `Date` in a field neither rule selects, root `meta.lastUpdated` left alone), including
  every row of the table under "Why". For the path rule, a parameterized test showing it selects
  exactly what `DateColumnHandler` selects today, except `instantiates*`, on the existing preSave
  fixtures, before the handler is deleted.
- Unit, root step: each moved handler keeps its tests, now against its function; one test for the
  order (SAA before uuid; owner before SAA).
- Integration, flag off: the existing write, merge, patch, import, admin, history and GraphQL
  mutation tests pass unchanged. New: an unchanged resend of a stored document that lacks the
  owner and SAA tags writes a new version with them.
- Integration, flag on: one test per row of the table under "Why", asserting the stored Mongo
  value type and the response value.
- Integration, flag on: `DocumentReference.date` is stored as a `Date`, and
  `DocumentReference?date=ge2020-01-01` finds it.
- Integration, switching the flag: a document whose date fields both rules treat the same way is
  resent unchanged under the other rule and writes nothing. A document with a field the rules
  treat differently (for example `Substance.instance.expiry` saved as a `Date`) is written once by
  a PUT or a `$merge` with `smartMerge=false`, in the new rule's form, and an unchanged resend
  after that writes nothing. A smart `$merge` of that Substance pins today's behaviour: the sent
  instance is appended as a second item. A document saved with the flag on is patched and
  smart-merged with the flag off.
- Integration, with either flag: `instantiates*` values are stored as sent, and a PATCH with a
  partial date in an `instant` field gets a 400 and changes nothing.
- Integration, the `meta.lastUpdated` exception: an unchanged PUT, `$merge` and PATCH resend with
  the same instant at another offset writes nothing, and a body that sends its own
  `meta.lastUpdated` with a real change still saves the server's value as a `Date`.
- Unit, the diff: two equal but distinct `Date`s in the root `meta.lastUpdated` give no operation;
  a change to a `contained` resource's `meta.lastUpdated` or to `meta.versionId` is kept.
- Integration, consumers: `$validate` by id of a stored Observation whose instants are `Date`s
  passes; the GraphQL `updateGeneralPractitioner` mutation sends a date-string copy to `$merge`
  and returns the patient unchanged; a `$merge` retried after a version conflict hands the
  post-save step and the store a document with `Date`s.
- Performance: the realistic-size write benchmark (about 2MB, size sweep, fresh process per run),
  before and after, for POST, PUT, PATCH and `$merge`, reporting latency and heap.

## Observability

No new failure modes that need metrics. The existing write spans keep their names; the removed
steps disappear from traces. The benchmark results go in the PR.

## Delivery

Two PRs, each releasable on its own:

1. **Dates in the write serializer.** The flag, the date direction in `writeSerialize`, the path
   rule (`pathDateRule.js`) and the generated field-type rule (one shared
   generator macro, so the custom DocumentReference templates get the same `instant` entries); loaded stored
   docs and the body in the `string` direction, the flush and the update manager's direct writes in
   the `date` direction; `DateColumnHandler` out of the chain; the reverse passes and their copies
   removed; consumers before the flush updated.
2. **Serializer root step.** The other handlers move into the serializer, the Group invariant
   moves to Validate result, every caller in the table above changes, and `PreSaveManager` is deleted.

## Follow-ups

- The copies and passes listed under "Non-goals".

## Left to the builder

- Where the root-step functions and the date-rule implementations live, and their names.
- How the generator marks `instant` properties, and the name of the date direction in the context.
- The full list of consumers before the flush that read a date field, and each change.
