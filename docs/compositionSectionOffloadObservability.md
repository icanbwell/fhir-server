# Composition section offload: metrics, alerts and dashboard

The offload of `Composition.section` to cloud storage emits the metrics below. Alert rules and the
dashboard are created in the observability stack through the infrastructure repository, not in this
repository; the definitions here are what to create.

## Metrics

Labels are `resource_type`, `outcome` and `stage` only. No tenant, id or content value is ever a label.
Logs carry the resource type, uuid and sizes only.

| Metric | Type | Labels | Meaning |
| --- | --- | --- | --- |
| `resource_offload_total` | counter | `resource_type`, `outcome` (`offloaded`, `unchanged`, `inline`) | Offload decision per write |
| `resource_offload_bytes` | histogram | `resource_type` | Bytes uploaded for one offloaded leaf |
| `resource_offload_bson_bytes` | histogram | `resource_type`, `outcome` | BSON size at the gate |
| `resource_hydrate_duration_seconds` | histogram | `resource_type`, `stage` (`s3_fetch`, `parse`, `enrich`) | Time per hydrate stage |
| `resource_hydrate_missing_total` | counter | `resource_type` | Stored object missing in cloud storage |
| `resource_hydrate_failed_total` | counter | `resource_type` | Download error (client sees 503) |
| `resource_hydrate_budget_exceeded_total` | counter | `resource_type` | Read rejected with 413 by the hydrate budget |
| `resource_offload_inline_shadow_total` | counter | `resource_type` | Inline value found beside an externalized pointer |
| `composition_section_search_warning_total` | counter | none | Search on `section` or `entry` returned the warning entry |

Spans `base64Data.upload` and `base64Data.download` wrap the cloud storage calls and inherit the request
trace context. Attributes: `resource.type`, `blob.size_kb`, `blob.key_prefix` (`Composition_4_0_0/`).

## Alerts (route to the owning team)

| Alert | Expression | Severity |
| --- | --- | --- |
| Offloaded object missing | `increase(resource_hydrate_missing_total[5m]) > 0` | page: data loss |
| Sustained hydrate failures | `sum(rate(resource_hydrate_failed_total[5m])) > 0` for 10m | page |
| Budget rejections rising | `sum(rate(resource_hydrate_budget_exceeded_total[15m])) > 0` for 30m | ticket |
| Inline shadow | `increase(resource_offload_inline_shadow_total[1h]) > 0` | ticket |

## Dashboard panels

1. Offload volume: `sum by (outcome) (rate(resource_offload_total[5m]))`
2. Offloaded bytes: p50 and p99 of `resource_offload_bytes`, and `resource_offload_bson_bytes` by outcome
3. Hydrate latency by stage: p50 and p99 of `resource_hydrate_duration_seconds` by `stage`
4. Failures: missing and failed counters
5. Budget rejections: `resource_hydrate_budget_exceeded_total`
6. Search warnings: `composition_section_search_warning_total`
