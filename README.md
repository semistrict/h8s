# hallucin8s (`h8s`)

> **Multi-region, multi-cloud orchestration, powered by confident guesses and Markdown.**

*Kubernetes* means "helmsman." **`hallucin8s`** (`h8s`) throws `kube-apiserver`, `kube-scheduler`, `kube-controller-manager`, `etcd`, CRDs, and Go operators overboard—and hands the wheel to a two-tier AI control plane running inside **Cloudflare Durable Objects**, where advanced operational behaviors are written **purely as Markdown skills**.

---

## Core Ideas

1. **Central agents, regional execution.** The global Durable Object runs Pi Durable for the cluster, each region, each app, and its specialists. Regional objects hold connections, queues, routing state, and timers. They report events to the central agents and carry out commands over Workers RPC.
2. **Cloud APIs.** The regional agents use signed AWS, Google Cloud, and Rewind tools from the global object. Provider credentials stay in the Worker environment.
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
          • Bouncer ML-DSA-65 OIDC auth • Per-app operator chat • Git-backed skills
          • Calls Durable Objects exclusively via typed Workers RPC
                                         │
                                    Workers RPC
                                         ▼
              ┌──────────────────────────────────────────────────────┐
              │           GlobalAgentDO (SQLite + Drizzle)           │
              │  • Pi Durable multi-turn Harness (`pi_*` tables)     │
              │  • App, specialist, global and regional agents      │
              │  • Event log, inboxes, rollout ledger, skills       │
              └──────────┬────────────────────────────────┬──────────┘
             Workers RPC │                                │ Workers RPC
       ┌─────────────────▼──────────────┐  ┌──────────────▼─────────────────┐
       │ RegionAgentDO ("aws:us-east-1")│  │ RegionAgentDO ("gcp:eu-west1") │
       │ • SQLite + Drizzle + Alarms    │  │ • SQLite + Drizzle + Alarms    │
       │ • Regional executor            │  │ • Regional executor            │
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

Sign in with Bouncer and choose **Add app**. Send a name, a website, a repository URL, or a description. The first message creates a persistent conversation for that app. You can switch apps or reopen the same link while a reply is streaming. Older chat links still work.

With an active Bouncer organization, new chats show the organization name in the header. Choose **Private** before the first message to keep a chat to yourself. Without an organization, chats are private. To share an existing chat, click **Private** and confirm that the organization can read its full history and future replies. Click **Shared** to stop sharing. Archiving also removes the share. Keep sensitive details out of shared messages, including prompts that ask the agent to display account information.

An app admin can use **Set up organization** to create the first organization. Bouncer assigns new members the **Viewer** role by default. Viewers can read shared conversations in the selected organization. Only the owner with operator or admin access can prompt the agent, stop a response, archive the app or change sharing. Connection management and cluster actions require operator or admin access.

