---
name: rewind-vm
scope: cloud
description: Conventions for interacting with local deterministic Rewind VM clusters via `rewind_cluster_call`.
triggers:
  - rewind_cluster_fault
  - rewind_cluster_inspect
---

# Local Rewind VM Cluster Conventions

In local Apple Silicon HVF testing, nodes run inside a deterministic Rewind VM cluster (`ClusterService` gRPC).

- Use `list_nodes` and `send_node_command` for normal workload/proxy management (`start_workload`, `stop_workload`, `fetch_logs`, `set_routes`).
- Use `rewind_cluster_call({ rpc, params })` when a Rewind bridge is attached to inspect `Logs`, `Ps`, `NetEvents`, or inject/heal faults (`Crash`, `Restart`, `Partition`, `Heal`, `SetLink`).
