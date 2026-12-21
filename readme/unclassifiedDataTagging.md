# Unclassified Data Tagging

For a resource type in `UNCLASSIFIED_TAGGING_RESOURCES` (a "tagged type"), every create and every update, by any caller and through any route, is saved with exactly one sensitivity-category label: `unclassified`. This holds unless the suppress header is sent and honoured (see "Suppress Header").

The tag in `meta.security`:

```json
{
  "system": "https://www.icanbwell.com/sensitivity-category",
  "code": "unclassified",
  "id": "<deterministic uuid>"
}
```

## Rules for a tagged type

- **Header not honoured (the default).** Whatever the body carries and whatever is already stored, every `meta.security` entry in the sensitivity-category system (the system is compared case-insensitively) is dropped and one `unclassified` tag is saved in their place. `meta` and `meta.security` are created when absent. Entries of other systems (owner, access, sourceAssigningAuthority, connectionType and so on) are kept as sent.
- **Header honoured.** The labels are saved as sent and `unclassified` is not added. `unclassified` never sits next to another sensitivity label: when the saved document carries both (for example a smart `$merge` that combines a stored `unclassified` with a sent `HL-SENS-HIVST`), `unclassified` is dropped. Duplicate `unclassified` tags collapse into one.
- **No-op.** A document whose only sensitivity label is already `unclassified` keeps its `meta.security` as it is, so a write that changes nothing stays a no-op and creates no version.
- **Unchanged write.** With the header not honoured, sensitivity labels are not a difference on any write path that updates a stored document (PUT, PATCH, `$merge` with or without `smartMerge=false`, `$import`, and the GraphQL mutations, which write through `$merge`), for every caller, delegates included: the stored document is compared with the labels a save gives it, exactly one `unclassified`, the same as the body. A write whose content is the same writes no version and keeps the stored labels, whatever labels it sends; a write that changes anything else is saved with only `unclassified`. With the header honoured the labels are compared and saved as sent, so a change of only the labels writes a version. With PUT, `smartMerge=false`, or a PATCH that replaces the whole `meta.security` array, the entries are compared in order, so a body that leaves out or moves the label matches only when the label sits where the stored one does; a body sent as read always matches.
- An access check reads the stored document with its labels as stored, and a DELETE keeps the labels of the deleted version in its history copy.
- The `id` of the tag is always the fixed deterministic UUID derived from `system|code`; a sent `id` is overwritten.
- `$import` never honours the header: the import job runs without the request's headers, so every line of a tagged type is saved with only `unclassified`.

## Types that are not tagged

No tag is added. An update (PUT, PATCH, `$merge`) cannot add or remove the stored resource's `unclassified` tag, for any caller, unless the header is honoured: the stored tag is put back when the update drops it, and an `unclassified` the update adds is removed when the stored resource has none. When the header is honoured the update's tags are saved as sent. An `$import` line that updates a stored resource can never change its `unclassified` tag. A delegated update keeps every stored sensitivity label and a delegated create is saved with none; see [delegatedActorAccess.md](delegatedActorAccess.md#delegated-writes).

## Suppress Header

Send `X-Suppress-Unclassified-Tag: true`. The header is honoured only when the token is not a user token, is not a delegated token, and carries the `access/*.*` scope (or its v2 form `access/*.cruds`). For every other caller, including a patient token, it is ignored: the write goes ahead under the rules for a header that is not honoured, and there is no 403.

## Interaction with Delegated Access

When `ENABLE_DELEGATED_ACCESS_DETECTION` is enabled, resources tagged `unclassified` are hidden from delegated users (see [delegatedActorAccess.md](delegatedActorAccess.md#filtering-of-unclassified-resources)).

## Config

| Variable | Type | Description |
|----------|------|-------------|
| `UNCLASSIFIED_TAGGING_RESOURCES` | comma-separated string | Resource types that receive the tag (e.g., `Observation,Condition,Encounter`). Empty or unset disables the feature. |
