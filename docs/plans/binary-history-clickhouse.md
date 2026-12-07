# Binary `_history` in ClickHouse Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `migrateHistoryToKafka.js` moves every Binary history record, cloud-storage stubs included, to
ClickHouse unchanged, and ClickHouse `_history` and vread resolve those stubs from S3 so responses match
MongoDB.

**Architecture:** The script stops refusing cloud-storage types and produces `_ref` stubs as they are. On
the read side a small helper module builds stub paths from the resource type and batch-downloads them
with the existing `historyResourceCloudStorageClient`; the ClickHouse `_history` path passes the result
to the existing `buildHistoryBundleAsync` stub swap, and vread reuses its existing stub branch.
`_blobMeta` already works through ClickHouse and is untouched.

**Tech Stack:** Node 24, CommonJS, Jest (unit + integration with ClickHouse testcontainer, MongoDB Memory
Server, `MockS3Client`, `MockKafkaClientV2`).

**Spec:** `docs/specs/binary-history-clickhouse.md`

## Global Constraints

- No PHI/PII in logs, fixtures or comments: logs carry resource type, counts and MongoDB `_id` only.
- No ticket or incident IDs in code, comments, tests or docs; the Jira key goes in commit messages only.
- New `.js` files under `src/` are camelCase; tests mirror the covered file's path under `src/tests/unit`
  or `src/tests/integration`.
- Run jest with `--runInBand --forceExit`; unit tests need `--config jest.unit.config.js`.
- Integration tests that call `mockHttpContext()` drain with
  `postRequestProcessor.waitTillDoneAsync({ requestId })` after every write.
- Stub S3 path: `{resourceType}_4_0_0_History/{resource._uuid}/{_ref}.json` in the history bucket.
- Batch size: `configManager.cloudStorageBatchDownloadSize` (`CLOUD_STORAGE_BATCH_DOWNLOAD_SIZE`).
- The MongoDB history read path is not changed.
- Commit messages start with the Jira key (`<JIRA-KEY> <summary>`); no AI attribution. Before any push,
  run `software-developers:ea-review`.

## Review Focus

1. A `_ref` stub of a type not in `CLOUD_STORAGE_HISTORY_RESOURCES` must stay in MongoDB, since the read
   side would not resolve it (Task 1).
2. A stub whose S3 object is missing is served as the stub with `resourceType` set, the same as MongoDB,
   not a 500 or a dropped entry (Tasks 2, 3).
3. A type-level page (`/Binary/_history`, `_id=a,b`) mixing stubs of several resources with inline and
   `_blobMeta` entries resolves each stub by its own `_uuid` and keeps the page order (Task 2).
4. An S3 failure other than a missing key fails the read (500) on ClickHouse as on MongoDB; no partial
   Bundle (Task 2).
5. A server with no history cloud storage client, or a type not in the list, downloads nothing and serves
   stubs as they are (Task 2, helper unit test).

---

### Task 1: Migration script produces `_ref` stubs for cloud-storage types

**Files:**
- Modify: `src/admin/scripts/migrateHistoryToKafka.js` (header comment ~L26, `USAGE` ~L52-53,
  `toHistoryEntry` ~L213, `processDocsAsync` ~L265, `migrateWindowAsync` ~L473, `findRefusalReason`
  ~L424, the `migrateWindowAsync` call in the main flow ~L611)
- Test: `src/tests/unit/admin/scripts/migrateHistoryToKafka.test.js`

**Interfaces:**
- Produces:
  - `toHistoryEntry(doc, resourceType, { acceptsCloudStorageStubs = false } = {}) -> BulkInsertUpdateEntry`
  - `processDocsAsync({ docs, resourceType, collection, historyKafkaProducer, requestId, kafkaBatchSize = null, acceptsCloudStorageStubs = false })`
  - `migrateWindowAsync({ ..., acceptsCloudStorageStubs = false })`, passed through to `processDocsAsync`
  - Main flow passes `acceptsCloudStorageStubs: container.configManager.cloudStorageHistoryResources.includes(resourceType)`.

- [ ] **Step 1: Write the failing tests**

In `findRefusalReason`'s `test.each`, change the row
`['history is kept in cloud storage', { resourceType: 'Binary' }, 'cloud storage']` to
`['history is kept in cloud storage', { resourceType: 'Binary' }, null]`.

In `with the live HistoryKafkaProducer` (set `RESOURCE_HISTORY_KAFKA_RESOURCES: 'Composition,Binary'` in
its `beforeEach`), add:

