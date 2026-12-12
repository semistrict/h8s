# hallucin8s (`h8s`) Architecture

## Design Goals

1. **Multi-region, multi-cloud native**: Neutral edge control plane on Cloudflare Durable Objects orchestrating raw compute across AWS, GCP, bare metal, and local Rewind VMs.
2. **Operators as Markdown skills**: The control-plane runtime ("kernel") is minimal and generic. Advanced orchestration features (canary rollouts, log-based regression detection, wave deployments, cross-cloud failover) live strictly in `skills/**/SKILL.md`.
3. **100% locally testable and deterministic**: Full multi-region clusters, canary bugs, and regional blackouts run locally using `cf dev` / `wrangler dev` + Rewind VM (`rewind cluster serve`).

---

## 1. Two-Tier Durable Object Control Plane (Workers RPC + Drizzle SQLite)

```text
           UI: TanStack Start + Solid (Cloudflare Worker)
           • Live topology, rollout timeline, skill editor
           • Calls control plane exclusively via Workers RPC
                                     │
                               Workers RPC
                                     ▼
               ┌───────────────────────────────────────────┐
               │       GlobalAgent (1 DO / cluster)        │
               │  • SQLite DO (Drizzle + Drizzle Kit)      │
               │  • Global intent, regions, waves, audit   │
               │  • Global skills (skills/global/*.md)     │
               └───────────┬───────────────────┬───────────┘
               Workers RPC │                   │ Workers RPC
            ┌──────────────▼───────┐   ┌───────▼──────────────┐
            │ RegionAgent DO       │   │ RegionAgent DO       │
            │ "aws:us-east-1"      │   │ "gcp:europe-west1"   │
            │ (locationHint: enam) │   │ (locationHint: weur) │
            │ • SQLite DO (Drizzle)│   │ • SQLite DO (Drizzle)│
            │ • Node WebSockets    │   │ • Node WebSockets    │
            │ • Regional Alarms    │   │ • Regional Alarms    │
            │ • Cloud/Rewind API   │   │ • Cloud/Rewind API   │
            │ • Regional skills    │   │ • Regional skills    │
            └────▲────────────▲────┘   └────▲────────────▲────┘
                 │ WSS        │ WSS         │ WSS        │ WSS
              [VM Node]    [VM Node]     [VM Node]    [VM Node]
```

### Communication & Storage Conventions
- **Workers RPC everywhere**: All Worker ↔ DO and DO ↔ DO calls (`UI Worker → GlobalAgent`, `EdgeRouter → GlobalAgent/RegionAgent`, `GlobalAgent ↔ RegionAgent`) use typed **Workers RPC** (`DurableObject` / `WorkerEntrypoint` methods via bindings)—no internal HTTP/JSON fetch glue. HTTP is only used at external boundaries (user ingress, CLI, and outbound node WebSocket upgrade).
- **Drizzle ORM + Drizzle Kit on SQLite DOs**: `GlobalAgent` and `RegionAgent` each own a typed Drizzle schema (`drizzle-orm/durable-sqlite`) with migrations generated via `drizzle-kit` (`driver: "durable-sqlite"`) and applied in the DO constructor inside `ctx.blockConcurrencyWhile(...)`.
- **UI**: **TanStack Start + Solid** (`@tanstack/solid-start` + `@cloudflare/vite-plugin`), calling control-plane DOs directly through Workers RPC from server functions (with auxiliary-worker dev support so the UI and control-plane Worker run together locally in one dev loop).

### `GlobalAgent` Durable Object
- Single source of truth for **global intent** (desired services, rollout strategies, regional placement, global policies).
- Maintains a monotonically increasing `intent_version` passed on every RPC to `RegionAgent`s to prevent out-of-order updates or stale rollbacks.
- Coordinates multi-region waves and cross-cloud failover via typed Workers RPC.
- Publishes global traffic weights for the stateless `EdgeRouter` Worker.

### `RegionAgent` Durable Object
- One instance per `(provider, region)` (e.g., `aws:us-east-1`, `gcp:europe-west1`, `rewind:us-east`), placed with Durable Object `locationHint`.
- Owns live **outbound WebSocket** connections (with WebSocket Hibernation) from all `h8s-node` daemons in that region.
- Keeps high-frequency churn (heartbeats, process restarts, local canary soaking, on-demand log inspection) strictly regional.
- Autonomous: continues reconciling local workloads even if `GlobalAgent` or other regions are impaired.

### `EdgeRouter` Worker
- Stateless Cloudflare Worker serving incoming user traffic at the edge.
- Reads active routing weights via Workers RPC / edge cache and applies regional failover + canary traffic splits (e.g., `90% v1 / 10% v2`).

---

## 2. Minimal Kernel Primitives (Why Pure Markdown Skills Work)

The agent runtime provides only generic primitives—never hardcoded canary or failover controllers:

1. **Durable State (`state_get` / `state_put` / `state_query`)** — SQLite inside the DO for intent, topology, rollout checkpoints, and audit logs.
2. **Deferred Wakeups (`schedule_wakeup`)** — Backed by DO Alarms (`Agents SDK` `schedule()`), enabling multi-step workflows like canary soak periods (`shift 10% -> sleep 60s -> inspect logs -> promote or rollback`) with zero polling code.
3. **Inter-tier RPC (`region_apply`, `region_status`, `global_report`)** — Typed DO-to-DO RPC between `GlobalAgent` and `RegionAgent`.
4. **Node Execution & On-Demand Observability (over WebSocket)** — `start_workload`, `stop_workload`, `fetch_logs`, `node_stats`, `http_probe`. Logs stay on nodes and are pulled selectively when a skill needs to inspect them.
5. **Routing Weights (`set_routes`)** — Declarative weighted routing table consumed by `EdgeRouter` (and/or local regional proxy).
6. **Machine Provisioning (`create_machine`, `destroy_machine`, `reboot_machine`)** — Pluggable per-region provider driver (`rewind`, `ec2`, `gce`).
7. **Skill Loader (`list_skills`, `load_skill`)** — Progressive disclosure of `skills/**/SKILL.md`.
8. **Deterministic Safety Floor** — Kernel-enforced guardrails (e.g., disruption budgets, max mutation rate, CAS/`intent_version` checks, optional human approval gate).

---

## 3. Local Multi-Region Testing with Rewind VM

Rewind VM's `rewind cluster serve` (`rewind.cluster.v1.ClusterService`) acts as a local, deterministic multi-region cloud provider:

- **Simulated Multi-Region Topology**: Group Rewind VMs into logical regions (e.g., `rewind:us-east`, `rewind:eu-west`) with realistic inter-region links via `SetLink` (latency/jitter/packet loss).
- **Fault Injection**: Trigger realistic failures on demand via `Partition`, `ClogNode`, `Crash`, `Restart`, `SetDiskFaults`, or buggy canary binaries.
- **Deterministic Virtual Clock**: Control cluster time explicitly with `Advance` so LLM thinking latency doesn't cause flaky timeouts (or deliberately advance time by LLM latency to test slow-brain resilience).
- **Fast Skill Iteration (TDD for Markdown Operators)**: `Checkpoint` right before an incident or canary rollout, run the agent, inspect `Logs` / `NetEvents` / `Ps` / `ExportPcap`, tweak `SKILL.md`, `Rewind` in RAM, and re-run against the exact same failure state.
