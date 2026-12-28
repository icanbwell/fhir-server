# Delegated Actor Consent Based Filtering

A delegated access token is a patient-scoped token which has an `act` and `sub` field indicating an actor acting on behalf of `clientFhirPersonId`.

```
// JWT Payload
{
  "clientFhirPersonId": <personId>,
  "act": {
    "reference": "RelatedPerson/<id>",
    "sub": "<sub claim>"
  },
  "entitlements": ["<entitlement code>"] // optional; recorded on the audit event (see Audit Logging)
  // rest of the payload
}
```

When we access the patient data using a delegated access token, it will look up a consent related to grantor and grantee and based on that:

- Add restrictions to accessing data
- Hiding sensitive tagged resources
- Generate audit logs for the delegated actor
- With `ENABLE_DELEGATED_ACCESS_WRITES` on, allow the delegate to write, as far as the Consent allows (see "Delegated writes")

Given below is the detailed process that will happen once a delegated token is detected.

## Delegated Actor Detection

When `ENABLE_DELEGATED_ACCESS_DETECTION` is enabled, the server inspects the JWT `act` claim during authentication:

1. **No `act` claim**: proceeds normally (no delegated actor)
2. **`act` is a string**: logged and skipped (future format, not yet supported)
3. **`act` is an object with `reference: "RelatedPerson/<id>"` or `"Organization/<id>"` and `sub: "<sub>"`**: delegated actor is detected and set on `context.actor`
4. **Any other format**: authentication fails (401) with message indicating the expected format

Two actor shapes are supported for `act.reference`:

- **`RelatedPerson/<id>`** — a human delegate acting on a grantor's behalf, via the Health Circle / Appointment-of-Representative flow.
- **`Organization/<id>`** — a backend/service-integration client acting on a Person it has itself onboarded, with no human grantee anywhere in the flow. Minted by an upstream RFC 8693 token-exchange grant for client-initiated access. See "Organization Actors" below — the Consent lookup and filtering-rules flow differ for this actor type.

When a delegated actor is detected, `userType` is set to `delegatedUser` regardless of what the token claims.

When `ENABLE_DELEGATED_ACCESS_DETECTION` is disabled, the `act` claim is completely ignored.

## Delegated Actor Consent Read

A `RelatedPerson` token names its Consent in the JWT `entitlements` claim, next to its purpose-of-use code:
`"entitlements": ["Consent/<consent uuid>", "FAMRQT"]`. Authentication keeps the claim on `actor.entitlements`
and reads the named Consent for `purposeOfEvent` and `agent.policy` (see "Audit Logging"). A Consent it cannot
find is refused there with 403. Authentication reads only the reference the per-request check reads (step 1
and 2 below: one `Consent/<uuid>`, no authority). For any other shape it reads nothing, records the bare codes
as `purposeOfEvent` and the first `Consent/` entry as `agent.policy`, and the per-request check refuses the
request. On each request, `ScopesValidator` calls
`DelegatedAccessRulesManager.getFilteringRulesAsync` (through `hasValidConsentAsync`) before any query runs. It:

1. takes the single `Consent/<id>` entry from `actor.entitlements`;
2. reads that Consent from `Consent_<base_version>` by `_uuid`. The id must be a uuid; a sourceId or an id with an
   authority (`<id>|<authority>`) is refused without a read;
3. checks it in memory against the token (`consentGrantsAccess`), in this order. The first four are the checks
   an Organization's attestation shares (`getProvisionRefusalReason`):
   - `status` is `active`
   - `provision.type` is `permit`
   - `provision.period` has a `start` or an `end`; `start <= now` when present and `end >= now` when present.
     An empty or unparseable date fails.
   - `provision.actor[].reference` includes `act.reference`
   - `category.coding` has `system = http://www.icanbwell.com/consent-category` and a `code` in
     `DATA_SHARING_ACCESS_CONSENT_CODES`
   - `patient` is the proxy patient of the grantor: `Patient/person.<personIdFromJwtToken>`
4. builds the filtering rules from the Consent and caches them on the request's `actor`, so the Consent is
   read once per request and never across requests.

### Error Cases

Every refusal is Forbidden 403 `"User does not have valid permission for delegated access"`, never 401:

- `entitlements` has no `Consent/<id>` entry (for example a token with only a purpose code), or more than one
- the `Consent/<id>` is not a uuid, or carries an authority
- the Consent is not found
- any check in step 3 fails

A Consent that is not found is refused at authentication, which logs `Auth rejected` with
`reason: delegated_actor_consent_not_found`. Every other refusal logs `Delegated Consent refused` with the Consent
reference and a `reason` (the response does not carry it). The reason is the first check that failed:

| `reason` | Refused because |
|---|---|
| `consent_reference_missing` | `entitlements` has no `Consent/<id>` entry |
| `consent_reference_multiple` | `entitlements` has more than one `Consent/<id>` entry |
| `consent_id_not_uuid` | the Consent id is not a uuid |
| `consent_id_has_authority` | the Consent id carries an authority |
| `consent_not_found` | no Consent has that `_uuid` |
| `consent_ambiguous` | more than one Consent has that `_uuid` |
| `consent_not_active` | `status` is not `active` |
| `provision_not_permit` | `provision.type` is not `permit` |
| `period_missing` | `provision.period` has neither `start` nor `end` |
| `period_invalid` | a period date is empty or unparseable |
| `period_not_started` | `start` is after now |
| `period_ended` | `end` is before now |
| `actor_mismatch` | no `provision.actor` is `act.reference` |
| `category_not_allowed` | no allowed data-sharing category |
| `grantor_mismatch` | `patient` is not the grantor's proxy patient |