```js
test('produces a cloud-storage stub as it is when the type accepts stubs', async () => {
    const collection = fakeCollection();
    const stub = {
        _id: 'm1',
        id: 'u1',
        resource: { _uuid: 'u1', _sourceId: 'synthetic-u1', meta: {
            versionId: '3', lastUpdated: new Date('2026-11-01T10:00:30.000Z'),
            security: [{ system: 'https://www.icanbwell.com/access', code: 'synthetic-client' }]
        } },
        _recorded: new Date('2026-11-01T10:00:31.000Z'),
        _ref: 'synthetic-file-id'
    };

    const result = await processDocsAsync({
        docs: [stub], resourceType: 'Binary', collection, historyKafkaProducer: producer,
        requestId: 'r1', acceptsCloudStorageStubs: true
    });

    expect(result).toEqual({ produced: 1, deleted: 1, failed: 0 });
    const body = JSON.parse(kafkaClientV2.sendCloudEventMessageAsync.mock.calls[0][0].messages[0].value);
    expect(body).toMatchObject({
        resource_type: 'Binary', _uuid: 'u1', version_id: '3',
        _recorded: '2026-11-01T10:00:31.000Z', access_tags: ['synthetic-client']
    });
    expect(body.raw).toEqual({
        id: 'u1', resource: { ...stub.resource, meta: { ...stub.resource.meta, lastUpdated: '2026-11-01T10:00:30.000Z' } },
        _recorded: '2026-11-01T10:00:31.000Z', _ref: 'synthetic-file-id'
    });
});
```

Keep the existing `leaves a cloud-storage stub in MongoDB and still moves the rest` test unchanged: it
covers the default (`acceptsCloudStorageStubs` not passed) and Review Focus 1.

- [ ] **Step 2: Run the tests to verify they fail**

Run: `nvm use && node node_modules/.bin/jest --config jest.unit.config.js src/tests/unit/admin/scripts/migrateHistoryToKafka.test.js --runInBand --forceExit`
Expected: FAIL: the refusal row returns the cloud-storage reason; the new test reports `failed: 1`.

- [ ] **Step 3: Implement**

- `findRefusalReason`: delete the `cloudStorageHistoryResources` check; drop `configManager` from its and
  `checkRefusalAsync`'s params and JSDoc if nothing else uses it (update the unit tests' `allowed`
  object and the main-flow call to match).
