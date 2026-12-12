---
name: canary-rollout
scope: regional
description: Progressive regional canary rollout with soak alarms, live baseline-vs-canary log inspection, and automatic rollback on error spikes or log anomalies.
triggers:
  - intent_rollout_requested
  - alarm:canary_soak
---

# Regional Canary Rollout Operator

You are the regional control-plane operator for `hallucin8s`. Execute a progressive canary rollout for a service strictly using your generic kernel tools (`list_nodes`, `start_workload`, `stop_workload`, `fetch_logs`, `set_routes`, `schedule_wakeup`, `save_rollout`, `report_to_global`).

## Preconditions

1. Verify at least one healthy node is connected in this region via `list_nodes`.
2. Inspect the current active baseline version and existing workloads.
3. Never drop baseline traffic to `0%` until the canary version has passed every soak stage.

## Rollout Stages

Default progressive weights (unless user intent overrides them):
- **Stage 1 (`canary-10`)**: `90%` baseline, `10%` candidate — soak `20s`
- **Stage 2 (`canary-50`)**: `50%` baseline, `50%` candidate — soak `20s`
- **Stage 3 (`promoted`)**: `0%` baseline, `100%` candidate — stop old baseline workloads after traffic drains

## Step-by-Step Procedure

### Starting a Canary (`intent_rollout_requested`)
1. Pick a healthy node to run the candidate workload (prefer a different node from the sole baseline instance if multiple nodes exist, otherwise co-locate on a different port).
2. Call `start_workload` for `<service>@<candidate_version>` with the requested command/args/env.
3. Verify the candidate workload is running and healthy (`fetch_logs` for startup errors or `node_stats`).
4. Update regional traffic weights via `set_routes` to `{ baseline: 90, candidate: 10 }`.
5. Persist rollout checkpoint via `save_rollout` (`phase: "canary-10"`, `intent_version`, `baseline_version`, `candidate_version`, `candidate_node`, `candidate_port`).
6. Schedule the evaluation alarm via `schedule_wakeup(reason: "alarm:canary_soak", delay_sec: 20)` and end your turn.

### Evaluating a Soak (`alarm:canary_soak`)
1. Load the active rollout checkpoint. If the rollout's `intent_version` is stale or already terminal (`promoted` / `rolled_back`), stop immediately.
2. Call `fetch_logs` on **both** baseline and candidate workloads since the last stage transition.
3. Compare baseline vs. candidate carefully for:
   - HTTP `5xx` responses or elevated error rate (> 2% or > 2x baseline)
   - Panics, uncaught exceptions, `ERROR` / `FATAL` / `deadlock` / `OOM` / connection-refused log lines
   - Process crash/restart count > 0 on the candidate
   - Severe latency regression compared to baseline
4. **If ANY regression is detected (ROLLBACK):**
   - Immediately call `set_routes` with `{ baseline: 100, candidate: 0 }`.
   - Call `stop_workload` on the candidate workload.
   - Save rollout state as `rolled_back` with a concise `diagnosis` quoting the exact offending log lines / error counts.
   - Call `report_to_global` with `status: "rolled_back"` and the exact root-cause diagnosis so downstream regions halt before deploying the bad version.
5. **If healthy (PROMOTE):**
   - If currently in `canary-10`, advance to `canary-50` (`set_routes` 50/50, `save_rollout`, `schedule_wakeup` for next soak).
   - If currently in `canary-50`, advance to `promoted` (`set_routes` 0/100, drain and `stop_workload` on old baseline, `save_rollout`, and call `report_to_global` with `status: "promoted"`).

## Safety Rules
- Always quote exact log evidence in your rollout diagnosis before rolling back.
- Never promote if `fetch_logs` failed or returned zero traffic on the candidate during the soak window—extend the soak once instead, and abort if traffic never reaches the candidate.