A transient database error on
either read is a 503 with a generic message. An invalid `act` claim format (when detection is enabled) is 401
Unauthorized: the `act` must be an object with `reference` and `sub` fields.

## Organization Actors

The Consent read above ties a grantor **person** to a delegated actor via a `patient`-scoped Consent. That model doesn't apply when the delegated actor is an `Organization`: the authorizing Consent for that flow is an **org-level grant, established once at client onboarding, with no `patient` field at all** — it authorizes the Organization generally, not a specific person.

Because that Consent can never satisfy the `patient` check above, `DelegatedAccessRulesManager.getFilteringRulesAsync` **skips the per-person Consent read entirely** when the actor reference is `Organization/<id>`. The upstream token-minting service verifies Person ownership and an active org-level Consent (`dataSharing` category, Treatment scope, matching `provision.actor`) before it mints the token. fhir-server then re-checks that Consent on every request at authentication time (see "Attestation Check on Each Request" below), so a revoked or expired attestation stops access without waiting for the token to expire.

Consequences of the skip:
- `hasValidConsentAsync` returns `true` unconditionally for an `Organization` actor — no database query, no ambiguous/no-consent rejection path.
- No `deniedSensitiveCategories` are derived from a Consent (there is no nested `provision.provision` to walk) — the sensitive-data exclusion filter falls back to its always-on `unclassified` exclusion only (see "Filtering of Unclassified Resources" below).
- `actor.consentPolicy` is left unset for this actor type — there is no per-person Consent reference to point at.
- The org-level Consent named in the JWT's `entitlements` claim is unrelated to this gate (`hasValidConsentAsync` never dereferences it). It's read in `AuthService.processUserInfo` at authentication time instead, for four things: the attestation check below, `purposeOfEvent` resolution, populating `agent.policy` on the AuditEvent (see below), and the allowed connection types (see "Connection-Type Filtering" below).

### Attestation Check on Each Request

On every request, `DelegatedAccessRulesManager.resolveEntitlementConsentAsync` checks each `Consent/<id>` in an `Organization` actor's `entitlements` against the token (`getOrganizationConsentRefusalReason`). It uses the Consent it already reads for the purpose codes, so there is no extra query. The checks, in order:

| Reason | Refused when |
| --- | --- |
| `consent_not_active` | `status` is not `active` |
| `provision_not_permit` | `provision.type` is not `permit` |
| `period_invalid` | a `provision.period` date is present but empty or unparseable |
| `period_not_started` | `provision.period.start` is in the future |
| `period_ended` | `provision.period.end` is in the past |
| `actor_mismatch` | no `provision.actor` is `act.reference` |

A Consent with no `provision.period` is unbounded, as the identity gateway treats it. There is no grantor check: the attestation has no `patient`. A refusal logs `Delegated Consent refused` and `Auth rejected` with the reason and is a Forbidden 403 `"User does not have valid permission for delegated access"`. The AuditEvent records `Forbidden: <reason>`, and the response does not include the reason. A Consent that cannot be read is unchanged: not found or ambiguous is a 401 (`delegated_actor_consent_not_found`), and a lookup failure is a 503.

## Building Filtering Rules

When the Consent passes the checks, the server extracts filtering rules used to **exclude sensitive categories** from delegated access.

In particular, it walks **nested provisions** under `Consent.provision.provision` and looks for `deny` provisions that contain `securityLabel` entries.

- Each `securityLabel` whose `system` matches the configured `SENSITIVE_CATEGORY_SYSTEM_IDENTIFIER` contributes a sensitive category code to an **excluded list**.
- That excluded list becomes the delegated-access filtering rules (used downstream to filter out data tagged with those sensitive categories).

### Per-resource permissions

When `ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS` is on, the same walk reads two more values into the filtering rules. Like `deniedSensitiveCategories`, both are non-enumerable, so they stay out of logs. With `ENABLE_DELEGATED_ACCESS_WRITES` on, a delegated write is checked against them; with `ENABLE_DELEGATED_READ_CONSENT_RESOURCE_PERMISSIONS` on, so is a delegated read (see "Delegated writes"). With neither on, nothing in the request path acts on them. When the extraction flag is off the rules are exactly what they were before.

- `permittedSensitiveCategories`: the sensitive category codes of `permit` provisions that carry `securityLabel` entries (the counterpart of the denied list).
- `resourcePermissions`: a `Map` from resource type to the CRUDS letters the Consent permits for it, in `c`, `r`, `u`, `s` order. The delete letter `d` is not read: a delegate is never allowed to delete, so a Consent cannot grant it.

Each resource type is its own `permit` provision under `Consent.provision.provision`:

```json
{
  "id": "class-questionnaireresponse",
  "type": "permit",
  "action": [
    { "coding": [{ "system": "https://fhir.icanbwell.com/4_0_0/CodeSystem/resource-access-permission", "code": "r" }] },
    { "coding": [{ "system": "https://fhir.icanbwell.com/4_0_0/CodeSystem/resource-access-permission", "code": "s" }] }
  ],
  "class": [{ "system": "http://hl7.org/fhir/resource-types", "code": "QuestionnaireResponse" }]
}
```

- Only `permit` provisions count. A `class` coding must be of the `http://hl7.org/fhir/resource-types` system and an `action` coding of the permission system above; the systems are matched case-insensitively. Other codings, and letters other than `c`, `r`, `u` and `s`, are ignored, `d` among them.
- Provisions that name the same resource type are combined. A resource type without a provision is not permitted.
- `Organization` actors skip the Consent lookup (see "Organization actors"), so their rules carry neither value.

