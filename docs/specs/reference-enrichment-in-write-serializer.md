# Reference enrichment in the write serializer

> The preSave chain this document describes was later replaced by the root step of the write
> serializer (`docs/specs/write-serializer-presave-unification.md`).

## Why

Every write walks the whole resource to add `_uuid`, `_sourceId` and `_sourceAssigningAuthority` to
each reference. The walk is `ReferenceGlobalIdHandler` in the preSave chain, and the chain runs
several times for one write on the write pipeline:

- the access check before the build (step 7), on the incoming body
- `resourceMerger.fastMergeResourceAsync`, twice on the body
- `smartMergeBuilder`, on the stored doc
- `patchBuilder`, on the patched doc
- the attachments step, on the built doc
- `FastDatabaseBulkInserter.insertOneAsync`, `replaceOneAsync` and `mergeOneAsync`, when the write is queued

The write serializer already visits every field of the body once (`BuildDocumentStep`) and knows
which objects are `Reference`s from the schema. Enriching references there makes the serializer the
only place that walks for references. The handler leaves the preSave chain, so the repeated preSave
passes stop walking the document for references.

## Goals

- References get the same `_uuid`, `_sourceId` and `_sourceAssigningAuthority` as today, computed
  during `FhirResourceWriteSerializer` serialization.
- `ReferenceGlobalIdHandler` is removed from `PreSaveManager`'s chain and deleted. No write path
  walks the document for references except the serializer.
- Stored documents are unchanged, except the one fix below.

## Non-goals

- Skipping or caching the other preSave handlers (date, source id, access, owner, source assigning
  authority, uuid, Group invariants). They stay in the chain and run as today.
- The read-side enrichment providers (`globalIdEnrichmentProvider`,
  `hashedReferencesEnrichmentProvider`, `proxyPatientReferenceEnrichmentProvider`), which enrich
  responses.
- Changing `enrichMemberReferences` (`src/utils/referenceEnricher.js`) or the Group member code.

## Anti-goals

- A reference left un-enriched on any path that reaches the bulk inserter.
- A change to which error a caller sees, or at which stage, for the same bad input.
- Enriching a response or any non-write path.

## Constraints

- Tenancy: `_sourceAssigningAuthority` of a reference comes from the resource's own
  `_sourceAssigningAuthority`, or from the `id|authority` part of the reference, or from the
  reference's own `_sourceAssigningAuthority` when it has one. Same rules as the handler. A
  resource with no source assigning authority still fails with
  `sourceAssigningAuthority is null for <resourceType>/<id>`.
- PHI: no resource content goes in logs, fixtures or test names. Tests use synthetic ids.
- No public contract changes: no API, GraphQL or event schema changes.
- The serializer is synchronous, so the enrichment is a synchronous function. The handler's
  `updateReferenceAsync` awaits nothing.
- `src/fhir/writeSerializers/` is generated. The override for `Reference` comes from the generator,
  not from editing the generated file.
- The pipeline's step order is fixed in `docs/specs/unified-write-pipeline.md`, "Step order". This
  change adds a step there.

## Approaches

1. **The serializer owns reference enrichment; the handler is deleted (chosen).** One walk per
   write. Every caller that hands a doc to the bulk inserter serializes with enrichment first.
   Largest surface, cleanest end state.
2. **Enrich in the serializer on the pipeline only; keep the handler for everyone else, with the
   bulk inserter skipping it for pipeline docs.** Smaller, but the skip needs a per-document signal.
   `PreSaveOptions` is per request, and one request also writes Group members and audit events that
   still need the handler. A per-document marker is the dedupe design this change is not about.
3. **Serialize only at the build, as today.** Step 7 runs before the build and its patient-scope
   check reads the enriched reference `_uuid`. With enrichment only at the build, step 7 would run
   without it or keep its own walk, so nothing is saved.

## Design

### Enrichment function

A synchronous function in `src/utils/referenceEnricher.js` next to `enrichMemberReferences`,
taking the `Reference` object and the resource's source assigning authority, and doing exactly what
`ReferenceGlobalIdHandler.updateReferenceAsync` does:

- no `reference` string: unchanged
- `Type/id`, bare `id`, a UUID id, and `id|authority` are handled as today
- a reference that already has `_sourceAssigningAuthority` keeps it unless the id has `|authority`
- sets `_uuid`, `_sourceId` (both prefixed with `Type/` when the reference has a type) and
  `_sourceAssigningAuthority`
- removes extensions whose url is the uuid, sourceId or sourceAssigningAuthority system, and deletes
  `extension` when none is left

### Serializer

- The caller chooses what the serializer adds with `context.enrich`, a list of the names in
  `src/fhir/writeEnrichments.js` (`references`, `codingIds`). With no list the serializer adds the
  coding ids and nothing else, so the read, export and history callers of `serialize` are
  unchanged. A caller that is writing a resource passes every enrichment
  (`ALL_WRITE_ENRICHMENTS`). A caller that needs only the references of a document that is not
  being written yet passes `[WRITE_ENRICHMENT.REFERENCES]`, so nothing else in the document
  changes. Another enrichment that moves into the serializer later is one more name in that list.
- `serialize` and `serializeByResourceType`, for a resource with the references enrichment on, read the resource's
  `_sourceAssigningAuthority`, assert it is set, and put it in the context for the descendants. The
  context is already copied to every level, `contained` and Bundle entries included.
- `ReferenceSerializer.writeSerialize` runs the base serialization, then, when the references enrichment is on, calls
  the enrichment function with the context's authority. The `Reference` override comes from the
  generator (`generatorScripts/serializers/`, the `custom_serializers` templates; the builder
  confirms which generator emits `src/fhir/writeSerializers/`).
