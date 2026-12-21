# Plan: Migrating DocumentReference attachments from GridFS

## Goal

Move every DocumentReference attachment that still lives in GridFS (`_file_id`) to the shape the
write path of `Base64DataManager` produces: inline `data` at or below
`BASE64_FIELD_DATA_THRESHOLD_KB`, an object in the bucket with a `_blobMeta` sidecar above it. It
covers live documents and history, on all three attachment paths (`content[].attachment`,
`extension[].valueAttachment`, `modifierExtension[].valueAttachment`). Once nothing points at
GridFS any more, GridFS can be retired.

## Constraints

- GridFS is not touched: no file or chunk is deleted. Removing them is a later step, after the
  migration is verified in every environment.
- `versionId` is not changed. The storage of the data changes, not the resource, so there is no
  new version and no new history entry.
- No new dependency or datastore: the live and history buckets already serve Binary and the new
  DocumentReference write path.
- Minimal diff: only new files (runner, script, tests); `Base64DataManager` and the shared
  command-line parser are unchanged.
- Admin script: it walks all tenants, so there is no access filter. No key is built from anything
  but the document's own `_uuid`, so one tenant's attachment never lands under another's key.
- Logs carry `_id`, `_uuid`, `_file_id`, sizes and hashes only, never attachment data or resource
  fields.

## How it works

`migrateDocumentReferenceGridFsAttachments.js` and
`MigrateDocumentReferenceGridFsAttachmentsRunner` follow `migrateBinaryDataToCloudStorage.js`:
sorted by `_id`, batches, bounded concurrency, a Mongo session refreshed during long runs.

- Two separate passes, live first and then history (`--collection live|history|both`). A pass
  selects the documents that have a `_file_id` on any of the three paths. The history pass also
  selects versions in the old format, where the resource is stored at the top level without the
  `resource` wrapper. The history pass uses the
  history connection when `RESOURCE_HISTORY_MONGO_URL` is set and the main connection otherwise, as the
  server does.
- For each attachment the size is read from `fs.files.length`, which equals the byte length of the
  base64 string `Base64DataManager` measures, so the threshold is decided before anything is
  downloaded. The file is read whatever `metadata.active` says (older versions' files are already
  inactive). The downloaded size must equal `fs.files.length`, otherwise the document is reported as
  failed.
- Above the threshold: the object goes to the bucket and the attachment gets
  `_blobMeta { hash, rawSize, lastUpdated }`. Live key `DocumentReference_4_0_0/{uuid}/{hash}/{ms}`
  with `ms` from `meta.lastUpdated`; history key `DocumentReference_4_0_0_History/{uuid}/{hash}`.
  At or below: `data` is written inline. In both cases `_file_id` is removed.
- One `updateOne` per document covers all its attachments, so a document is migrated completely or
  not at all. A live document is updated only if `meta.versionId` is still the one that was read; a
  history document only if each migrated path still holds the `_file_id` that was read.
- Upload uses `If-None-Match`. An object already at the key is accepted when its bytes have the same
  hash (a history key is shared by every version with the same bytes, a live key by an interrupted
  earlier run); other bytes are never overwritten and the document is skipped.
- A version conflict deletes the live object this attempt uploaded, unless the stored document
  references it (another run may have reused the key and written it), reads the document again and
  tries again, up to 3 times. A write that fails after it was sent keeps the live object: the write
  may have been applied and a read after the error can be stale, and an unused object is harmless (a
  rerun reuses it). A history object is never deleted by a failed attempt: other versions of the same
  resource may already use it.
- Before writing, the size of the document with its inline attachments is estimated. A document that
  would pass 16 MB is not written and is counted as `too-large`.

The key functions are a copy of the rules of `Base64DataManager` (the key is stored data: a read
finds an object only under exactly this string). `endToEnd.test.js` reads the migrated documents
through the real manager, so a difference between the copy and the manager fails the test.

## What is skipped

- An attachment without `_file_id`: nothing to do. This is what makes a second run safe.
- An attachment whose `_file_id` is empty (`null`, `''`, `false`; the read path of the server does not treat it as a
  pointer either): nothing to move. The empty key is removed, together with the pointers of the document or alone, and
  counted as `empty _file_id removed`. A document that is left as it is (mixed attachment, missing GridFS
  file, key collision, too large, invalid `lastUpdated`) keeps its empty keys as well.
- An attachment with `_file_id` next to `_blobMeta` or `data` (a mix that only an interrupted
  concurrent write can leave): that attachment is left as it is and logged for a look; the other
  attachments of the document are still migrated.