## Filtering of Unclassified Resources

Resources tagged with `unclassified` in `meta.security` are **always filtered out** for delegated users, regardless of what the Consent's denied categories contain. If a resource has an `unclassified` tag under the sensitivity category system (`https://www.icanbwell.com/sensitivity-category`), it will not be returned to the delegated user.

This is enforced by always appending `unclassified` to the list of codes to exclude in the sensitive data exclusion filter.

## Applying Filtering Rules to Search Queries

When filtering rules contain denied sensitive categories, the server modifies the MongoDB search query to exclude resources tagged with those categories.

- Resources that don't contain any sensitive tag are included.
- Resources that contain sensitive tags which are not present in excluded categories are included.

### Filter Logic

The sensitive data exclusion filter is appended to the search query using `$and` composition:

```javascript
{
  $and: [
    originalQuery,
    sensitiveDataExclusionFilter
  ]
}
```

The `sensitiveDataExclusionFilter` **excludes any resource that contains at least one denied sensitive category**.

This correctly handles resources that may have **multiple** sensitive-category codings in `meta.security`: if **any** coding is denied, the entire resource is excluded.

```javascript
{
  'meta.security': {
    $not: {
      $elemMatch: {
        system: SENSITIVE_CATEGORY.SYSTEM,
        code: { $in: deniedSensitiveCategories }
      }
    }
  }
}
```

### Behavior

- If **no delegated actor** is present (normal user request): the original query is returned unchanged.
- If a delegated actor is present, resources tagged as `unclassified` are **always excluded**, regardless of whether the Consent has any denied categories.
- If **denied categories** exist: those categories are excluded in addition to `unclassified`.
- Filtering is **only applied to patient-scoped resources** (e.g., Observation, Condition). Non-patient-scoped resources (e.g., Practitioner) are not filtered.

## Connection-Type Filtering

The org-level Consent named in `entitlements` can limit which data sources a delegated actor sees, by listing connection types in `provision.securityLabel`:

```json
"provision": {
  "type": "permit",
  "securityLabel": [
    { "system": "https://www.icanbwell.com/connectionType", "code": "proa" },
    { "system": "https://www.icanbwell.com/connectionType", "code": "treatment" }
  ]
}
```

Connection-type filtering applies to **`Organization` actors only**. When `DelegatedAccessRulesManager.resolvePurposeOfEventCodesAsync` dereferences that Consent at authentication time for an `Organization` actor, it also reads these labels and sets `actor.allowedConnectionTypes`. The same Consent read serves both, so there's no extra query. Then, for patient-scoped resources, `SearchManager` calls `DataSharingManager.updateQueryForDelegatedAccessConnectionTypes` right after the sensitive-data exclusion. That ANDs on:

```javascript
{
  'meta.security': {
    $elemMatch: {
      system: 'https://www.icanbwell.com/connectionType',
      code: { $in: allowedConnectionTypes }
    }
  }
}
```

### Behavior

| Consent `provision.securityLabel` | `actor.allowedConnectionTypes` | Result |
|---|---|---|
| No `connectionType` label | `[]` | Nothing connection-typed is returned (fail closed) |
| One or more valid `connectionType` labels | the codes | Only resources tagged with one of those connection types are returned |
| A `connectionType` label with a missing or empty code | `[]` | Nothing connection-typed is returned (fail closed; a warning is logged with the Consent id) |

- **`Person` is not filtered.** Person resources carry no connection-type tag, and patient scope already limits `Person` to the token's linked Persons. So `Person/$everything` still returns the client Person.
- **Untagged resources are excluded** once a label is present, including the client's own Patient and its data.
- An empty allowed list returns the impossible query (`_uuid: '__invalid__'`) rather than an empty `$in`, because `MongoQuerySimplifier` drops an empty `$in` and the filter would then match every connection type.
- If no Patient survives the filter, `Person/$everything` returns an empty bundle, because the top-level query runs on `Patient`.
- If `entitlements` names several Consents, the allowed list is the union of their codes.
- An `Organization` actor with no Consent in `entitlements` (so no allowed list at all) also gets no data.
- A `RelatedPerson` actor is never filtered by connection type, even when its `entitlements` names a `Consent/<id>`: `allowedConnectionTypes` is not set for it, and `updateQueryForDelegatedAccessConnectionTypes` returns the query unchanged for any non-Organization actor.

## Operation Access Control

By default a delegated user can only read. Access is enforced by `OperationAccessManager` which delegates to `DelegatedAccessManager.verifyAccess`, at the top of the operation handler, before the request is parsed. With `ENABLE_DELEGATED_ACCESS_WRITES` on (see "Delegated writes" below), a `RelatedPerson` delegate can also create, update, patch and `$merge`.

| Allowed | Allowed only for a delegated write (see below) | Denied |
|---------|--------|--------|
| `search` | `create` | `remove` |
| `searchById` | `update` | `remove_by_query` |
| `everything` | `patch` | `history` |
| `graph` | `merge` | `historyById` |
| `graphql v1 queries` | | `searchByVersionId` |
| `graphql v2 queries`| | `graphql mutation` |
| | | any request with the `DELETE` method (including `DELETE ...$graph`) |

Any denied operation returns **403 Forbidden**. GraphQL mutations return an error in the GraphQL response body. `$import` stays refused for a delegate.

The gate refuses in this order, and the first match wins. Each refusal is a 403 and is logged and counted with the reason shown:

