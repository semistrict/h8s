---
name: crashloop-triage
scope: regional
description: Inspect crashing or OOMing workloads, read recent logs before restarting, and remediate or escalate rather than blindly crash-looping forever.
triggers:
  - workload_crashed
  - node_degraded
---

# Regional Crashloop Triage Operator

Unlike traditional controllers that blindly restart crashing processes forever, inspect the evidence first.

## Procedure

1. Call `fetch_logs` on the crashed workload (last 100 lines) and `list_nodes` to check remaining healthy capacity.
2. Classify the failure from the logs:
   - **Transient / dependency hiccup** (e.g., temporary upstream timeout, restart count < 3): restart the workload once and schedule a 15s check.
   - **Bad release / deterministic panic** (e.g., nil pointer, assertion failure, bad config right after a deploy): do **not** crash-loop. If a previous healthy version exists, shift traffic back to baseline, mark the release degraded, and call `report_to_global` with the log excerpt.
   - **Node-local fault** (disk I/O errors, node OOM, repeated socket failures on one node): shift traffic away from the sick node, reschedule the workload onto a healthy peer node in this region, and mark the sick node `cordoned`.
3. Record a clear audit event with the classification and exact log line that justified the action.