On [hosted h8s](https://h8s.semistrict.com), open **Connections** in the sidebar to authorize Google Cloud project discovery or Cloudflare account, Worker and custom domain discovery. Ask “Which Cloudflare Worker serves my app?” to check existing routes. Expand the count to check access, or ask an app chat “Which Google Cloud projects can you see?” The Google OAuth client belongs to `echophase-connectome-test`. The signed-in Google account determines the visible projects. Discovery gives h8s no permission to deploy. Each Bouncer user has a separate Durable Object for provider grants. Disconnect forgets the credentials in h8s. Revoke the grant in the provider's settings to remove it there as well.

For GitHub, [install the private h8s app](https://github.com/apps/h8s-semistrict/installations/new) on `semistrict` and select repositories. Back in **Connections**, choose **Connect** beside GitHub and authorize as `semistrict`. Ask “Which GitHub repositories can you see?” or paste a selected private repository URL to inspect it. “Sync this fork with upstream” updates the selected fork’s default branch through GitHub. For an external source, the selected `semistrict` fork must have that source as its parent. Sync never force-pushes.

Try “Set up Catalog at https://catalog.example.org with executable server on port 8080, version v1. Check what’s missing before deployment.” The agent saves settings incrementally and discovers the favicon from the site. Paste a public GitHub URL (up to 16 MiB compressed and 30,000 files) to inspect the current revision, package scripts, deployable directories, and SQL migration files. Repositories under `semistrict` are reused. For other repositories h8s identifies a proposed fork destination. Inspection is read-only. Automatic forks, builds, and database migrations require a separate release integration.

For a node rollout, the executable must already be available on the target workers. Ask for a deployment to start a rollout through the global agent. The default strategy is canary.

Ask “Monitor this website” to check its HTTPS home page every five minutes. A dot in the sidebar shows the latest status. Hover for the HTTP result and check time. Checks run on Cloudflare independently of the cluster and do not invoke a model. Ask to stop monitoring or archive the app to stop checks. Archiving leaves workloads running. Sending a message via the original link restores the app.

Try “Start a specialist named Capacity to check available regions.” Later tasks with the same specialist name reuse its history within that app. Ask “Subscribe to rollout.status and site.status” to receive notes in the conversation, or “Send a message to Catalog that the rollout is paused.” Messages go to agents in your own workspace. They add context without launching another model turn.

Hosted chat, specialists and regional agents use GPT-6.3 Astra through the OpenAI Responses API. Production requires the `OPENAI_API_KEY` Worker secret. Ask “What apps do we have?” to inspect your saved apps and the shared h8s cluster's workloads, routes, and rollout history.

For authenticated API reads, calculations and data transformations, the agent can call `code_eval`. Each call runs a JavaScript function body in a fresh Dynamic Worker with no direct network access or credentials. The snippet can await up to eight reads through `env.GITHUB.listRepositories()`, `env.GITHUB.inspectRepository("semistrict/repo")`, `env.GOOGLE.listProjects()`, `env.CLOUDFLARE.listAccounts()`, `env.CLOUDFLARE.listWorkers(query?, accountId?)`, `env.H8S.getApp()`, `env.H8S.listApps()` or `env.H8S.listRegions()`. Each read runs through the calling agent's own tools. Use the dedicated tools for sync and deployment. The tool accepts up to 16,384 characters of source and returns up to 16 KiB of JSON, including console output. For example, ask “Use code_eval to compute the p95 of these latencies and show the result.”

The app agent can use `.get(path, query?)` to call JSON endpoints with the owner's existing grants. Cloudflare paths are relative to `https://api.cloudflare.com/client/v4`, GitHub paths are under `/repos/owner/repo` for selected repositories, and Google paths are relative to `https://cloudresourcemanager.googleapis.com`. The second argument is a flat object of query parameters. The result is the provider JSON body or an object with `error` and an optional `status`. Use smaller pages for responses over 512 KiB. Credentials stay in the connection object. Redirects, custom headers and arbitrary origins are unavailable.

```js
const accounts = await env.CLOUDFLARE.get("/accounts", { per_page: 5 })
const commits = await env.GITHUB.get("/repos/semistrict/h8s/commits", { per_page: 3 })
const projects = await env.GOOGLE.get("/v3/projects:search", { pageSize: 10 })
return {
  accounts: accounts.result?.length ?? accounts.error,
  revisions: Array.isArray(commits) ? commits.map(c => c.sha.slice(0, 7)) : commits.error,
  projects: projects.projects?.length ?? projects.error
}
```

For a connected production custom domain, ask about recent Worker activity or call `env.CLOUDFLARE.activity({view: "metrics", minutes: 30})`. The available views are `logs`, `errors`, `metrics` and `deployments`. h8s checks the hostname against the owner's Cloudflare routes on each request. Events exclude raw text and request data. Counts and CPU timings reflect stored fetch logs over up to 24 hours and may be sampled. History returns the latest ten deployments. App chats with an OpenAI key can use `web_search` for public research with citations. Search queries go to OpenAI.

A separate SQLite-backed `AuditDO` receives non-GET requests, tool, model, monitoring and regional activity over Workers RPC. Inbound GETs and provider `.get()` calls create no audit entries, even on failure. Tool summaries remain visible in chat, and the enclosing `code_eval` action is audited. App admins can read the newest 100 events at `GET /api/audit` and page backward with `?before=<seq>`. The audit trail stores identifiers, outcomes and usage, including a SHA-256 digest of evaluated code. It excludes chat bodies, source code, credentials and raw provider output. Entries currently have no automatic expiration.

Local development and Rewind default to the deterministic simulator without provider keys. Use `H8S_LIVE_AI=1 pnpm dev` to test against Workers AI and the hosted Git repository. Live requests count toward the Cloudflare account's usage.

## Hotbed

The `h8s` project runs `.hotbed/steps/20-workspace.sh` on each base update to install pinned dependencies, generate TanStack routes and build the Rust workspace. Inside a session run `hotbed run -r h8s --kind test -- sh -ec 'pnpm typecheck; cargo test --locked --manifest-path node/Cargo.toml; cd apps/web; node --test *.test.mjs'`. Rewind HVF requires an Apple Silicon Mac.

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
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | Enables raw SigV4 `aws_ec2_call` inside `GlobalAgentDO` |
| `GCP_SERVICE_ACCOUNT_JSON` | Enables raw RS256 OAuth2 `gcp_compute_call` inside `GlobalAgentDO` |
| `GH_APP_CLIENT_SECRET` | Worker secret for the private h8s GitHub App. User grants expire and refresh automatically. |
| `GOOGLE_CLIENT_SECRET` | Worker secret for the hosted Google OAuth client. Cloudflare uses PKCE without a client secret. |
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
│           └── routes/        # App sidebar and operator chat
├── node/                      # Rust Cargo workspace (`h8s-node` + `demo-app`)
└── test/
    └── rewind/                # Deterministic 5-VM multi-region Mac HVF simulation harness
```

---

## License

BSD 3-Clause. See [LICENSE](./LICENSE).