- `toHistoryEntry`: throw `'history entry is stored in cloud storage'` only when the doc has `_ref` and
  `acceptsCloudStorageStubs` is false. Use `id: resource.id ?? doc.id` (a stub's `resource` has no `id`).
- Thread `acceptsCloudStorageStubs` through `migrateWindowAsync` and `processDocsAsync` (to wherever
  `toHistoryEntry` is called, ~L298).
- Header comment and `USAGE`: stubs of types in `CLOUD_STORAGE_HISTORY_RESOURCES` are moved as they are
  (their S3 content stays in the history bucket); stubs of other types stay in MongoDB.

- [ ] **Step 4: Run the tests to verify they pass**

Same command as Step 2. Expected: PASS. Then `make lint`. Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/admin/scripts/migrateHistoryToKafka.js src/tests/unit/admin/scripts/migrateHistoryToKafka.test.js
git commit -m "<JIRA-KEY> move Binary history cloud-storage stubs to ClickHouse as they are"
```

---

### Task 2: ClickHouse `_history` resolves `_ref` stubs

**Files:**
- Create: `src/operations/history/historyCloudStorageStubs.js`
- Modify: `src/operations/history/history.js` (`fetchHistoryFromClickHouseAsync` ~L466-515,
  `buildHistoryBundleAsync` ~L548-575)
- Test: `src/tests/unit/operations/history/historyCloudStorageStubs.test.js` (create)
- Test: `src/tests/integration/history/binaryHistoryClickHouse/binaryHistoryClickHouse.test.js`

**Interfaces:**
- Consumes: `processDocsAsync(..., acceptsCloudStorageStubs)` from Task 1.
- Produces (in `historyCloudStorageStubs.js`):
  - `historyCloudStoragePrefix(resourceType: string) -> string` → `` `${resourceType}_4_0_0_History` ``
  - `cloudStorageStubPath({ cloudStoragePrefix: string, entry: Object }) -> string|null`:
    `` `${cloudStoragePrefix}/${entry.resource._uuid}/${entry._ref}.json` ``, or null unless `_ref` and
    `resource._uuid` are non-empty strings
  - `downloadCloudStorageStubsAsync({ cloudStorageClient: CloudStorageClient|null, enabledForType: boolean, batchSize: number, resourceType: string, cloudStoragePrefix: string, entries: Object[] }) -> Promise<Object<string, string|null>>`:
    `{}` when there is no client, the type is not enabled, or no entry is a stub; otherwise
    `cloudStorageClient.downloadInBatchAsync({ filePaths, batch: batchSize })`. When fewer objects come
    back than were requested, `logWarn('History cloud storage entries missing', { resourceType, requested, found })`
    (counts only), and `recordHistoryStubDownload(resourceType, requested, found, seconds)` on every download.
  - `buildHistoryBundleAsync` gains `cloudStoragePrefix` (defaults to `collectionName`), used
    only to build the `downloadedData` lookup key via `cloudStorageStubPath`.

- [ ] **Step 1: Write the failing unit tests** (`historyCloudStorageStubs.test.js`)

One `test.each` for `downloadCloudStorageStubsAsync` with a fake client
(`{ downloadInBatchAsync: jest.fn().mockResolvedValue({ [path]: '{}' }) }`):

| case | client | enabledForType | entries | expect |
|---|---|---|---|---|
| no client | null | true | one stub | `{}`, no call |
| type not enabled | fake | false | one stub | `{}`, no call |
| no stubs | fake | true | inline entry | `{}`, no call |
| stubs | fake | true | stub of `u1` (`_ref: 'f1'`) + inline | called with `{ filePaths: ['Binary_4_0_0_History/u1/f1.json'], batch: 10 }`; returns the client result |

Plus: `cloudStorageStubPath` returns null for an entry without `_ref`, and
`historyCloudStoragePrefix('Binary')` is `'Binary_4_0_0_History'`.

- [ ] **Step 2: Write the failing integration tests** (`binaryHistoryClickHouse.test.js`)

Split `readFromBothStoresAsync` into `readFromMongoAsync(request, container, url)` and
`readFromClickHouseAsync(request, container, url)` (each sets the read flag, spies, and returns
`{ status, body, historyDownloads }`); `readFromBothStoresAsync` composes them and keeps its assertions.

Add helpers:
- `convertHistoryToStubsAsync({ container, filter })`: reads matching docs from `Binary_4_0_0_History`,
  calls `new MigrateToCloudStorageRunner({ mongoDatabaseManager, collectionName: 'Binary_4_0_0_History', batchSize: 100, limit: 0, historyResourceCloudStorageClient, configManager }).processRecordAsync(doc)`
  for each, and `bulkWrite`s the returned `replaceOne` ops. (`processAsync` skips recent docs, so call
  `processRecordAsync` directly.)
- `migrateBinaryHistoryAsync(container)`: `kafkaClientV2.clear()`, reads every doc of
  `Binary_4_0_0_History`, calls `processDocsAsync({ docs, resourceType: 'Binary', collection, historyKafkaProducer: container.historyKafkaProducer, requestId: 'synthetic-migration', acceptsCloudStorageStubs: true })`,
  expects `failed: 0`, then `loadProducedHistoryIntoClickHouseAsync(container, docs.length)`.

New `describe('_ref stubs migrated by migrateHistoryToKafka')` with a `test.each` over:

| scenario | writes | stubbed |
|---|---|---|
| stubs only | one Binary, 3 versions (large, small, large) | every version |
| `_blobMeta` only | one Binary, 2 large versions | none |
| inline only | one Binary, 2 small versions | none |
| mix in one Bundle | Binary A (3 versions), Binary B (2 versions) | A v1 and B v2 |

For each: write, drain, stub, read the MongoDB baseline for every URL in `historyUrls(uuids)`
(instance `_history` per uuid, `/Binary/_history`, `/Binary/_history?_id=<all uuids>`), migrate, read
the same URLs from ClickHouse and assert `status` and `comparable(body)` equal the baseline. In the
stub scenarios also assert the ClickHouse read requested the stub paths from the history bucket and
no response entry has `_ref`, `_blobMeta` or `_recorded`.

Separate tests:
- missing S3 object: stub v1, delete `Binary_4_0_0_History/${uuid}/${ref}.json` from the history
  bucket, baseline, migrate, compare; the v1 entry's resource has `resourceType: 'Binary'` and no `data`.
- S3 error: stub v1, migrate, make the history client's `downloadInBatchAsync` reject with
  `new Error('synthetic S3 failure')`; ClickHouse `_history` returns 500.

- [ ] **Step 3: Run the tests to verify they fail**

Run: `nvm use && node node_modules/.bin/jest --config jest.unit.config.js src/tests/unit/operations/history/historyCloudStorageStubs.test.js --runInBand --forceExit`
Expected: FAIL: module not found.
Run: `nvm use && node node_modules/.bin/jest src/tests/integration/history/binaryHistoryClickHouse --runInBand --forceExit`
Expected: the stub scenarios FAIL with 500 (`assertNoCloudStorageStubs`); existing tests still PASS.

- [ ] **Step 4: Implement**

- Create `historyCloudStorageStubs.js` with the three functions above.
- `fetchHistoryFromClickHouseAsync`: replace `assertNoCloudStorageStubs(entries)` with
  `downloadCloudStorageStubsAsync({ cloudStorageClient: this.historyResourceCloudStorageClient, enabledForType: this.configManager.cloudStorageHistoryResources.includes(resourceType), batchSize: this.configManager.cloudStorageBatchDownloadSize, resourceType, cloudStoragePrefix: historyCloudStoragePrefix(resourceType), entries })`,
  and pass its result as `downloadedData` plus `cloudStoragePrefix: historyCloudStoragePrefix(resourceType)`.
  `collectionName` stays `TABLES.RESOURCE_HISTORY`.
- `buildHistoryBundleAsync`: add `cloudStoragePrefix = collectionName`; build the lookup key with
  `cloudStorageStubPath`. The MongoDB caller passes nothing new.
- Drop `assertNoCloudStorageStubs` from `history.js`'s import.

- [ ] **Step 5: Run the tests to verify they pass**

Both commands from Step 3, plus
`nvm use && node node_modules/.bin/jest --config jest.unit.config.js src/tests/unit/operations/history --runInBand --forceExit`.
Expected: PASS. Then `make lint`.

- [ ] **Step 6: Commit**

```bash
git add src/operations/history/historyCloudStorageStubs.js src/operations/history/history.js \
  src/tests/unit/operations/history/historyCloudStorageStubs.test.js \
  src/tests/integration/history/binaryHistoryClickHouse/binaryHistoryClickHouse.test.js
git commit -m "<JIRA-KEY> resolve history cloud-storage stubs on ClickHouse _history reads"
```

---

### Task 3: ClickHouse vread resolves `_ref` stubs; remove the stub guard

**Files:**
- Modify: `src/operations/searchByVersionId/searchByVersionId.js` (`findVersionInClickHouseAsync` ~L145-173)
- Modify: `src/operations/history/historyClickHouseGuards.js` (delete `assertNoCloudStorageStubs` and its export)
- Modify: `docs/specs/history-clickhouse-read.md` (L53, L74)
- Test: `src/tests/integration/history/binaryHistoryClickHouse/binaryHistoryClickHouse.test.js`

**Interfaces:**
- Consumes: `historyCloudStoragePrefix(resourceType)` from Task 2.
- Produces: `findVersionInClickHouseAsync` returns `{ resource: raw, collectionName: historyCloudStoragePrefix(resourceType) }`;
  in vread `collectionName` is used only for the stub path, so the existing stub branch (~L341-357)
  runs unchanged.

- [ ] **Step 1: Write the failing tests**

In Task 2's `historyUrls(uuids, versions)`, add `/Binary/${uuid}/_history/${v}` for every version, so
every scenario, the missing-object test and the S3-error test (expect 500) also cover vread.

- [ ] **Step 2: Run to verify they fail**

Run: `nvm use && node node_modules/.bin/jest src/tests/integration/history/binaryHistoryClickHouse --runInBand --forceExit`
Expected: vread of a stubbed version FAILS with 500.

- [ ] **Step 3: Implement**

- `findVersionInClickHouseAsync`: drop `assertNoCloudStorageStubs([raw])`; return the collection above;
  JSDoc says `collectionName` is where the version's cloud storage copy lives. Remove now-unused imports
  (`assertNoCloudStorageStubs`, `TABLES` if unused).
- Delete `assertNoCloudStorageStubs` from `historyClickHouseGuards.js` (and `RESOURCE_CLOUD_STORAGE_PATH_KEY`
  import if unused). `grep -rn assertNoCloudStorageStubs src` must return nothing.
- `docs/specs/history-clickhouse-read.md`: a cloud-storage stub is resolved from the history bucket as on
  MongoDB (L53 row and L74 bullet).

- [ ] **Step 4: Run to verify they pass**

Same command as Step 2, plus the unit history folder from Task 2 Step 5 and
`nvm use && node node_modules/.bin/jest src/tests/integration/history --runInBand --forceExit`.
Expected: PASS. Then `make lint`.

- [ ] **Step 5: Commit**

```bash
git add src/operations/searchByVersionId/searchByVersionId.js src/operations/history/historyClickHouseGuards.js \
  docs/specs/history-clickhouse-read.md src/tests/integration/history/binaryHistoryClickHouse/binaryHistoryClickHouse.test.js
git commit -m "<JIRA-KEY> resolve history cloud-storage stubs on ClickHouse vread"
```

---

### Task 4: Full check

- [ ] Run `JEST_MAX_OLD_SPACE_SIZE=6144 make tests`. Expected: lint and all suites pass.
- [ ] Read `review.md` and check the diff against it (history read path; no new access path, no PHI in
  logs).
- [ ] Commit `docs/specs/binary-history-clickhouse.md` and this plan with the first commit, or in a
  `<JIRA-KEY> add Binary ClickHouse history design and plan` commit.