| # | Refusal | Reason |
|---|---------|--------|
| 1 | The operation is neither a read operation nor one of `create`, `update`, `patch`, `merge` | `operation_not_allowed` |
| 2 | The request method is `DELETE` | `delete_refused` |
| 3 | A write, and `ENABLE_DELEGATED_ACCESS_WRITES` is off | `writes_disabled` |
| 4 | A write, and the actor is an `Organization` | `organization_actor_write` |

An `Organization` actor is also limited to `DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS` (see below). That refusal is not recorded as a delegated access decision.

### Organization actors

By default an `Organization` actor can only call **`Person/<id>/$everything`**. `DelegatedAccessManager.verifyAccess` rejects every other REST operation and resource type with 403, including `Patient/$everything`, the proxy-patient form `Patient/person.<id>/$everything`, search, read and `$graph`.

The allowed list is set by `DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS`: comma-separated `<ResourceType>:<operation>` pairs, where `*` matches any resource type. The operation names are the ones `fhirOperationsManager` passes to `verifyAccess` (`everything`, `search`, `searchById`, `graph`). The default is `Person:everything`.

```bash
# Person $everything plus Observation search
DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS=Person:everything,Observation:search
```

- This list can only narrow the read operations above. A write such as `Person:create` is still rejected, whether or not delegated writes are on.
- Connection-type filtering still applies to every allowed operation.
- The GraphQL v1, GraphQL v2 and MCP routers reject `Organization` actors with 403 whatever this list says (`forbidForUserTypes` with `DELEGATED_ACCESS.ORGANIZATION_ACTOR_USER_TYPE` in `src/app.js`). `AuthService.processForDelegatedActor` sets `actor.isOrganizationActor` once at authentication, and every Organization-actor check reads that flag.

## Delegated writes

Delegated writes are behind `ENABLE_DELEGATED_ACCESS_WRITES` (default off). With it off, every delegated create, update, patch and `$merge` is a 403 `writes_disabled`, as before.

### Flags that need the extraction flag

When `ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS` is off, `ENABLE_DELEGATED_ACCESS_WRITES` and `ENABLE_DELEGATED_READ_CONSENT_RESOURCE_PERMISSIONS` are ignored (both read as off), because there would be no per-resource Consent rules to check against. The server starts normally and logs a warning at startup that names the flags that are on but ignored. The effective values come from the `ConfigManager` getters, and the warning is `DelegatedAccessManager.logIgnoredConfiguration`, called from `src/app.js`.

### Which operations can write

Only `create`, `update`, `patch` and `merge`; every write runs on the shared write pipeline (`docs/specs/unified-write-pipeline.md`). Delete (`remove`, `remove_by_query`, `DELETE ...$graph`), history, GraphQL mutations, `$import` and any write by an `Organization` actor stay refused.

### Checks for a delegated write, in order

1. **Operation gate** (above): `DelegatedAccessManager.verifyAccess`, before the operation runs.
2. **Scope letter**: the token's SMART v2 scope must carry the letter for the operation on the resource type (`c` for create, `u` for update, patch and `$merge`). A miss is `scope_missing`. Inside `isScopesValidAsync` this evaluation runs after the Consent decision in step 3, so a request that fails both is labelled with the Consent reason.
3. **A resource type a delegate can write**: the allow mapping `src/utils/delegatedWriteFilterParams.json` lists the types a delegate may write, each with the filter parameter names it accepts. A `c` or `u` letter on any other type is dropped as the Consent is read, so the write is `resource_type_not_permitted` whatever the Consent grants. Reads of those types are unaffected.
4. **Consent decision**: `ScopesValidator.isScopesValidAsync` finds the Consent, then calls `DelegatedAccessRulesManager.decideResourceAccess`. The Consent's letters for the resource type must contain every requested letter. A resource type with no entry is `resource_type_not_permitted`; no valid Consent (none found, inactive, outside its period, or ambiguous) is `no_consent`.
5. **Stored-label check**: the `delegatedAccessCheck` step of the write pipeline (see below).
6. **Patient filter on the write letters**: when the Consent filters `c` or `u` by patient, the stored and the incoming resource, or the built document of a patch or `$merge`, must name only the listed patients (see "Patient filter on a write letter").
7. **Sensitivity labels on the saved document** (not a refusal; see below).

### The one decision function

`DelegatedAccessRulesManager.decideResourceAccess({ filteringRules, resourceType, accessRequested })` returns `{ allowed, reason }`. It allows the access when the Consent's letters for the resource type contain every requested letter; a type with no entry, or rules without `resourcePermissions`, is refused. Reads and writes both reach it through `isScopesValidAsync`:

| Requested letters | Applied when |
|-------------------|--------------|
| `c`, `u`, `d` (writes) | always, for a `RelatedPerson` delegate |
| `r`, `s` (reads) | `ENABLE_DELEGATED_READ_CONSENT_RESOURCE_PERMISSIONS` is on |

A requested `d` is checked like any other letter and always fails, because the Consent's letters never carry `d`. Delete is refused earlier anyway, by the operation gate.

An `Organization` actor has no per-person Consent and is exempt from the letters check. With the read flag off, reads are exactly as before.

### Stored-label check (`delegatedAccessCheck` step)

The write pipeline has a step, `delegatedAccessCheck`, that runs once for the batch after `validateNewResource` and before `accessBeforeBuild`. It does nothing for a request that is not from a delegated user, and no profile can turn it off. For a delegated request, it refuses an update, patch or `$merge` item whose stored resource carries a label the Consent does not allow, failing that item at the access stage with a 403. A create has no stored resource and skips it; the step removes the sensitivity labels the delegate sent on it instead.

