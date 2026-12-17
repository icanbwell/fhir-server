# Attachment malware scanning

fhir-server can have attachment bytes scanned for malware before it stores them. It sends the
bytes to the document-scanner service (`POST /v1/scans`), waits for the verdict and stores the
bytes only when the scanner says they are clean. Nothing is kept pending: a write either stores the
bytes or is rejected.

## Turning it on and off

One environment variable switches the feature: `ATTACHMENT_SCAN_MODE`.

| Value | Effect |
| --- | --- |
| `off` (default, also when unset) | No scanning. No other scanner setting is needed and nothing is called |
| `shadow` | Scans in the background after the write is stored. Never rejects a write and adds no latency; counts what would have been rejected. Run this first |
| `enforce` | Rejects a write whose attachment the scanner does not clear |

For `shadow` and `enforce` also set `ATTACHMENT_SCAN_URL` (the document-scanner base URL); a missing
or invalid value stops startup and names the variable. Settings are read once when the server starts,
so changing one needs a restart. To turn the feature off again, set the mode to `off` (or remove
the variable) and restart. `ATTACHMENT_SCAN_SCOPE` chooses whose writes are scanned (see below).
Do not set `enforce` until the follow-ups in the design are done (see "Before `enforce`").

## What is scanned

- `Binary.data`, and on `DocumentReference` every inline byte string, chosen by FHIR type where the generated
  field types give it (and by choice-element name where they do not): an element typed `Attachment` (its `data`), an element typed
  `base64Binary`, a choice element named for those types (`valueAttachment`, `valueSignature`, `valueBase64Binary`,
  `contentAttachment` and so on, found by name because the generated types do not reach recursive elements such as
  `Parameters.parameter.part` or `QuestionnaireResponse.item.item`) in extensions and `modifierExtension`s at any
  depth and in any other element, and the same inside `contained` resources, including a resource nested in one (`Bundle.entry.resource`,
  `Parameters.parameter.resource`), which is typed by its own resource type. A `data` element of another type
  (`SampledData.data`) is not attachment bytes.
- The scan does not look at the content type or the file name: every inline byte string found above is sent to the
  scanner, whatever it claims to be (including HTML, SVG, HEIC and `application/octet-stream`). A content-type check, if
  one is added later, is a separate control and never a reason to skip the scan.
- Known gaps, not scanned: other resource types (for example `Communication`, `Media`,
  `QuestionnaireResponse`, unless contained in a `DocumentReference` or `Binary`), `data:` URIs, `Attachment.url`, bytes already stored and sent again unchanged,
  `$import`, and the bulk write paths that bypass create, update, patch and `$merge`.
- Bytes that are unchanged from the stored version are not rescanned, and the skip is not counted. Bytes stored
  before this feature ships, while the mode was `shadow`, or by a bulk import are therefore never scanned by an
  update that leaves them as they are.
- Not checked: the content type or the file's magic bytes, and downloads are not served with `nosniff` or as an
  attachment. A clean verdict does not make HTML or SVG with script safe; these checks are a follow-up.
- Scanned writes are those with a patient token (`requestInfo.isUser`, any scope starting with
  `patient/`). A user-scoped app (`user/...` scopes only) is not scanned under scope `patient`;
  `ATTACHMENT_SCAN_SCOPE=all` scans every write, service tokens included.

