import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Activity, AlertTriangle, CheckCircle2, Cloud, Play, Radio, RefreshCw, Server } from "lucide-react";
import { useState } from "react";
import {
  deployServiceFn,
  getClusterOverviewFn,
  getRegionSnapshotFn,
  registerRegionFn,
  sendOperatorPromptFn,
} from "@/server/cluster";

export const Route = createFileRoute("/")({
  component: ClusterDashboard,
});

function statusBadge(status: string) {
  switch (status) {
    case "healthy":
    case "promoted":
    case "completed":
    case "online":
      return "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30";
    case "soaking":
    case "in_progress":
    case "dispatched":
      return "bg-amber-500/15 text-amber-300 ring-amber-500/30";
    case "rolled_back":
    case "halted":
    case "failed":
    case "offline":
      return "bg-rose-500/15 text-rose-300 ring-rose-500/30";
    default:
      return "bg-slate-700/40 text-slate-300 ring-slate-600/40";
  }
}

function ClusterDashboard() {
  const queryClient = useQueryClient();
  const [selectedRegion, setSelectedRegion] = useState<string | null>(null);
  const [service, setService] = useState("api");
  const [version, setVersion] = useState("v2");
  const [command, setCommand] = useState("/app/demo-app");
  const [strategy, setStrategy] = useState<"canary" | "direct">("canary");
  const [prompt, setPrompt] = useState("Roll out canary in wave 0 first; abort globally if logs show errors.");
  const [agentPrompt, setAgentPrompt] = useState("");

  const overviewQuery = useQuery({
    queryKey: ["cluster-overview"],
    queryFn: () => getClusterOverviewFn(),
    refetchInterval: 3_000,
  });

  const activeRegionId = selectedRegion ?? overviewQuery.data?.regions[0]?.regionId ?? null;
  const regionQuery = useQuery({
    queryKey: ["region-snapshot", activeRegionId],
    queryFn: () => getRegionSnapshotFn({ data: activeRegionId! }),
    enabled: Boolean(activeRegionId),
    refetchInterval: 3_000,
  });

  const deployMutation = useMutation({
    mutationFn: () =>
      deployServiceFn({
        data: {
          service,
          version,
          command,
          port: 8080,
          strategy,
          canaryRegion: activeRegionId ?? undefined,
          prompt,
        },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["cluster-overview"] });
      void queryClient.invalidateQueries({ queryKey: ["region-snapshot"] });
    },
  });

  const promptMutation = useMutation({
    mutationFn: () => sendOperatorPromptFn({ data: agentPrompt }),
    onSuccess: () => {
      setAgentPrompt("");
      void queryClient.invalidateQueries({ queryKey: ["cluster-overview"] });
    },
  });

  const seedDemoRegionMutation = useMutation({
    mutationFn: async () => {
      await registerRegionFn({
        data: { regionId: "rewind:us-east", provider: "rewind", locationHint: "enam", displayName: "Rewind US-East" },
      });
      await registerRegionFn({
        data: { regionId: "rewind:eu-west", provider: "rewind", locationHint: "weur", displayName: "Rewind EU-West" },
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["cluster-overview"] });
    },
  });

  const overview = overviewQuery.data;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-white">Multi-Region Control Plane</h1>
          <p className="mt-1 text-sm text-slate-400">
            GlobalAgent DO + per-region RegionAgent DOs (Drizzle SQLite, Workers RPC, pure Markdown skills).
          </p>
        </div>
        <div className="flex items-center gap-2.5">
          <span className="rounded-md border border-slate-800 bg-slate-900 px-3 py-1.5 font-mono text-xs text-slate-300">
            intent v{overview?.intentVersion ?? 0}
          </span>
          <button
            type="button"
            onClick={() => overviewQuery.refetch()}
            className="flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {/* Regions grid */}
      <section className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-slate-400">
            <Cloud className="h-4 w-4 text-sky-400" />
            Regions ({overview?.regions.length ?? 0})
          </h2>
          {overview && overview.regions.length === 0 ? (
            <button
              type="button"
              onClick={() => seedDemoRegionMutation.mutate()}
              className="rounded-md bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              Register local Rewind regions
            </button>
          ) : null}
        </div>

        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {overview?.regions.map((region) => (
            <button
              key={region.regionId}
              type="button"
              onClick={() => setSelectedRegion(region.regionId)}
              className={`rounded-xl border p-4 text-left transition ${
                activeRegionId === region.regionId
                  ? "border-sky-500/60 bg-slate-900/90"
                  : "border-slate-800 bg-slate-900/50 hover:border-slate-700"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-mono text-sm font-semibold text-white">{region.regionId}</span>
                <span className={`rounded-full px-2 py-0.5 font-mono text-[11px] ring-1 ${statusBadge(region.status)}`}>
                  {region.status}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-3 gap-2 font-mono text-xs text-slate-400">
                <div>
                  <div className="text-[10px] uppercase text-slate-500">Nodes</div>
                  <div className="text-slate-100">{region.connectedNodes}</div>
                </div>
                <div>
                  <div className="text-[10px] uppercase text-slate-500">Traffic</div>
                  <div className="text-slate-100">{region.trafficWeight}%</div>
                </div>
                <div>
                  <div className="text-[10px] uppercase text-slate-500">Version</div>
                  <div className="text-slate-100">{region.activeVersion ?? "—"}</div>
                </div>
              </div>
            </button>
          ))}
        </div>
      </section>

      {/* Deploy + Regional Nodes */}
      <div className="grid gap-6 lg:grid-cols-12">
        <section className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/60 p-5 lg:col-span-5">
          <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-slate-300">
            <Play className="h-4 w-4 text-amber-400" />
            Trigger Rollout
          </h2>
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1 text-xs text-slate-400">
              <span>Service</span>
              <input
                value={service}
                onChange={(e) => setService(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-sm text-white"
              />
            </label>
            <label className="space-y-1 text-xs text-slate-400">
              <span>Version</span>
              <input
                value={version}
                onChange={(e) => setVersion(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-sm text-white"
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1 text-xs text-slate-400">
              <span>Binary / Command</span>
              <input
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-sm text-white"
              />
            </label>
            <label className="space-y-1 text-xs text-slate-400">
              <span>Strategy</span>
              <select
                value={strategy}
                onChange={(e) => setStrategy(e.target.value as "canary" | "direct")}
                className="w-full rounded-md border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-sm text-white"
              >
                <option value="canary">canary (multi-region wave)</option>
                <option value="direct">direct (all regions)</option>
              </select>
            </label>
          </div>
          <label className="block space-y-1 text-xs text-slate-400">
            <span>Operator Intent</span>
            <textarea
              rows={2}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              className="w-full rounded-md border border-slate-700 bg-slate-950 p-2.5 text-sm text-slate-100"
            />
          </label>
          <button
            type="button"
            disabled={deployMutation.isPending || !overview?.regions.length}
            onClick={() => deployMutation.mutate()}
            className="w-full rounded-md bg-amber-400 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
          >
            {deployMutation.isPending ? "Dispatching via Workers RPC..." : `Deploy ${service}@${version}`}
          </button>
          {deployMutation.error ? (
            <p className="text-xs text-rose-400">{String(deployMutation.error)}</p>
          ) : null}
        </section>

        <section className="space-y-4 rounded-xl border border-slate-800 bg-slate-900/60 p-5 lg:col-span-7">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-slate-300">
              <Server className="h-4 w-4 text-emerald-400" />
              Region Detail: {activeRegionId ?? "none"}
            </h2>
            <span className="font-mono text-xs text-slate-500">
              {regionQuery.data?.nodes.length ?? 0} nodes · {regionQuery.data?.routes.length ?? 0} routes
            </span>
          </div>

          <div className="space-y-2.5">
            {regionQuery.data?.nodes.map((node) => (
              <div
                key={node.nodeId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/70 px-3.5 py-2.5"
              >
                <div>
                  <div className="flex items-center gap-2 font-mono text-sm text-white">
                    <span>{node.nodeId}</span>
                    <span className="text-xs text-slate-500">{node.ip}</span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                      {node.role}
                    </span>
                  </div>
                  <div className="mt-1 font-mono text-xs text-slate-400">
                    {node.workloads.length > 0
                      ? node.workloads.map((w) => `${w.id}:${w.port} (${w.status})`).join(" · ")
                      : "idle"}
                  </div>
                </div>
                <span className={`rounded-full px-2 py-0.5 font-mono text-[11px] ring-1 ${statusBadge(node.status)}`}>
                  {node.status}
                </span>
              </div>
            ))}
            {regionQuery.data && regionQuery.data.nodes.length === 0 ? (
              <p className="py-6 text-center text-sm text-slate-500">
                No `h8s-node` daemons connected to {activeRegionId} yet. Run `pnpm sim:canary` to launch a local Rewind HVF cluster.
              </p>
            ) : null}
          </div>
        </section>
      </div>

      {/* Global Rollouts */}
      <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/60 p-5">
        <h2 className="flex items-center gap-2 text-sm font-semibold uppercase tracking-wider text-slate-300">
          <Radio className="h-4 w-4 text-sky-400" />
          Global Rollouts
        </h2>
        <div className="space-y-3">
          {overview?.rollouts.map((r) => (
            <div key={r.id} className="rounded-lg border border-slate-800 bg-slate-950/70 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5 font-mono text-sm">
                  {r.status === "completed" ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                  ) : r.status === "halted" || r.status === "failed" ? (
                    <AlertTriangle className="h-4 w-4 text-rose-400" />
                  ) : (
                    <Activity className="h-4 w-4 text-amber-400" />
                  )}
                  <span className="font-semibold text-white">
                    {r.service}@{r.candidateVersion}
                  </span>
                  <span className="text-xs text-slate-500">intent v{r.intentVersion}</span>
                </div>
                <span className={`rounded-full px-2.5 py-0.5 font-mono text-xs ring-1 ${statusBadge(r.status)}`}>
                  {r.status} ({r.phase})
                </span>
              </div>
              {r.diagnosis ? <p className="mt-2 font-mono text-xs text-slate-300">{r.diagnosis}</p> : null}
              <div className="mt-3 flex flex-wrap gap-2">
                {Object.entries(r.regionStatuses).map(([rid, rs]) => (
                  <div
                    key={rid}
                    className="rounded border border-slate-800 bg-slate-900 px-2.5 py-1 font-mono text-xs"
                  >
                    <span className="text-slate-300">{rid}</span>:{" "}
                    <span className={rs.status === "rolled_back" ? "text-rose-400" : "text-emerald-300"}>
                      {rs.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
          {overview && overview.rollouts.length === 0 ? (
            <p className="text-sm text-slate-500">No rollouts yet.</p>
          ) : null}
        </div>
      </section>

      {/* Pi Durable Live Agent Transcript */}
      <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/60 p-5">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-300">
            Pi Durable Agent Transcript (Multi-Turn)
          </h2>
          <span className="font-mono text-xs text-slate-500">
            {overview?.transcript.length ?? 0} messages in DO SQLite (`pi_*`)
          </span>
        </div>
        <div className="flex gap-2">
          <input
            value={agentPrompt}
            onChange={(e) => setAgentPrompt(e.target.value)}
            placeholder="Talk directly to GlobalAgentDO (e.g., 'List all regions and check if eu-west is healthy')"
            className="flex-1 rounded-md border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
          />
          <button
            type="button"
            disabled={promptMutation.isPending || !agentPrompt.trim()}
            onClick={() => promptMutation.mutate()}
            className="rounded-md bg-sky-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
          >
            {promptMutation.isPending ? "Running..." : "Send"}
          </button>
        </div>
        <div className="max-h-72 space-y-2 overflow-y-auto font-mono text-xs">
          {overview?.transcript.map((entry) => (
            <div
              key={entry.id}
              className="rounded border border-slate-800/80 bg-slate-950/80 px-3 py-2"
            >
              <span
                className={
                  entry.role === "assistant"
                    ? "text-amber-300"
                    : entry.role === "tool"
                      ? "text-emerald-300"
                      : "text-sky-300"
                }
              >
                [{entry.role}
                {entry.toolName ? `:${entry.toolName}` : ""}]
              </span>{" "}
              <span className="whitespace-pre-wrap text-slate-200">{entry.text}</span>
            </div>
          ))}
          {overview && overview.transcript.length === 0 ? (
            <p className="text-slate-500">No Pi Durable conversation turns yet.</p>
          ) : null}
        </div>
      </section>

      {/* Audit Timeline */}
      <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/60 p-5">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-300">
          Operator Audit Log
        </h2>
        <div className="space-y-1.5 font-mono text-xs">
          {overview?.audit.map((entry) => (
            <div
              key={entry.id}
              className="flex flex-wrap items-baseline gap-2 border-b border-slate-800/60 py-1.5 last:border-0"
            >
              <span className="text-slate-500">{new Date(entry.createdAt).toLocaleTimeString()}</span>
              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-sky-300">{entry.action}</span>
              {entry.skillName ? (
                <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300">
                  {entry.skillName}.md
                </span>
              ) : null}
              <span className="text-slate-200">{entry.detail}</span>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