- A `_file_id` whose GridFS file is missing: the attachment is left as it is, counted as
  `gridfs-missing`; the other attachments of the document are migrated.
- A `meta.lastUpdated` that cannot be parsed: skipped and logged.
- A document that would pass 16 MB with its inline attachments: not written, counted as `too-large`.
- A key that already holds other bytes: the document is not written and is counted as `key-collision`;
  the object is never overwritten.
  An existing object that cannot be read to compare its bytes (a storage error) is not a collision: the
  document is counted as `failed`, and the run that follows retries it.

## Parameters

| Parameter | Meaning |
| --- | --- |
| `--collection` | `live`, `history` or `both` (default, live first) |
| `--thresholdKB` | a number of 0 or more; default is the server setting `BASE64_FIELD_DATA_THRESHOLD_KB`; pass the value of the environment that is migrated |
| `--dryRun` | counts attachments above and below the threshold and the bytes (from `fs.files.length`), reports documents that would pass 16 MB, writes nothing, downloads nothing; the closing line reads `Would migrate ...` |
| `--batchSize`, `--concurrency` | whole numbers of 1 or more, defaults 1000 and 3 |
| `--startId`, `--endId` | `_id` range of the collection that is walked; `startId` is exclusive, `endId` inclusive; need `--collection live` or `history` |
| `--fromDate`, `--toDate` | range by the time encoded in `_id` |
| `--count` | a whole number of 0 or more; stop after that many documents of each collection that is walked |
| `--ids` | only these resource `_uuid`s; ids that matched nothing are reported |

The script exits with code 1 when a document failed, and with 0 otherwise. A run that exits with 1 still moved what it could: read the closing line and run the same command again, without `--startId` if it was used, because the failed documents lie before the start id. Code 0 does not mean that nothing is left in GridFS. A key collision, a document that is too large, a GridFS file that is missing, an invalid `meta.lastUpdated` and an attachment that holds `_file_id` next to `data` or `_blobMeta` do not clear on a run again and do not change the exit code. The summary counts each of them (`key collision`, `too large`, `gridfs missing`, `invalid lastUpdated`, `mixed attachments`), the log names every document, and a real run ends with one error line when any of them is above zero. Look at them by hand before the GridFS data is removed.

An option that is given without a value (`--ids`, `--startId=`) is refused: read as "no filter" it would turn
a targeted run into one over the whole collection.

Typed parsing is declared in the script, so the forms of the admin-job workflow and of a plain command both work:
`--ids,a,b` and a repeated `--ids` both give a list, `--dryRun,false` is `false`, a hex `--startId`
stays a string. The kebab-case spellings of the other admin scripts also work (`--dry-run`,
`--start-id`). An option that is not declared stops the script before anything is written, so a mistyped
`--dryrun` cannot turn a dry run into a real one. Binary's script does not read them this way; that is a
separate change.

## Running

1. Turn the DocumentReference cloud storage flag on in the environment first, so no new GridFS files
   appear during the run. Every deployment of the server that reads or writes DocumentReference needs
   it (the API, GraphQL, merge, the pipeline and the others that run this code), not only the one that
   runs the script: a reader without the flag returns an attachment that moved to the bucket without
   its data. Make sure `DocumentReference` is not in the history cloud-storage
   resource list (`RESOURCE_HISTORY_KAFKA_RESOURCES`): where it is, with `ENABLE_EVENTS_KAFKA_V2` on, the
   server reads the history from ClickHouse, which this script does not touch. A real run with the history
   pass is then refused, and a dry run warns. A real run refuses to start while `BASE64_FIELD_CLOUD_STORAGE_ENABLED` or
   `BASE64_FIELD_CLOUD_STORAGE_DOCUMENT_REFERENCE_ENABLED` is off in the process that runs it; a dry run
   does not need them.
2. Dry run: `node src/admin/scripts/migrateDocumentReferenceGridFsAttachments.js --dryRun`. It
   reports the number of attachments above and below the threshold and the bytes that would go to
   the bucket.
3. Real run in chunks, one collection at a time, for example
   `--collection live --startId <id> --endId <id>`, then the same for `history`. How the command
   reaches the environment differs (workflows of the deploy repository):
   - dev and staging: the admin-job workflow of the environment. The arguments are comma separated,
     script path first, without `=`:
     `src/admin/scripts/migrateDocumentReferenceGridFsAttachments.js,--collection,live,--thresholdKB,64,--endId,<id>`.
   - client sandbox and production: the script-job workflow (`fhir-server.script-job-ue1.yml`,
     `env` is `client-sandbox` or `prod`). The command is a normal shell command, so `--flag=value`
     works as well:
     `node src/admin/scripts/migrateDocumentReferenceGridFsAttachments.js --collection=live --thresholdKB=64`.
     For a long chunk set `wait-for-completion` to false and follow the job in the logs.
