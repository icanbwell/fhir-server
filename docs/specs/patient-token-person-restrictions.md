# Patient-token restrictions around Person and patient references

## Intent
A patient token is only meaningful while its Person exists, and it should only write data that
points at patients it can access.

## Rules
| # | Rule | Flag (default off) |
|---|---|---|
| 1 | A patient token whose Person does not exist gets 401, for every resource type. A failed lookup is 503. | none |
| 2 | A patient token cannot create a Person. | `BLOCK_PATIENT_SCOPE_PERSON_CREATE` |
| 3 | No token can add a `Patient/person.<id>` link to a Person. Stored links stay updatable. | `BLOCK_PROXY_PATIENT_PERSON_LINK` |
| 4 | A patient token can add or remove, in the resource's mapped patient field, only references to a linked patient or the caller's own proxy patient. Other stored references stay. | `ENFORCE_PATIENT_SCOPE_ALL_PATIENT_REFERENCES` |

Rules 2 to 4 cover create, update, `$merge` and PATCH, and check the resulting resource. With a
flag off, a write that would be rejected is logged without identifiers.

## Decisions
- The Person is loaded at authentication and reused when patient ids are needed.
- The lookup follows the connection's read preference (secondary). No primary read.
- Rule 1 applies regardless of `DO_NOT_REQUIRE_PERSON_OR_PATIENT_FOR_PATIENT_SCOPE`.
- Rejections for rules 2 to 4 are validation failures, like the existing patient reference check.

## Approaches considered
- Check the Person only where patient ids are already needed: no extra query, but other resource
  types stay reachable. Rejected.
- Load at authentication and reuse: one extra query only on requests that did not load the Person.
  Chosen.

## Not included
- Anchoring the uuid regex in `uid.util.js`.
- Cleaning up stored links.
- Admin person-patient link operations.