## Configuration

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `ATTACHMENT_SCAN_MODE` | `off`, `shadow`, `enforce` | `off` | `off`: no scan, no other setting needed. `shadow`: scan in the background after the write, never reject, count what would have been rejected. `enforce`: reject any write whose attachment is not clean |
| `ATTACHMENT_SCAN_SCOPE` | `patient`, `all` | `patient` | Whose writes are scanned |
| `ATTACHMENT_SCAN_URL` | URL | none | Base URL of document-scanner. Required when the mode is not `off`. https only, except `localhost` and loopback addresses. An invalid value stops startup, naming the variable |
| `ATTACHMENT_SCAN_TIMEOUT_MS` | integer | `25000` | Time budget for one resource: reading its stored attachments back (to skip unchanged bytes) and all its scans. health-data-service waits 30 s for fhir-server, so this stays under that |
| `ATTACHMENT_SCAN_MAX_BYTES` | integer | `26214400` | Largest decoded attachment (25 MiB, the scanner's own limit); larger is rejected with 413 |
| `ATTACHMENT_SCAN_MAX_LEAVES` | integer | `20` | Most scanned attachments in one resource |
| `ATTACHMENT_SCAN_MAX_RESOURCE_BYTES` | integer | `52428800` | Most decoded bytes scanned in one resource |
| `ATTACHMENT_SCAN_MAX_CONCURRENT` | integer | `4` | Scans in flight per process. A scan beyond it waits for a slot within the resource's time budget (so a `$merge` with many attachment entries still scans them all) and is rejected with 503 only if none frees in time or the line is full |
| `ATTACHMENT_SCAN_MAX_CONCURRENT_PER_USER` | integer | `2` | Scans in flight for one user per process, so one user cannot take every slot (that user's other scans wait) |
| `ATTACHMENT_SCAN_MAX_QUEUED` | integer | `100` | Scans that may wait for a slot at once per process; one user may have at most `ATTACHMENT_SCAN_MAX_QUEUED_PER_USER` of them waiting. More is rejected with 503. |
| `ATTACHMENT_SCAN_MAX_QUEUED_PER_USER` | integer | `20` | Scans one user may have waiting for a slot at once per process (capped at `ATTACHMENT_SCAN_MAX_QUEUED`), so a `$merge` with up to this many attachment entries is scanned in full while one user still cannot fill the line. More than about 22 attachment entries from one user at once (2 running plus this queue) get a retryable 503 for the extra entries even when the scanner is healthy |
| `ATTACHMENT_SCAN_BREAKER_FAILURES` | integer | `5` | Consecutive scanner failures before the circuit opens. The failures must come from at least two different users, so one user whose files make the scanner fail cannot shut it for everyone on the process |
| `ATTACHMENT_SCAN_BREAKER_OPEN_MS` | integer | `30000` | How long the circuit stays open before one probe call |

Every number must be a positive integer within an upper bound (for example the timeout is at most
120000, concurrency at most 64); an invalid value stops startup and names the variable. The scanner
URL is rebuilt from its origin and path.

A scanner response of 401 or 403 (for example a token-audience mismatch) is reported to the client as 503
`SCANNER_UNAVAILABLE` under `enforce`; `fhir_attachment_scanner_response_total` by status tells it apart from
an outage. Scope `patient` leaves writes with `user/...` scopes and system tokens unscanned.

Memory: one scan holds up to about four times the decoded size of its largest attachment at once (the
base64 text, a whitespace-stripped copy, a padded copy and the decoded buffer). Size the pod for
`ATTACHMENT_SCAN_MAX_CONCURRENT` x `ATTACHMENT_SCAN_MAX_RESOURCE_BYTES` x 4; the startup log line
`Attachment scanning configured` reports this as `worstCaseScanMemoryBytes`. Reading a stored attachment back from
GridFS (to skip unchanged bytes) is bounded first: the stored files' total size is read from GridFS metadata, and a
stored version over `ATTACHMENT_SCAN_MAX_RESOURCE_BYTES` is not read back at all (its incoming bytes are scanned
instead, which costs a scan, never a skip). A read within that cap goes through a gate of the same concurrency and queue size, and a read that cannot
get a place in time fails closed with 503 `SCANNER_UNAVAILABLE`.

Roll out `shadow` first. The effective mode, scope and scanner host are logged at startup and
counted in `fhir_attachment_scan_mode_info`, so a deployment left at `off` can be found.

## Before `enforce`

- document-scanner accepts the caller's token: its audience, a `client_id` claim and a tenant claim
  on member tokens (and its change that drops the `scan:create` scope check is merged).
- document-scanner trusts the issuer of every token that writes attachments. Once document-scanner's issuer
  change and its values change are merged and deployed, each environment trusts every Descope project the
  member-facing fhir-server trusts, each for its own audience. Okta and Cognito, which fhir-server also trusts,
  are not trusted by the scanner: a member token from either gets a 401 and, under `enforce`, a 503
  `SCANNER_UNAVAILABLE`. If either can issue a `patient/` token that writes attachments, the scanner has to trust it
  too (its tokens must carry the `client_id` and tenant claims). In `shadow`, read
  `fhir_attachment_scanner_response_total` by status (401 and 403) and confirm none appear for any issuer in use.
- health-data-service needs no change to stay safe: it classifies a failed `$merge` entry by
  `issue.code` (`invalid`/`too-long` become 400, `transient`/`timeout` its retryable 502). It does not
  read `details.coding`, so a malware rejection reads as any other 400 to the member.
- The EA exception for the behavior change (writes that succeed today fail). The TDD
  (https://icanbwell.atlassian.net/wiki/x/boDRmwE) lists it as not yet filed: file it (rationale, scope, owner, ticket,
  expiry) and link it in the ADR.
- EA's acceptance of forwarding the caller's own bearer token to the scanner, with a review date (see the risk
  acceptance in the ADR). The TDD does not mention it.

## Authentication

fhir-server forwards the caller's own bearer token to document-scanner; it holds no scanner
credential. The token is the one the request authenticated with: the `Authorization` header, else
the `jwt` cookie, else the `token` query parameter. A write with no usable token fails closed with `SCANNER_UNAVAILABLE`,
except a bulk import, which marks its request with `skipAttachmentScan` and is not scanned in this
phase; it is counted as `skipped`. Redirects from
the scanner are not followed. The scanner must accept that token: its audience, a `client_id` claim and a tenant claim
(`AUTH_TENANT_CLAIM`: the scanner's default is `tenant_id`, its Helm values set `managingOrganization`). A member token whose issuer, audience or claims the scanner does not accept gets a 401 or 403, so every patient write
that carries attachment bytes fails closed in `enforce` with `SCANNER_UNAVAILABLE`.

## Rejections

A rejection is an `OperationOutcome` with a stable code in `issue[0].details.coding[0].code`
(system `urn:bwell:attachment-scan`). It never contains the attachment, a file name or a title.

| Situation | HTTP | Issue type | Code |
| --- | --- | --- | --- |
| malware found | 422 | `invalid` | `MALWARE_DETECTED` |
| could not be scanned (for example password protected) | 422 | `invalid` | `ATTACHMENT_UNSCANNABLE` |
| attachment, count or total too large | 413 | `too-long` | `ATTACHMENT_TOO_LARGE` |
| data is not valid base64 | 400 | `invalid` | `ATTACHMENT_INVALID` |
| scanner failed, busy, unreachable, circuit open, or refused the token | 503 | `transient` | `SCANNER_UNAVAILABLE` (`Retry-After` passed through on a scanner 429) |
| no verdict within the time budget | 504 | `timeout` | `SCAN_TIMEOUT` |

In `$merge` each of these is that entry's outcome; the other entries go on. A rejected write does
not write the request body to the access log, and a rejected replacement leaves the stored
attachment as it was.

## Metrics

`fhir_attachment_scan_total` (outcome, mode, resource type, and for `unavailable`, `timeout` and `error` a `reason`:
`saturated`, `breaker_open`, `budget_exhausted`, `scanner_busy`, `connection`, `timeout`, `unexpected_status`,
`unusable_body`, `unknown_verdict`, `unexpected_error`, `collect_failed` or `no_token`, so a full limiter or an open
breaker can be told from a scanner failure; `not_applicable` counts a scanned resource type that the scope leaves
out, and `error` a shadow scan that failed), `fhir_attachment_scan_duration_seconds`,
`fhir_attachment_scan_bytes`, `fhir_attachment_scan_rejected_total` (reason code),
`fhir_attachment_scan_shadow_would_reject_total` and `fhir_attachment_scan_mode_info`. Each call to document-scanner
also has a `document_scanner.scan` trace span (size, outcome and reason; never content).

Design: `docs/specs/attachment-malware-scanning-v1.md`.
