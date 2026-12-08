# Patient Data View Control

A user can hide specific resources (for example the records from one data connection) with a
data view control Consent. Every resource the Consent references is left out of what the user
reads, on every read path the user can use.

## Who it applies to

- **User tokens** (patient-scoped tokens with a person id) whose Person's owner is listed in
  `CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL`. The owner is the Person's `owner` security tag.
  Users of other clients are unaffected, and with no client listed the feature is off.
- **Service and admin tokens are not filtered.** Pipelines, deletion and other internal flows need
  the full record. A service reading on a user's behalf can opt in on Person `$everything` with
  `_applyDataViewControl=true`; the Person in the URL is then filtered as the user would be. See
  [patientEverything.md](patientEverything.md#_applydataviewcontrol) and
  `docs/adr/0006-service-token-opt-in-for-data-view-control-on-person-everything.md`.

## Format of the Consent

- `status`: `active`. A Consent with any other status (`inactive`, `draft`, `rejected`,
  `entered-in-error`, ...) hides nothing. Only `active` Consents apply by design, as in the other
  Consent lookups, so setting a Consent to another status withdraws its block (see the ADR linked
  above).
- `category.coding` contains:
```
{
  "system": "http://www.icanbwell.com/consent-category",
  "code": "dataConnectionViewControl"
}
```
- `patient.reference`: the user's [proxy patient](proxyPatient.md), `Patient/person.<person uuid>`.
- `provision.data[].reference.reference`: each resource to hide, as `<ResourceType>/<id>`. The id
  can be the resource's uuid or its source id.
- A hidden DocumentReference also hides the Binary resources its `content[].attachment.url` points
  at. A Binary is read by its own `securityContext`, not through its DocumentReference, so without
  this the content of a deleted document would still be returned. The DocumentReference is read under
  the caller's own scope, like the Consent. A hidden DocumentReference that scope cannot see (another
  access tag, or the restricted tag) is not found, so its Binary is not hidden.

All of the Person's active view control Consents apply, whichever patient they name in
`provision.actor`.

Example Consent:
```
{
  "resourceType": "Consent",
  "id": "924c184e-b830-550b-9296-6480ac5a2df2",
  "meta": {...},
  "status": "active",
  "scope": {
    "coding": [
      {
        "system": "http://terminology.hl7.org/CodeSystem/consentscope",
        "code": "patient-privacy"
      }
    ]
  },
  "category": [
    {
      "coding": [
        {
          "system": "http://www.icanbwell.com/consent-category",
          "code": "dataConnectionViewControl"
        }
      ]
    }
  ],
  "patient": {
    "reference": "Patient/person.f31193f4-95c0-4218-aa7d-a4dc86f4860a"
  },
  "provision": {
    "actor": [
      {
        "id": "Patient/3c776efa-e42f-4351-a850-fdc203a2bf5f",
        "role": {
          "coding": {
            "code": "dependents"
          }
        },
        "reference": {
          "reference": "Patient/3c776efa-e42f-4351-a850-fdc203a2bf5f"
        }
      }
    ],
    "data": [
      {
        "id": "4c4b97e8-29cf-58db-9edd-f8136d19ceb2",
        "meaning": "instance",
        "reference": {
          "reference": "Encounter/24753e41-956d-4c4a-86f4-130920d7ea68"
        }
      }
      //...any more excluded resources
    ]
  }
}
```

With this Consent, the user's reads never return `Encounter/24753e41-956d-4c4a-86f4-130920d7ea68`.

## Read paths

