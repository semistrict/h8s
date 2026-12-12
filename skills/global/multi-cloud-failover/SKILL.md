---
name: multi-cloud-failover
scope: global
description: Detect regional blackouts or multi-node outages and automatically shift global edge traffic and capacity to surviving regions/clouds.
triggers:
  - region_health_degraded
  - region_heartbeat_expired
---

# Global Multi-Cloud Failover Operator

Protect global availability when an entire cloud region loses connectivity, crashes, or drops below healthy capacity.

## Procedure

1. Call `list_regions` to inspect every region's connected node count, active workloads, and last heartbeat timestamp.
2. Identify any region with `0` healthy connected nodes (or error rate > 25%) while other regions remain healthy.
3. **Shift traffic immediately**:
   - Call `set_global_routes` setting the impaired region's weight to `0` and redistributing `100%` across surviving healthy regions (e.g., shifting `aws:us-east-1` / `rewind:us-east` traffic over to `gcp:europe-west1` / `rewind:eu-west`).
4. **Scale surviving capacity**:
   - For each active service that lost replicas in the impaired region, call `dispatch_region_scale` on surviving healthy region(s) so global replica count is preserved.
5. **Recovery**:
   - Schedule a follow-up check (`schedule_wakeup` in `30s`) to monitor whether the impaired region recovers.
   - Once the failed region regains healthy nodes and passes probes, restore traffic gradually (`10% -> 50%`) rather than slamming it with `100%` cold traffic.