For PUT and `$merge` the stored resource is looked up by `_uuid` without the caller's scopes (only PATCH uses the access-filtered search), so the step first runs the same access and patient scope check as `accessBeforeBuild` (`ScopesValidator.isAccessToResourceAllowedByAccessAndPatientScopes`) on a deep copy of the stored resource. A stored resource the caller may not access is left to `accessBeforeBuild`, which refuses it with its normal access text, and no delegated decision is logged or counted for it. A refusal therefore never tells whether another grantor's resource exists or carries a sensitivity label. Because only accessible items are decided, the decision metric counts delegated decisions, not write outcomes: an item the step allows may still be refused later.

For each `sensitivity-category` label on the stored resource, in order of the labels, the first that refuses decides:

| Stored label | Reason |
|--------------|--------|
| `unclassified` | `unclassified_stored` |
| a code the Consent denies | `sensitive_label_denied` |
| a code the Consent neither permits nor denies | `sensitive_label_not_permitted` |

The resource type does not matter: when every label passes, the update is allowed, and on a type that is not tagged `unclassified` on write (not in `UNCLASSIFIED_TAGGING_RESOURCES`) it keeps the stored labels (see below).

A stored resource with no sensitivity label is allowed. A delegate with no Consent has every item it may access refused with `no_consent`. A refused `$merge` entry is reported in that entry's `operationOutcome` and the request stays 200.

### Patient filter on a write letter

An `action` of a per-resource `permit` provision can limit its write letters (`c`, `u`) to some patients with the extension `https://fhir.icanbwell.com/4_0_0/StructureDefinition/resource-access-permission-filter`:

```json
{
  "coding": [{ "system": "https://fhir.icanbwell.com/4_0_0/CodeSystem/resource-access-permission", "code": "c" }],
  "extension": [{
    "url": "https://fhir.icanbwell.com/4_0_0/StructureDefinition/resource-access-permission-filter",
    "valueExpression": {
      "language": "application/x-fhir-query",
      "expression": "QuestionnaireResponse?patient:exact=Patient/<uuid>,Patient/person.<uuid>"
    }
  }]
}
```

- An action with no extension is not filtered. A filter on `r` or `s` is not read.
- The expression names the entry's resource type and one parameter with the `exact` modifier, which is the only modifier accepted. It is what the check does: the patients the filter lists are compared with the ones the resource names, as written. A listed proxy patient is never expanded into the patients its person links to, a listed patient never reaches its person's proxy, and no `Person.link` is followed on either side. The types a delegate may write, and the parameter names each accepts, are the allow mapping in `src/utils/delegatedWriteFilterParams.json`:

| Resource type | Parameters a filter may use | Field matched |
|---|---|---|
| `Appointment` | `patient`, `actor` | `participant.actor.reference` |
| `CareTeam` | `patient`, `subject` | `subject.reference` |
| `DocumentReference` | `patient`, `subject` | `subject.reference` |
| `Patient` | `_id`, `id` | `id` |
| `Person` | `_id`, `id` | `id` |
| `QuestionnaireResponse` | `patient`, `subject` | `subject.reference` |
| `RelatedPerson` | `patient` | `patient.reference` |
| `Task` | `patient`, `subject` | `for.reference` |

  Patient and Person are matched on their own id, so their filters list ids rather than references. No clinical
  observation type is on the list: a delegate writes the resources of the patient's own care, such as its
  appointments, documents and tasks, not its clinical record. Every other resource type is refused for a delegated write, with or without a filter: the mapping is the one place that decides both which types a delegate writes and what its filter may say. Adding a type means adding it there, with a parameter the FHIR search parameters define on the field `PatientFilterManager` maps for it, which a unit test checks.
- A reference field takes `Patient/<uuid>` and the proxy `Patient/person.<uuid>` together in one list, each with or without a `|<sourceAssigningAuthority>` suffix. Every value is read into the patient to compare with the same way the server reads that reference off a resource: an id it takes for a uuid compares as itself with the authority dropped, and any other id compares as the v5 uuid derived from `<id>|<sourceAssigningAuthority>`, so `Patient/12345|client` names the patient whose `_uuid` comes from that pair. `isUuid` finds a uuid anywhere in an id, so a prefixed id such as `person.<uuid>` or any other `<prefix>.<uuid>` is one the server keeps verbatim, and so does the filter. A source id with no authority is refused, since it would name one patient in every tenant holding that id. A proxy matches only a proxy that is listed.
- Every Patient reference in the resource must be in the list and there must be at least one. References to other types are ignored, and so is a reference whose type is not `Patient` at all, a misspelled `Patients/<uuid>` among them: a resource whose only reference is one of those names no patient and is refused, rather than being saved under a reference the delegate could never read back. On an update the stored resource and the incoming resource must both satisfy it; on a patch or `$merge` the built document must.
- The filter is checked on top of the patient scope checks.
- A filter that cannot be used (wrong language, another resource type, unsupported type, parameter, modifier or value, more than one parameter or extension, or a letter filtered in one action and not in another) is logged and the letter is not permitted. A write that does not satisfy the filter is a 403 with the reason `write_filter_not_satisfied`.

### Writes of the delegate's own Consent

A delegate can never create or change the Consent that grants it its permissions, whatever letters that Consent grants for `Consent`. A write is refused with a 403 and the reason `own_consent_write` when the Consent it writes has a category coding in the consent-category system whose code is one of `DATA_SHARING_ACCESS_CONSENT_CODES`, the definition the Consent lookup uses (`DelegatedAccessRulesManager.isDataSharingAccessConsent`). The refusal covers a create, an update, a patch and a `$merge`, including a write that turns another Consent into one of that category or takes the category off one. The `delegatedAccessCheck` step checks the incoming resource and a stored resource the caller may access; it never looks at a stored resource the caller may not access. A PATCH body is not a resource, and a smart `$merge` combines the elements of the stored and the incoming resource, so for those two the `accessOnResult` step checks the built document. Any other Consent category follows the per-resource letters only.