| Path | Behaviour |
|---|---|
| REST search (array, `_bundle`, streaming, ndjson) | the hidden resources are left out |
| REST read-by-id | a hidden resource is a 404, identical to a missing one |
| GraphQL v1 (`/$graphql`) and v2 (`/$graphqlv2`) | left out, including nested reference resolution |
| GraphQL v1 mutations (`updateGeneralPractitioner`, the CareTeam mutation) | the resource to change is looked up with the filter, so a hidden one is reported as not found and is not changed |
| `/mcp` search tools | left out |
| REST PATCH | a hidden stored resource is a 404, identical to a missing one, and nothing is written. A PATCH by a source id drops hidden matches before the multiple-match check |
| REST PUT | a hidden stored resource is a 404 and nothing is written, but a missing id is created, so a PUT still shows that a hidden id exists. A PUT to a hidden id is never turned into a create |
| `$merge` | a hidden stored resource gets a not-found entry and is not merged (a missing id is created, so `$merge` also shows that a hidden id exists); the other entries of the request are unaffected. A failed Consent lookup fails the request with a 5xx and never writes a hidden resource. On the old path nothing from the request is written, because writes are held until every entry is checked. A streamed `$merge` commits in batches, so a request that spans several batches can have committed earlier batches before the lookup fails |
| `$import` | not checked. Bulk import refuses patient-scoped tokens (the only tokens treated as a user's), so no request reaches it as a user. The range worker has no person id to check against, so it refuses a user token rather than write without the check |
| PATCH and PUT responses for a Composition | sections that reference a hidden resource are removed, as on a read |
| Patient and Person `$everything` | left out, including responses served from the Redis cache |
| `$graph` | left out of every link query: the start resource, forward links and reverse links |
| `$summary` | left out (it is built on the same graph), and so are Compositions the Consent hides and Composition sections that point at a hidden resource |
| Composition sections | see below |

Not filtered:
- History and version reads (`_history`): rejected for user tokens, so they can't return a hidden
  resource.
- `_include` and `_revinclude`: accepted but not implemented, so no search returns included
  resources. If they are implemented, the included resources need this filter too (a test fails
  when that happens).

REST DELETE has no data view control check. A user token with delete scope can delete a resource the
Consent hides, by id or by search, and a search-based DELETE can match hidden resources. The response
is only a count, so no content is returned, but a count of 1 for a hidden id shows that it exists.
Deleting an extended Group also deletes its members. Treat DELETE as unprotected until a check is added.

A unit test (`06d_patientDataViewControlConsent.test.js`) lists every call to the search operations
that read paths end in, and requires each to apply the filter or name why it skips it. A new read
path fails that test until someone decides.

The filter is added to the query as an `_id:not` of the hidden ids. A caller's own `_id:not` is
kept alongside it.

## Composition sections

A Composition section with an `entry` that references a hidden resource is removed, whether the
entry uses the uuid or the source id. The whole section goes, because its narrative and other
entries describe the hidden resource. So a section that mixes hidden and visible resources is
removed too.
- Nested sections are judged on their own entries: a hidden child is removed and its parent stays.
- The Composition itself is still returned, without `section` if every section was removed.
- Compositions in `contained` are filtered the same way.
- An entry that is an absolute URL (`https://host/fhir/CarePlan/<id>`, with or without `/_history/<v>`)
  is matched by its trailing `Type/id`, the same as a relative reference.
- When any section was removed, the Composition's top-level `text` is removed too, and so is the
  `text` of a kept section that held a removed child, because a narrative is usually generated from
  the sections and can still describe the hidden resource. Sections that lost nothing keep their `text`.
- Writes are not filtered, only the write response is. A user's PATCH or PUT of a Composition applies to
  the stored Composition with all its sections. A JSON Patch `/section/N` index taken from a filtered
  read can hit a different stored section (including a hidden one), and a GET, modify, PUT round trip
  removes the hidden sections from storage.
- A section's `entry` and its `focus` are checked. Other references on the Composition
  (`subject`, `author`, `event.detail`, ...) are not checked.

This applies on every path above, including `_elements`, and to `$everything` responses replayed from the
Redis cache.

## Loading the Consent

The Consent is looked up once per request, however many resolvers or queries the request runs,
and only for users of enrolled clients. The lookup uses the `consent_of_linked_person`
`{status, patient._uuid}` index.

A replayed `$everything` response from the Redis cache is filtered with the Consent as it is when
the response is replayed: hidden resources are dropped, and so are the Composition sections that reference them.
This holds even when the response was cached before the Consent was written or before the client
was enrolled in `CLIENTS_WITH_DATA_CONNECTION_VIEW_CONTROL`. Each user has their own cache entry,
including for a Patient linked to more than one user, so one user's Consent never shapes
another user's response.

Saving a dataConnectionViewControl Consent invalidates the Person's own `$everything` cache
(`Patient/person.<id>`) and the cache of `Patient/<id>/$everything` for every Patient linked to that
Person, so what the Consent hides or un-hides, including the resources reached only through a hidden
one (such as the Binary of a hidden DocumentReference), shows up on the next request. The Patient
caches are cleared on a best-effort basis: if the lookup of the linked Patients fails, the Consent
write still succeeds and those entries expire after `EVERYTHING_CACHE_TTL_SECONDS` (300 seconds by default).

A user's cached `$summary` is keyed by their Person, apart from the unfiltered summary a service token
caches, and saving the Consent also invalidates it (the Person's `Summary` generation, when the `$summary`
cache is on, whether or not the `$everything` cache is).

## Failures

The filter fails closed: if the block can't be determined, no data is returned.
- The user's Person has no owner tag: this is not a failure. Enrollment can't be decided without
  an owner, so the Person is treated as enrolled and the Consent is applied. The read succeeds with
  the hidden resources removed. With the service-token opt-in the Person is named on purpose, so
  there a Person without an owner tag fails the request.
- The user's Person does not exist (for example, a token issued before the Person is created):
  this is not a failure. The user is linked to no Patient and has no Consent, so the read runs
  with nothing hidden and returns only what the patient scope allows.
- The Consent lookup fails: REST returns an error status, and GraphQL returns `errors`.
- The Consent lookup fails before a PATCH, PUT or `$merge` write: the request fails and nothing is written.
- User `$everything` writes the response as it goes, so a failure there is a 200 with an error
  OperationOutcome and no clinical resources.
- With the service-token opt-in, the Person and Consent are loaded before the response starts, so a
  failure is an HTTP error.

## Logs and audit events

The ids a Consent hides are not written to operation logs or to the search `AuditEvent` detail, because the list can be long and shows what the user chose to hide. The request's `_id:not` and `id:not` arguments are left out of both, so a `_id:not` the caller sent themselves is also left out. Every other argument is still recorded.