- Only objects the schema types as `Reference` are enriched.

### The one behaviour fix

`Immunization.education[].reference` is a URI string, not a `Reference`, but the handler's generic
walk treats each `education` entry as one and stores `_uuid`, `_sourceId` and
`_sourceAssigningAuthority` made from the URL. The serializer does not enrich it, so those fields
stop being written. A stored `education` entry that has them loses them at its next write, because
the serializer drops fields its map does not list. Announce it under "Changes to announce" in the
pipeline spec. Nothing reads those fields on `education`.

### Pipeline

- A new step, **Serialize**, between step 6 ("Validate new resource") and step 7 ("Access before
  build"): `item.incoming` becomes its write-serialized form with every enrichment on. It goes
  after step 6 because the enrichment asserts a missing source assigning authority, and the meta
  check in step 6 has to produce its per-resource error first. Steps 5 and 6 keep seeing the raw
  body.
- An item with a UUID id has no `_sourceAssigningAuthority` until the preSave chain runs, so the
  step first runs the owner and source assigning authority handlers, in the preSave chain's order,
  on a body that has none. They read `meta.security` only; no walk.
- Step 7 finds the allowed items by object identity (`allowedResources.has(item.incoming)`). The
  serializer edits the object in place, and the step assigns the result back to `item.incoming`.
- An error the step throws is recorded at the `BUILD` failure stage under `itemErrorsFailItem`, and
  rejects otherwise, as `BuildDocumentStep` did, so no responder changes.
- `BuildDocumentStep` stops serializing `item.incoming`. PATCH and the admin profiles turn the new
  step off: PATCH has no body, and the admin builders build their own documents.
- **Update candidates are serialized again after the build.** The merge and the patch apply only
  the FHIR fields of the body to the stored document, so a reference they add has no `_uuid` and
  one they change keeps the old one. `BuildDocumentStep` therefore write-serializes the candidate
  of any build that leaves `writeMode` `'update'` with a candidate, with every enrichment on.
  This covers smart merge, replace, PATCH and the admin builders. An insert is serialized once, and
  a no-op writes nothing. `PatchWriter` no longer serializes the candidate.
- **Two builders need the references of a document before the build ends**, and serialize it with
  only the references enrichment, so nothing else in the document changes and the diff against the
  stored document stays what the patch or the body changed:
  - `PatchBuilder` serializes the patched document after the schema check (the serializer drops a
    field FHIR does not define, which the check has to see) and before the Group member merge,
    which matches entries by the reference's `_uuid`, so a reference the patch changed has the
    `_uuid` of its new value.
  - `SmartMergeBuilder` serializes the stored document before the merge, so a stored reference
    that carries only the legacy extensions, or no `_uuid`, equals the same reference in the
    enriched body and the merge does not append it again.
- **Admin** builders serialize the documents they build with every enrichment. The new-Person
  path keeps its order: serialize without enrichment, run the meta check (its 400 comes first),
  then give the Person its authority from the owner and authority handlers and serialize again
  with enrichment.

### Other callers of the bulk inserter

`auditLogger` (two sites) and `mongoGroupMemberRepository` (the GroupMember row) serialize with
every enrichment: they serialize, then queue the document. The others do not need it:
- `adminResourceWriter`: its callers write stored Persons while removing links, so every reference
  is already enriched. A caller that adds references through it must serialize with
  every enrichment.
- `databaseExportManager` (ExportStatus), `import.js` (the Task) and `resourceValidator` (the
  profile StructureDefinition): their documents carry no references.
- `mongoBulkWriteExecutor` replays documents that were enriched upstream.
Callers of the preSave chain that only need `_uuid` (`base64DataManager`, the export status
resource) are unchanged.

### Stored documents

`smartMergeBuilder` runs preSave on the stored doc, which used to also enrich any stored reference
that lacks the fields. Documents written by the bulk inserter have them, but a document written
before the fields existed, or inserted directly, can have a reference with only the legacy
extensions and no `_uuid`. Merged as it is, such a reference differs from the enriched body's and
the merge would append the body's again. So `smartMergeBuilder` serializes the stored document with
only the references enrichment before the merge (see "Pipeline"). An update's candidate is then
serialized with every enrichment after the build.

## Testing

- Parameterized unit test of the enrichment function: bare id, `Type/id`, UUID id, `id|authority`,
  a reference with its own `_sourceAssigningAuthority`, a reference with the three extension urls,
  no `reference` string.
- Serializer unit tests with the references enrichment on and off, and with each combination of the enrichments: a reference in a backbone element, in
  an array, in an extension `valueReference`; a resource with no source assigning authority fails
  with the handler's message; `Immunization.education` is not enriched.
- Equivalence run before the handler is deleted, not committed: for every resource fixture under
  `src/tests`, compare the old handler's output with the serializer's; the only expected difference
  is `Immunization.education`.
- Integration tests for POST, PUT, PATCH (a patch that adds a reference), `$merge`, `$import`, the
  admin writes, an audit write and a Group member write: stored references carry the three fields,
  and existing expected-output fixtures do not change except those with `Immunization.education`.
- Tenant isolation: a reference written by a resource of one owner gets that owner's source
  assigning authority, and `id|authority` still overrides it.
- Existing tests for `ReferenceGlobalIdHandler` move to the enrichment function.

## Left to the builder

- The exact name and file of the generator hook for the `Reference` override.
- Whether the new step lives in its own class or in `BuildDocumentStep`'s file.
- Which profiles turn the new step off.
- The final list of serialize-then-write callers.
