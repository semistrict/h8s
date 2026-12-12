# hallucin8s (`h8s`)

> **Multi-region, multi-cloud orchestration, powered by confident guesses and Markdown.**

*Kubernetes* means "helmsman." **`hallucin8s`** (`h8s`) throws `kube-apiserver`, `kube-scheduler`, `kube-controller-manager`, `etcd`, CRDs, and Go operators overboard—and hands the wheel to a two-tier AI control plane running inside **Cloudflare Durable Objects**, where advanced operational behaviors are written **purely as Markdown skills**.

---

## Core Ideas

1. **Zero hardcoded controllers.** Neither `GlobalAgentDO` nor `RegionAgentDO` contains hardcoded canary stage machines, log-regex heuristics, or failover rules. Both run multi-turn [**Pi Durable**](https://github.com/earendil-works/pi-durable) harnesses (`Harness.open`) over minimal kernel tools (`send_node_command`, `set_routes`, `schedule_wakeup`, `tell_region`, `report_to_global`, etc.).
2. **Zero cloud abstraction layer.** Instead of maintaining a leaky lowest-common-denominator `CloudDriver`, `RegionAgentDO` exposes raw, DO-signed cloud APIs (`aws_ec2_call` via WebCrypto SigV4, `gcp_compute_call` via WebCrypto RS256 Service Account JWT, `rewind_cluster_call`). Credentials stay sealed inside the DO; the model already knows EC2 and GCE APIs from pre-training, guided by thin convention skills under `skills/cloud/`.
3. **Layered Markdown skills *are* your operators.**
   - `skills/global/` — multi-region wave rollouts, cross-cloud regional failover
   - `skills/regional/` — progressive canary rollouts with soak alarms & live log inspection, crashloop triage
   - `skills/cloud/` — AWS EC2 tagging/cloud-init conventions, GCP Compute labels/startup-script conventions, local Rewind VM notes
4. **Neutral edge control plane, outbound-only nodes.** Worker VMs (AWS, GCP, bare metal, or local Rewind VMs) run a tiny static Rust daemon (`h8s-node`, ~580 KB) that connects **outbound** to its regional Durable Object—no cross-cloud `etcd` quorum, no VPN mesh, no inbound ports on worker nodes.
5. **100% locally testable with deterministic time-travel.** Test multi-region canary rollouts, log panics, and regional blackouts locally on Apple Silicon HVF using [Rewind VM](https://github.com/fzakaria/rewindvm)'s multi-node `ClusterService` gRPC simulation.

---

## Architecture

```text
          UI: TanStack Start + React 19 + React Compiler (Cloudflare Worker)
          • Bouncer ML-DSA-65 OIDC auth • Threaded operator chat • Git-backed skills
          • Calls Durable Objects exclusively via typed Workers RPC
                                         │
                                    Workers RPC
                                         ▼
              ┌──────────────────────────────────────────────────────┐
              │           GlobalAgentDO (SQLite + Drizzle)           │
              │  • Pi Durable multi-turn Harness (`pi_*` tables)     │
              │  • Global intent, regions, rollout ledger, skills    │
              │  • Skills: global/multi-region-rollout, failover     │
              └──────────┬────────────────────────────────┬──────────┘
             Workers RPC │                                │ Workers RPC
       ┌─────────────────▼──────────────┐  ┌──────────────▼─────────────────┐
       │ RegionAgentDO ("aws:us-east-1")│  │ RegionAgentDO ("gcp:eu-west1") │
       │ • SQLite + Drizzle + Alarms    │  │ • SQLite + Drizzle + Alarms    │
       │ • Pi Durable Harness           │  │ • Pi Durable Harness           │
       │ • Raw aws_ec2_call (SigV4)     │  │ • Raw gcp_compute_call (JWT)   │
       │ • Hibernatable Node WebSockets │  │ • Hibernatable Node WebSockets │
       └───────▲────────────────▲───────┘  └───────▲────────────────▲───────┘
               │ outbound WSS   │                  │ outbound WSS   │
           [h8s-node]       [h8s-node]         [h8s-node]       [h8s-node]
          (static Rust)    (static Rust)      (static Rust)    (static Rust)
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design details.

---

## Stack

- **Cloudflare Workers & CLI**: Configured with the new **`cf` CLI** ([`apps/web/cloudflare.config.ts`](./apps/web/cloudflare.config.ts))—no `wrangler.jsonc`. All Worker ↔ DO and DO ↔ DO calls use **Workers RPC**.
- **Durable Object Storage**: SQLite-backed Durable Objects managed with **Drizzle ORM (`drizzle-orm/durable-sqlite`)** and **Drizzle Kit** migrations (`h8s_*` tables), coexisting with **`@earendil-works/pi-durable`** (`pi_*` tables) for crash-safe transcripts and tool checkpoints.
- **UI**: **TanStack Start + React 19 + React Compiler** (`@rolldown/plugin-babel` + `reactCompilerPreset()`) on **Vite 8** and **Tailwind CSS v4**.
- **Auth**: [**Bouncer**](https://bouncer.semistrict.com) (`@bouncer/client`) post-quantum (`ML-DSA-65`) OIDC login (uses a local dev operator only on localhost or 127.0.0.1 when `BOUNCER_ORIGIN_KEY_SEED` is unset).
- **Node Daemon**: Static **Rust** binaries (`h8s-node`, `demo-app`, cross-compiled to `aarch64-unknown-linux-musl`) with process supervision, per-workload log ring buffers, and a built-in GCD-weighted HTTP canary reverse proxy.
- **Simulation Harness**: 5-VM deterministic Linux cluster on Apple Silicon HVF via Rewind VM (`test/rewind/run_canary_sim.py`).

---

## Quickstart

### Prerequisites
- Node.js 22+ & `pnpm` 10+
- Cloudflare [`cf` CLI](https://developers.cloudflare.com/cf/get-started/) (`npm i -g cf`)
- Rust toolchain with `aarch64-unknown-linux-musl` target + `aarch64-linux-musl-gcc` (for local Mac HVF Linux binaries)
- For the deterministic multi-VM simulation: Rewind VM (`rewind`) + `uv`

### Install, Build & Run

```bash
# Install workspace dependencies
pnpm install

# Generate Drizzle SQLite DO migrations after schema changes
pnpm db:generate

# Typecheck and build the Cloudflare Worker + TanStack Start UI via `cf`
pnpm typecheck
pnpm --filter @h8s/web build

# Cross-compile static Linux ARM64 Rust binaries (`h8s-node` ~580 KB, `demo-app` ~452 KB)
pnpm node:build:linux

# Start the local Cloudflare control plane + TanStack Start UI
pnpm dev
```

### Run the 5-VM Deterministic Multi-Region Simulation (Mac HVF)

```bash
pnpm sim:canary
```

This boots 5 real Linux VMs (`proxy`, `us-east-1`, `us-east-2`, `eu-west-1`, `traffic`) over a simulated network with 85ms transatlantic latency, talks to real local `GlobalAgentDO` + `RegionAgentDO` Durable Objects via `cf dev`, and verifies end-to-end:

1. Healthy baseline `api@v1` deployed across `rewind:us-east` and `rewind:eu-west` (`ok=12 err=0`), plus a Rewind snapshot (`steady-state-v1`).
2. Buggy `api@v2` dispatched as Wave 0 canary (`90% v1 / 10% v2` → `ok=18 err=2`), real guest stdout logs fetched from both VMs, panic lines caught via `canary-rollout/SKILL.md`, traffic automatically rolled back to `100% v1` (`ok=10 err=0`), and `GlobalAgentDO` halting the rollout so `rewind:eu-west` stays `halted_untouched`.
3. Full regional blackout (both `rewind:us-east` VMs crashed) triggering `multi-cloud-failover/SKILL.md` to shift global traffic weights to `us-east=0%`, `eu-west=100%`.

---

## Operator chat

Open the site and sign in with Bouncer. Each chat belongs to the signed-in operator and has its own Pi Durable conversation. The cluster is shared. Use **New chat** to start a separate conversation or search the sidebar by title. Replies stream from the conversation watch, and reopening a thread reconnects to an active response.

Hosted chat uses GLM-4.7-Flash via the Workers AI binding. Ask “What apps do we have?” to inspect workloads, routes, and rollout history for the h8s cluster. This does not enumerate unrelated resources in the Cloudflare account. Existing chats use the configured model on the next turn.

Local development and Rewind default to the deterministic simulator without provider keys. Use `H8S_LIVE_AI=1 pnpm dev` to test against Workers AI and the hosted Git repository. Live requests count toward the Cloudflare account's usage.

## Operator skills

Production reads the `main` branch of the Cloudflare Artifacts repository `h8s/skills` through the `SKILL_GIT` binding. The repository root contains `global/`, `regional/` and `cloud/`. Each skill lives at `<scope>/<name>/SKILL.md` with matching frontmatter. Push changes to that repository to publish them. The next lookup resolves the current commit and reuses parsed skills only for that commit.

Local development and Rewind use the checked-out `skills/` directory for offline runs. Changes there do not update production. Existing SQLite skill overrides are ignored.

## Configuration

Set secrets in `.dev.vars` locally or via `cf` secrets in production:

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Enables live multi-turn Pi Durable turns on Anthropic (`@earendil-works/pi-ai`) |
| `OPENAI_API_KEY` | Enables live multi-turn Pi Durable turns on OpenAI |
| `GEMINI_API_KEY` | Enables live multi-turn Pi Durable turns on Google Gemini |
| `H8S_LLM_PROVIDER` / `H8S_LLM_MODEL` | Optional provider (`workers-ai`, `auto`, `anthropic`, `openai`, `google`) and model override |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | Enables raw SigV4 `aws_ec2_call` inside `RegionAgentDO` |
| `GCP_SERVICE_ACCOUNT_JSON` | Enables raw RS256 OAuth2 `gcp_compute_call` inside `RegionAgentDO` |
| `BOUNCER_ORIGIN_KEY_SEED` | Required outside loopback for Bouncer login across chat, bridge and node WebSockets |

When using `auto` without a model key, Pi Durable automatically runs against `@earendil-works/pi-ai`'s `fauxProvider` so local development and deterministic Rewind CI runs exercise the exact same `Harness` and `defineTool` pipeline at zero token cost.

---

## Repository Layout

```text
h8s/
├── skills/
│   ├── global/
│   │   ├── multi-region-rollout/SKILL.md
│   │   └── multi-cloud-failover/SKILL.md
│   ├── regional/
│   │   ├── canary-rollout/SKILL.md
│   │   └── crashloop-triage/SKILL.md
│   └── cloud/
│       ├── aws-ec2/SKILL.md
│       ├── gcp-compute/SKILL.md
│       └── rewind-vm/SKILL.md
├── packages/
│   └── protocol/              # Shared TypeScript protocol & Workers RPC types
├── apps/
│   └── web/                   # TanStack Start + React Compiler + GlobalAgentDO & RegionAgentDO
│       ├── cloudflare.config.ts
│       ├── drizzle/           # Drizzle Kit SQLite DO migrations (global & region)
│       └── src/
│           ├── agent/         # Pi Durable Harness, raw EC2/GCE/Rewind callers
│           ├── db/            # Drizzle schemas for GlobalAgentDO & RegionAgentDO
│           ├── do/            # GlobalAgentDO & RegionAgentDO (Workers RPC)
│           ├── lib/           # Bouncer OIDC integration
│           └── routes/        # Threaded chat and conversation history
├── node/                      # Rust Cargo workspace (`h8s-node` + `demo-app`)
└── test/
    └── rewind/                # Deterministic 5-VM multi-region Mac HVF simulation harness
```

---

## License

BSD 3-Clause. See [LICENSE](./LICENSE).