### Sensitivity labels on what is saved

A delegate cannot choose the sensitivity labels of what it saves.

- **Tagged types** (`UNCLASSIFIED_TAGGING_RESOURCES`). The saved document carries exactly one sensitivity label, `unclassified`, as for every caller whose suppress header is not honoured (a delegate's never is): `UnclassifiedSensitivityTagHandler` replaces every sensitivity-category entry with it. This runs on the document the pipeline builds, so it covers create, update, patch and `$merge` (including a smart merge, which would otherwise keep the stored labels), and a label the delegate read and sends back is dropped like any other whenever a version is written. Labels are never a difference: an update, patch or `$merge` whose content matches the stored document writes no version, whatever labels the delegate sends, so the stored labels stay, as for every caller whose header is not honoured. See [unclassifiedDataTagging.md](unclassifiedDataTagging.md).
- **Other types, update.** An update, patch or `$merge` onto a stored resource keeps the stored resource's sensitivity labels: `ResourceMerger.overWriteNonWritableFields` replaces every sensitivity-category entry of the update with the stored ones, so a label the delegate adds, changes or drops is not saved, and no `unclassified` is added. One delegate's edit therefore never drops a label that hides the resource from another delegate of the same grantor.
- **Other types, create.** The `delegatedAccessCheck` step removes the sensitivity labels the delegate sent, so the new resource is saved with none.

### `x-suppress-unclassified-tag`

`PreSaveOptions.fromRequestInfo` is the one place the header is read. It is honoured only when the token is not a user token, is not delegated, and has `access/*.*` or its v2 form `access/*.cruds` in its scopes. For every other caller, including a patient token, the header is ignored: the write goes ahead, a tagged type is saved with only `unclassified` and there is no 403. This narrows the header for all callers, not only delegates.

### Audit, logs and metric

- **Audit.** Every delegated write attempt, allowed or refused, produces an AuditEvent with the two agents (the patient with `requestor: false`, the actor with `requestor: true`). On an allowed write, and on a refusal after the Consent lookup, `agent.policy` is the looked-up `Consent/<id>?version=<n>`: the lookup overwrites the reference taken from the token's `entitlements`. A refusal at the gate, before any lookup, audits the bare `Consent/<id>` from the token, or no policy when the token has none. A refusal that throws (the gate, or a refused create, update or patch) reaches the route's error audit, which writes a Security Alert AuditEvent. A refused `$merge` entry does not throw, so `WriteAuditor` writes one error AuditEvent (403) for each entry refused, next to the 400 and 413 entries, so a refused entry can be found by its id.
- **Log.** One structured line per decision, `Delegated access decision`, with `decision` (`allow` or `refuse`), `reason`, `resourceType`, `operation` (`read` or `write`), `accessRequested`, `actorReference` and `consentPolicy` (the Consent id and version). A refusal is logged at `info`, an allow at `debug`. It never carries a token, scope list, Consent content or resource content.
- **Metric.** `fhir_delegated_access_decision_total`, a counter with the labels `decision` (`allow`, `refuse`), `reason` (`none` for an allow), `resource_type` and `operation` (`read`, `write`). The actor and the Consent id are never labels. Both come from one helper, `recordDelegatedAccessDecision` (`src/utils/delegatedAccessDecisionRecorder.js`), so no call site builds its own log or label set.
- **Reasons.** `writes_disabled`, `operation_not_allowed`, `delete_refused`, `organization_actor_write`, `no_consent`, `scope_missing`, `resource_type_not_permitted`, `sensitive_label_denied`, `sensitive_label_not_permitted`, `unclassified_stored`, `own_consent_write`, `write_filter_not_satisfied`. The vocabulary also has `consent_not_active`, but it is not emitted yet: the Consent query cannot tell an inactive or expired Consent from none, so every no-match, and an ambiguous Consent, is recorded as `no_consent`.
- **Where a decision is recorded.** Gate refusals in `DelegatedAccessManager.verifyAccess`; Consent and scope refusals, and the allow of a read, in `isScopesValidAsync`; the stored-label decision, and the allow of a write, in the `delegatedAccessCheck` step. A write's allow is recorded only by the step, so a write is never counted twice.

## Redis Caching

Redis response caching is **disabled** for delegated users. The `$everything` and `$summary` operations skip both cache reads and writes when the requesting user is a delegated actor.

## Audit Logging
When a delegated actor is present, the audit event contains **two agents**:
- **Patient agent** (`requestor: false`): the patient on whose behalf the action is performed (`Patient/person.<personId>`)
- **Delegated actor agent** (`requestor: true`): the actor from `act.reference`

The `source.observer` references the delegated actor.

### Purpose of Event (Entitlements)

If the delegated user's JWT carries an `entitlements` array, its purpose-of-use codes are set on `context.purposeOfUse` during authentication and then surface as `purposeOfEvent.coding` on the two-agent AuditEvent. `entitlements` supports three shapes:

1. **Legacy: bare v3-ActReason code(s)** — e.g. `"entitlements": ["FAMRQT"]`. Each code is copied through **as-is**, with no validation or mapping, and becomes one `purposeOfEvent[].coding[]` entry. A `RelatedPerson` token of this shape authenticates but every request is refused with 403, because it names no Consent.
2. **`RelatedPerson` actor: Consent reference plus code(s)** — e.g. `"entitlements": ["Consent/<uuid>", "FAMRQT"]`. During authentication, `AuthService.processUserInfo` calls `DelegatedAccessRulesManager.resolvePurposeOfEventCodesAsync`, which replaces the `Consent/` entry with that Consent's `provision.purpose[].code` values and copies the bare codes as-is, so `purposeOfEvent` carries the Consent's purpose codes and `FAMRQT`. The per-request check reads the same Consent again (see "Delegated Actor Consent Read" above). A Consent named by sourceId, with an authority, or more than one `Consent/` entry is not read at authentication: `purposeOfEvent` carries only the bare codes, and every request is refused with 403.
3. **`Organization` actor: Consent reference** — e.g. `"entitlements": ["Consent/<id>"]`. The entry points at the org-level `Consent` created during client onboarding. An `Organization` token may instead carry bare codes (shape 1); they are copied to `context.purposeOfUse` as-is, with no check against an allowed list. During authentication, `AuthService.processUserInfo` detects the `Consent/<id>` shape and calls `DelegatedAccessRulesManager.resolvePurposeOfEventCodesAsync` to dereference the `Consent`, substituting its `provision.purpose[].code` values in place of the raw reference before it is ever stored on `context.purposeOfUse`. A bare-code `entitlements` array skips this resolution entirely and stays synchronous.

**If the Consent named in an `Organization` actor's `entitlements` cannot be resolved** (deleted or wrong id; a transient DB error is a 503 instead), authentication fails closed: `processUserInfo` rejects with `done(null, false, { reason: 'delegated_actor_consent_not_found' })` (401), the same way any other malformed/unverifiable claim is rejected. This is a fail-closed change from an earlier iteration that silently proceeded with an empty `purposeOfEvent` — a `Consent/<id>` entitlement is supposed to be verifiable proof of a purpose, so failing to verify it now denies the request rather than degrading quietly. **For a `RelatedPerson` actor** the same case is refused with 403 `"User does not have valid permission for delegated access"`, never 401. Either refusal writes one error AuditEvent on every route with the two delegated agents: the grantor (`requestor: false`) and the actor (`requestor: true`), with the `Consent/` reference that could not be found as the actor's `agent.policy` (`resolvePurposeOfEventCodesAsync` records it as `actor.unresolvedConsentReference`; the token's first reference is used if none was recorded). No token or Consent content is recorded. The 401 records `Invalid Token: delegated_actor_consent_not_found`, the 403 `Forbidden: delegated_actor_consent_not_found`. This is distinct from "the Consent was found but has no `provision.purpose` codes," which still just produces an empty `purposeOfEvent` on an otherwise-successful request (a data-quality issue, not an authorization failure).

In every case the resulting codes are rendered into `purposeOfEvent[].coding[]` with `system` always `http://terminology.hl7.org/CodeSystem/v3-ActReason`. If the JWT has no `entitlements` array (or it is empty), or a resolved Consent has no purpose codes, `purposeOfEvent` is omitted from the audit event.

### Consent Policy (agent.policy)

Separately from `purposeOfEvent`, a successfully-resolved `Consent/<id>` entitlement is also recorded as-is (the raw reference, not dereferenced further) on `context.actor.consentPolicy`, and `AuditLogger.buildAgents` surfaces it as the delegated actor agent's `agent.policy` — FHIR's designated slot for "the specific patient consent, guarantor funding, etc." that authorized the event. For a `RelatedPerson` actor, `hasValidConsentAsync` overwrites it with `Consent/<uuid>?version=<n>` when the per-request check passes. A refused request keeps the raw reference, so its error AuditEvent still names the Consent the token claimed.

For example, a JWT with `"entitlements": ["FAMRQT"]` produces:

```json
"purposeOfEvent": [
  {
    "coding": [
      {
        "system": "http://terminology.hl7.org/CodeSystem/v3-ActReason",
        "code": "FAMRQT"
      }
    ]
  }
]
```

A JWT with `"entitlements": ["Consent/consent-uuid-123"]`, where that Consent has `provision.purpose: [{ "system": "http://terminology.hl7.org/CodeSystem/v3-ActReason", "code": "TREAT" }]`, produces the same shape but with the Consent's code substituted in:

```json
"purposeOfEvent": [
  {
    "coding": [
      {
        "system": "http://terminology.hl7.org/CodeSystem/v3-ActReason",
        "code": "TREAT"
      }
    ]
  }
]
```

## Local Testing

### Generate a delegated access token

```
curl --request POST \
  --url http://localhost:8080/realms/master/protocol/openid-connect/token \
  --header 'content-type: application/x-www-form-urlencoded' \
  --data client_id=bwell-client-id \
  --data client_secret=bwell-secret \
  --data 'username=delegated-patient@example.com' \
  --data password=password \
  --data grant_type=password \
  --data 'scope=patient/Patient.read patient/Practitioner.write patient/MedicationStatement.read access/*.read patient/Consent.* patient/Condition.* patient/Observation.read'
```

The generated token will contain:
```json
{
  "clientFhirPersonId": "4100e07d-60a8-48b3-840f-8b64e1f7fa16",
  "clientFhirPatientId": "dc75150f-892c-4a34-b9b9-2b21223a21d3",
  "act": {
    "reference": "RelatedPerson/36265db4-0da2-4436-b4e8-85bf7e52a425",
    "sub": "46265db4-0da2-4436-b4e8-85bf7e52a426"
  },
  "entitlements": ["Consent/5c3e8a71-2f4d-4b9a-8e6c-1d7f0a9b3c25", "FAMRQT"]
}
```

A `Consent` with that exact `id` must exist before the token is used, or every request is refused with 403. It must pass
the checks in "Delegated Actor Consent Read" above: `patient.reference` = `Patient/person.<clientFhirPersonId>` and
`provision.actor.reference` = the `act.reference` above.

### Generate a delegated access token (Organization actor)

```
curl --request POST \
  --url http://localhost:8080/realms/master/protocol/openid-connect/token \
  --header 'content-type: application/x-www-form-urlencoded' \
  --data client_id=bwell-client-id \
  --data client_secret=bwell-secret \
  --data 'username=delegated-org-client@example.com' \
  --data password=password \
  --data grant_type=password \
  --data 'scope=patient/Patient.read patient/Observation.read patient/Condition.read access/*.read'
```

The generated token will contain:
```json
{
  "clientFhirPersonId": "0b2ad38a-20bc-5cf5-9739-13f242b05892",
  "clientFhirPatientId": "22aa18af-af51-5799-bc55-367c22c85407",
  "act": {
    "reference": "Organization/50d67a31-af1f-4f30-8d41-51e90a5054fa",
    "sub": "client-abc"
  },
  "managingOrganization": "50d67a31-af1f-4f30-8d41-51e90a5054fa",
  "entitlements": ["Consent/8e4a1f26-3c9d-4b7e-9a02-6f1d5c8b2e90"]
}
```

A `Consent` with that exact `id` (org-level, no `patient` field, `provision.actor.reference` = the same `Organization/<id>` as `act.reference`, `provision.purpose` carrying the code you expect to see on the audit event, and optionally `provision.securityLabel` connection types to test connection-type filtering) must actually exist before generating the token -- an unresolvable `Consent/<id>` entitlement now fails authentication closed (401, `delegated_actor_consent_not_found`) rather than just producing an empty `purposeOfEvent`.

## Composition Sensitive Section Filtering

When `ENABLE_DELEGATED_ACCESS_DETECTION` is enabled and the user is a `delegatedUser`, the server removes Composition sections whose sensitivity codes are **denied by the actor's Consent**.

The denied categories come from the Consent's nested `deny` provisions (`securityLabel` entries), pre-loaded onto `actor._filteringRules.deniedSensitiveCategories` by `DataSharingManager`.

**Behavior:**
- Sections with sensitivity codes in the Consent's denied list are removed
- The hardcoded `unclassified` sensitivity code is **always** folded into the denied set as well,
  regardless of what the grantor's Consent actually denies — mirroring the query-level exclusion in
  `DataSharingManager.updateQueryForDelegatedAccessSensitiveData`. This fold-in happens in
  `CompositionSectionFilterEnrichmentProvider.getDeniedSensitiveCategorySet`, not in the shared
  `filterCompositionSensitiveSections`/`shouldRemoveSection` utility itself, which stays a pure
  denylist-membership check.
- If a section has multiple `code.coding` entries and **any** matches a denied code, the section is removed
- Filtering is recursive — nested sections (`section.section`) are checked at every level
- If a parent section itself is sensitive, the entire section (including all children) is removed
- If actor has no `_filteringRules`, sections are returned unchanged

Filtering happens at the **enrichment level** via `EnrichmentManager`, across all read paths (search, searchById, searchByVersionId, history, everything, graph).

## Config

- `ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS`: true/false, default `false`. When `true`, the delegated filtering rules also carry `permittedSensitiveCategories` and `resourcePermissions`, read from the Consent (see "Per-resource permissions"). Only applies while `ENABLE_DELEGATED_ACCESS_DETECTION` is on.
- `ENABLE_DELEGATED_ACCESS_WRITES`: true/false, default `false`. When `true`, a `RelatedPerson` delegated token can create, update, patch and `$merge`, bounded by the token's v2 letter scopes and the Consent's per-resource letters. When `false`, every delegated write is a 403. Ignored (read as off) while `ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS` is off. See "Delegated writes".
- `ENABLE_DELEGATED_READ_CONSENT_RESOURCE_PERMISSIONS`: true/false, default `false`. When `true`, a `RelatedPerson` delegated read (`r`, `s`) also needs the Consent's letters for the resource type, through the same decision function as a write. When `false`, reads are not restricted by the Consent's letters. Ignored (read as off) while `ENABLE_DELEGATED_CONSENT_RESOURCE_PERMISSIONS` is off.
- `ENABLE_DELEGATED_V2_SCOPES_ONLY`: true/false, default `false`. When `true`, a `RelatedPerson` delegated token keeps only SMART v2 letter scopes (for example `patient/Observation.rs`); v1 `.read`, `.write` and `.*` scopes on `patient/`, `user/`, `access/`, `system/` and `admin/` are dropped. A token left with no `patient/` scope is refused with 401. `Organization` actors and tokens without a delegated actor are unchanged. Turn it on together with `ENABLE_SMART_V2_CRUDS_SCOPES`. If that flag is off, the delegate passes login but every request is 403. Only applies while `ENABLE_DELEGATED_ACCESS_DETECTION` is on.
- `DELEGATED_ORGANIZATION_ACTOR_ALLOWED_OPERATIONS`: `<ResourceType>:<operation>` pairs an `Organization` actor may call (default `Person:everything`). See "Organization actors" above.
- `ENABLE_DELEGATED_ACCESS_DETECTION`: true/false — **gates the entire delegated access flow**, including Composition section filtering. When `false`, the `act` claim in the JWT is completely ignored. When `true`, the server parses the `act` claim, validates it, detects the delegated actor, performs consent lookups, applies filtering rules (including Composition section filtering), copies any JWT `entitlements` into `context.purposeOfUse` (recorded as `purposeOfEvent` on the audit event), and generates two-agent audit events. Invalid `act` formats result in 401 Unauthorized.
