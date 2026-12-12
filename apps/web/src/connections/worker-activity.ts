import { z } from "zod";
import { workerInventory } from "./inventory.ts";

export const activityRequest = z.strictObject({
  view: z.enum(["logs", "errors", "metrics", "deployments"]),
  minutes: z.number().int().min(1).max(1440).optional(),
  accountId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
});
export type ActivityRequest = z.infer<typeof activityRequest>;

const deployments = z.object({
  deployments: z.array(z.object({
    id: z.string(), created_on: z.string(), source: z.string().optional(),
    versions: z.array(z.object({ version_id: z.string(), percentage: z.number() })),
  })),
});

// Only project operational fields. Log text, URLs, headers, user-supplied
// properties, deployment annotations and account identities never reach chat.
const token = z.string().regex(/^[\w.-]{1,80}$/).nullish().catch(undefined);
const events = z.object({ events: z.object({ events: z.array(z.object({
  timestamp: z.number(), dataset: z.string(),
  $metadata: z.object({ service: z.string(), type: token, level: token }),
  $workers: z.object({
    scriptName: z.string().optional(), eventType: token, outcome: token,
    cpuTimeMs: z.number().nullish(), wallTimeMs: z.number().nullish(),
    event: z.object({ response: z.object({ status: z.number() }).nullish() }).nullish().catch(undefined),
  }).nullish(),
})) }) });

const calculations = z.object({ calculations: z.array(z.object({
  alias: z.string(),
  aggregates: z.array(z.object({
    groupKey: z.string(), groups: z.array(z.object({ key: z.string(), value: z.union([z.string(), z.number(), z.null()]) })),
    value: z.number().nullable(), sampleInterval: z.number().optional(),
  })),
})) });

function summarizeMetrics(input: unknown) {
  const { calculations: series } = calculations.parse(input);
  const counts = series.find(s => s.alias === "requests");
  if (!counts) throw new Error("Missing request counts");
  const metric = (alias: string, key: string) =>
    series.find(s => s.alias === alias)?.aggregates.find(a => a.groupKey === key)?.value;
  const groups = counts.aggregates.map(row => ({
    outcome: token.parse(row.groups.find(g => g.key === "$workers.outcome")?.value),
    status: z.coerce.number().int().min(100).max(599).optional().catch(undefined)
      .parse(row.groups.find(g => g.key === "$workers.event.response.status")?.value),
    requests: row.value, cpuAvgMs: metric("cpuAvg", row.groupKey), cpuP99Ms: metric("cpuP99", row.groupKey),
    sampleInterval: row.sampleInterval,
  }));
  return { groups, truncated: groups.length >= 100, coverage: "Logged fetch invocations only. Sampling or disabled logging may affect counts." };
}

function telemetryQuery(worker: string, view: ActivityRequest["view"], timeframe: { from: number; to: number }) {
  const filters = [{ key: "$metadata.service", type: "string", operation: "eq", value: worker }];
  if (view === "errors") filters.push({ key: "$metadata.level", type: "string", operation: "eq", value: "error" });
  const parameters = { datasets: ["cloudflare-workers"], filterCombination: "and", filters };
  const base = { queryId: crypto.randomUUID(), timeframe };
  if (view !== "metrics") return { ...base, parameters, view: "events", limit: 20 };
  filters.push({ key: "$workers.eventType", type: "string", operation: "eq", value: "fetch" },
    { key: "$metadata.type", type: "string", operation: "eq", value: "cf-worker-event" });
  return { ...base, view: "calculations", chartType: "aggregate", parameters: {
    ...parameters, limit: 100,
    calculations: [
      { operator: "count", alias: "requests" },
      { operator: "avg", key: "$workers.cpuTimeMs", keyType: "number", alias: "cpuAvg" },
      { operator: "p99", key: "$workers.cpuTimeMs", keyType: "number", alias: "cpuP99" },
    ],
    groupBys: [{ type: "string", value: "$workers.outcome" }, { type: "number", value: "$workers.event.response.status" }],
  } };
}

// Derive the Worker from the saved site and a current, exact Cloudflare route.
// Never accept a script name, query expression or endpoint from the model.
export async function workerActivity(access: string, origin: string, input: ActivityRequest) {
  const { view, minutes = 30, accountId } = activityRequest.parse(input);
  const hostname = new URL(origin).hostname;
  const inventory = await workerInventory(access, { query: hostname, accountId });
  if ("error" in inventory) return inventory;
  const matches = inventory.items.filter(item => item.domains.some(route =>
    route.hostname.toLowerCase() === hostname && (!route.environment || route.environment === "production")));
  if (matches.length !== 1 || inventory.truncated || !/^[\w-]{1,128}$/.test(matches[0].name)) {
    return { error: "Could not verify one production Worker for the connected hostname. Check list_cloudflare_workers." };
  }
  const worker = matches[0].name;
  const to = Date.now();
  const timeframe = { from: to - minutes * 60_000, to };
  const history = view === "deployments";
  const path = history ? "scripts/" + worker + "/deployments" : "observability/telemetry/query";
  const response = await fetch("https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(inventory.accountId) + "/workers/" + path, {
    headers: { Authorization: "Bearer " + access, "Content-Type": "application/json" },
    method: history ? "GET" : "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
    body: history ? undefined : JSON.stringify(telemetryQuery(worker, view, timeframe)),
  });
  if (!response.ok) return { error: "Cloudflare " + view + " returned HTTP " + response.status, worker };
  const { result } = z.object({ success: z.literal(true), result: z.unknown() }).parse(await response.json());
  if (history) return { worker, deployments: deployments.parse(result).deployments.slice(0, 10) };
  const window = { worker, from: new Date(timeframe.from).toISOString(), to: new Date(to).toISOString() };
  if (view === "metrics") return { ...window, ...summarizeMetrics(result) };
  const items = events.parse(result).events.events.filter(row => row.dataset === "cloudflare-workers" &&
    row.$metadata.service === worker && (!row.$workers?.scriptName || row.$workers.scriptName === worker))
    .slice(0, 20).map(({ timestamp, $metadata: meta, $workers: run }) => ({
      at: new Date(timestamp).toISOString(), type: meta.type, level: meta.level,
      event: run?.eventType, outcome: run?.outcome, status: run?.event?.response?.status,
      cpuMs: run?.cpuTimeMs, wallMs: run?.wallTimeMs,
    }));
  return { ...window, items, coverage: "Up to 20 stored events. No raw log text. An empty result does not establish health." };
}
