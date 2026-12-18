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
- **Unchanged `$merge` / `$import`.** The body is compared with the stored document with its labels as sent, for every caller, delegates included. Sent labels are matched with stored ones as any array item is, by equal content or by `id`, so a label sent without the stored `id` is a difference. When they match, labels included, no version is written and the stored labels are kept. When they differ in any field or label, the update is saved with only `unclassified`; when only the labels differ and the stored resource has only `unclassified`, nothing is written, since the save would put `unclassified` back. A change to only the top-level `date` of a type in `MERGE_IGNORE_DATE_ONLY_CHANGE_RESOURCE_TYPES` counts as no difference there too. Under smart merge a stored label the body leaves out is kept, so it is not a difference; with `smartMerge=false` it is.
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
