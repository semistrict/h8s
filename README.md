# hallucin8s (`h8s`)

> **Multi-region, multi-cloud orchestration, powered by confident guesses and Markdown.**

`hallucin8s` replaces the brain of Kubernetes (`kube-apiserver`, `kube-scheduler`, `kube-controller-manager`, `etcd`, CRDs, and operators) with an AI control plane living in **Cloudflare Durable Objects**, where advanced operational behaviors—canary rollouts, log-driven rollback, cross-cloud failover, crashloop triage—are implemented **purely as Markdown skills**.

## The Idea

In Kubernetes, adding progressive canary rollouts with automated log analysis and rollback requires tens of thousands of lines of Go controllers, CRDs, metrics adapters, and service-mesh plumbing.

In `hallucin8s`:
- **Control Plane = Two-tier Cloudflare Durable Objects** (`GlobalAgent` + per-region `RegionAgent`s using SQLite, Alarms, DO-to-DO RPC, and hibernatable WebSockets).
- **Operators = `skills/**/*.md`** (plain Markdown files loaded on demand—no bespoke controller code per feature).
- **Compute = Any cloud or bare metal** (EC2, GCE, Hetzner, or local deterministic Linux VMs via [Rewind VM](https://github.com/fzakaria/rewindvm)). Worker nodes connect **outbound** over WebSocket to their regional Durable Object—no inbound ports, VPNs, or cross-cloud `etcd` quorum.
- **Local Testing = Deterministic Time-Travel** via Rewind VM (`ClusterService` gRPC): simulate multi-region latencies, network partitions, crashes, and buggy canaries locally, checkpoint before faults, edit a `.md` skill, rewind in RAM, and re-run.

## Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design of the two-tier DO hierarchy, the minimal kernel primitives, the Markdown skill runtime, and the Rewind VM local test harness.

## Planned Layout

```text
hallucin8s/
├── control-plane/      # Cloudflare Worker + GlobalAgent & RegionAgent Durable Objects
├── skills/             # Pure Markdown operators (global & regional)
│   ├── global/         # multi-region-rollout, multi-cloud-failover, ...
│   └── regional/       # canary-rollout, crashloop-triage, node-replacement, ...
├── node/               # Tiny outbound-WebSocket node daemon (`h8s-node`)
├── cli/                # `h8s` CLI
└── test/rewind/        # Deterministic multi-region Rewind VM test scenarios
```