4. Check that no `_file_id` is left on the three paths in either collection, except on attachments the
   summary counts as `skipped attachments(mixed)`, and that a sample of attachments reads back with the
   hash taken before the run.
5. **Do not turn the flag off after the migration.** With the flag off the server serves GridFS
   only: an attachment above the threshold comes back without its data (the object is in the bucket,
   but nothing reads it), while the inline ones are still returned.

## Memory

An attachment is held in memory whole while it moves: the string read from GridFS and a Buffer copy for
the upload, so a file needs several times its own size, times `--concurrency`. The largest attachment the
API accepts is 100 MB (the HTTP payload limit); measured locally, a 100 MB attachment took roughly 0.4 GB
of process memory on the upload path. On dev the largest GridFS file is about 17 MB. Choose
`--concurrency` so that the number of files in flight times about 0.4 GB fits the memory of the pod
(the default of 3 is for environments that may hold files near 100 MB; raise it where the files are small). A pod killed for memory
loses nothing: run the same command again.

## Restarting after a stop

The query selects only documents that still have a `_file_id`, so running the same command again
continues with what is left. Each document is written by one `updateOne`, and an object left in the
bucket by the interrupted run is recognised by its hash and used again. `--startId` only saves the
scan of the part that is done (there is no index on `_file_id`): every batch line ends with
`To resume after this batch: --collection <kind> --startId <id> ...`, and the same in the Action form. The
line carries every option of the run (`--endId`, `--fromDate`, `--toDate`, `--ids`, `--dryRun`,
`--thresholdKB`, `--batchSize`, `--concurrency`) with only `--startId` moved forward; `--count` is not
carried, it limits one run.
`--startId` and `--endId` are refused with `--collection both`, because the `_id` of a live and of a
history document are not comparable.

A document that failed, and one the run skipped (key collision, unparseable `lastUpdated`, too large,
GridFS file missing, mixed attachment), keeps its `_file_id` and stays behind the resume point. After a
run with `failed` above zero, finish with one run without `--startId`: the closing lines of the run say
so. The skipped ones are counted in the summary and are reported again by every run; a rerun does not
change them.

## Concurrent writes

The migration does not raise `versionId`. If the server writes a document between its own read and
its own write while the runner migrates that document:

- the server's write still matches and stores its own copy of the document, which brings `_file_id`
  back; the data read is right at all times because the GridFS file is never deleted;
- the object the runner uploaded stays in the bucket without a reference, one per document that lost
  the race; neither a second run nor a later write of the document removes it. The migration of
  Binary behaves the same way;
- a second run migrates that document again and converges.

So a write to a document during the run can cost one repeat run and one unreferenced object.
Removing unreferenced objects is part of the later clean-up, not of this script: deleting by prefix
could remove the object of a write that is in flight.

## Tests

- Unit: parsing of the Action argument forms (`test.each`).
- Integration, `migrateDocumentReferenceGridFsAttachments/`:
  - `processRecord`: big and small attachments on every path, the threshold boundary, already
    migrated documents and mixed attachments (the others of the document are migrated), missing GridFS file, key collision with other and with the same
    bytes, version conflict, failed write (objects kept), 16 MB (also in a
    dry run), dry run, two history versions sharing one object, an attachment that changed meanwhile.
  - `processAsync`: batches, `collection`, `count`, `startId` and `endId`, `ids`, a second run, dry
    run, invalid parameters (`thresholdKB`, `batchSize`, `concurrency`), a real run refused while a
    flag is off, the resume line, the advice to run again without `--startId` after a failure.
  - `endToEnd`: documents written through the server with GridFS, migrated, then read by id, vread
    and `_history`, and written again with `$merge`.
- Extra checks run outside the suite: all read paths (read, search, `_history`, vread, GraphQL v1
  and v2, MCP, `$export`) on hand-migrated documents, also with only some paths or only one
  collection migrated; writes after the migration keep references and attachments; the race above.

## Out of scope

- Deleting GridFS files and chunks, and removing unreferenced bucket objects.
- Enabling the flag in any environment (the flag is not set in the Helm values of any environment
  yet; it has to be set and deployed before that environment is migrated).
