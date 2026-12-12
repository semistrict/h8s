# hallucin8s (`h8s`)

> **Multi-region, multi-cloud orchestration, powered by confident guesses and Markdown.**

`hallucin8s` replaces the brain of Kubernetes (`kube-apiserver`, `kube-scheduler`, `kube-controller-manager`, `etcd`, CRDs, and Go operators) with a two-tier AI control plane on **Cloudflare Durable Objects**, where advanced operational behaviors—progressive canary rollouts, log-driven rollback, crashloop triage, and cross-cloud failover—are implemented **purely as Markdown skills**.

## Stack

- **Control Plane (`apps/web`)**: Two-tier Cloudflare Durable Objects (`GlobalAgentDO` + per-region `RegionAgentDO`) configured with **`cf` CLI (`cloudflare.config.ts`)**, communicating exclusively via **Workers RPC**.
- **Storage**: SQLite-backed Durable Objects managed by **Drizzle ORM (`drizzle-orm/durable-sqlite`) + Drizzle Kit** migrations, alongside **`@earendil-works/pi-durable`** (`pi_` prefixed SQLite tables) for crash-safe durable agent state.
- **UI (`apps/web`)**: **TanStack Start + React 19 + React Compiler (`@rolldown/plugin-babel` + `reactCompilerPreset`) + Vite 8 + Tailwind CSS v4**, calling DOs directly via Workers RPC in server functions.
- **Auth**: **Bouncer (`@bouncer/client`)** post-quantum (`ML-DSA-65`) OIDC login (falls back to a local dev operator when `BOUNCER_ORIGIN_KEY_SEED` is unset).
- **Per-Node Daemon (`node/`)**: Static **Rust** binaries (`h8s-node`, `demo-app`, cross-compiled to `aarch64-unknown-linux-musl`) with process supervision, in-memory log ring buffers, built-in GCD weighted HTTP canary proxy, and dual transport (`rewind` / `ws`).
- **Operators (`skills/`)**: Pure Markdown (`SKILL.md`) files stored and live-editable in `GlobalAgentDO`.
- **Deterministic Multi-Region Testing (`test/rewind/`)**: 5-VM Linux cluster on Apple Silicon HVF via [Rewind VM](https://github.com/fzakaria/rewindvm) (`ClusterService` gRPC + `http://rewind` signals/barriers + snapshots).

## Quickstart

```bash
# Install JS workspace deps (pnpm monorepo)
pnpm install

# Regenerate Drizzle SQLite DO migrations after schema changes
pnpm db:generate

# Typecheck & build via cf CLI
pnpm typecheck
pnpm --filter @h8s/web build

# Cross-compile static Linux ARM64 Rust node binaries (~580 KB)
pnpm node:build:linux

# Run local Cloudflare control plane + TanStack Start UI
pnpm dev

# Run full 5-VM deterministic multi-region canary + regional blackout simulation on Mac HVF
pnpm sim:canary
```

## Layout

```text
hallucin8s/
├── skills/
│   ├── global/
│   │   ├── multi-region-rollout/SKILL.md
│   │   └── multi-cloud-failover/SKILL.md
│   └── regional/
│       ├── canary-rollout/SKILL.md
│       └── crashloop-triage/SKILL.md
├── packages/
│   └── protocol/              # Shared TypeScript protocol & Workers RPC types
├── apps/
│   └── web/                   # TanStack Start + React Compiler + GlobalAgentDO & RegionAgentDO
├── node/                      # Rust workspace (`h8s-node` + `demo-app`)
└── test/
    └── rewind/                # Deterministic multi-region Mac HVF simulation harness
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design.

## License

BSD 3-Clause. See [LICENSE](./LICENSE).
