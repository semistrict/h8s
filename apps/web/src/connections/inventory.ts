import { z } from "zod";
import type { Provider } from "./oauth";

const projects = z.object({
  projects: z.array(z.object({ projectId: z.string(), name: z.string().optional() })).default([]),
  nextPageToken: z.string().optional(),
});
const accounts = z.object({
  success: z.literal(true),
  result: z.array(z.object({ id: z.string(), name: z.string() })),
  result_info: z.object({ total_pages: z.number().optional() }).optional(),
});

// Only send ids and names to chat. Responses can contain addresses, labels and other private fields.
export async function inventory(provider: Exclude<Provider, "github">, access: string) {
  const options = { headers: { Authorization: "Bearer " + access }, redirect: "manual" as const,
    signal: AbortSignal.timeout(12000) };
  const items: { id: string; name: string }[] = [];
  let cursor = "";
  for (let page = 1; page <= 20; page++) {
    if (provider === "google") {
      const url = new URL("https://cloudresourcemanager.googleapis.com/v1/projects");
      url.searchParams.set("filter", "lifecycleState:ACTIVE");
      url.searchParams.set("pageSize", "100");
      if (cursor) url.searchParams.set("pageToken", cursor);
      const response = await fetch(url, options);
      if (!response.ok) throw new Error("Google Cloud inventory unavailable");
      const data = projects.parse(await response.json());
      items.push(...data.projects.map(p => ({ id: p.projectId, name: p.name ?? p.projectId })));
      if (!data.nextPageToken) return { items, truncated: false };
      cursor = data.nextPageToken;
    } else {
      const response = await fetch("https://api.cloudflare.com/client/v4/accounts?per_page=50&page=" + page, options);
      if (!response.ok) throw new Error("Cloudflare inventory unavailable");
      const data = accounts.parse(await response.json());
      items.push(...data.result);
      if (page >= (data.result_info?.total_pages ?? 1)) return { items, truncated: false };
    }
  }
  return { items, truncated: true };
}

const scripts = z.object({ success: z.literal(true), result: z.array(z.object({
  id: z.string(), modified_on: z.string().nullish(),
})) });
const domains = z.object({ success: z.literal(true), result: z.array(z.object({
  service: z.string(), hostname: z.string(), enabled: z.boolean().optional(), environment: z.string().optional(),
})), result_info: z.object({ total_pages: z.number().optional() }).optional() });

export const workerSearch = z.object({
  query: z.string().trim().max(128).optional(),
  accountId: z.string().regex(/^[a-f0-9]{32}$/).optional(),
});

export async function workerInventory(access: string, search: z.infer<typeof workerSearch>) {
  const { query = "", accountId } = workerSearch.parse(search);
  const accounts = await inventory("cloudflare", access);
  const account = accountId ? accounts.items.find(item => item.id === accountId)
    : accounts.items.length === 1 && !accounts.truncated ? accounts.items[0] : undefined;
  if (!account) return { error: "Select a connected Cloudflare account with list_cloud_targets and pass its accountId." };
  const base = "https://api.cloudflare.com/client/v4/accounts/" + encodeURIComponent(account.id) + "/workers/";
  const signal = AbortSignal.timeout(12000);
  async function read(path: string) {
    const response = await fetch(base + path, {
      headers: { Authorization: "Bearer " + access }, redirect: "manual", signal,
    });
    if (!response.ok) throw new Error("Worker metadata unavailable");
    return response.json();
  }

  // Neither endpoint returns a deployment history. A custom domain is evidence
  // of routing, not a health check or proof of the deployed Git revision.
  async function readDomains() {
    const routes: z.infer<typeof domains>["result"] = [];
    for (let page = 1; page <= 20; page++) {
      const data = domains.parse(await read("domains?per_page=50&page=" + page));
      routes.push(...data.result);
      if (page >= (data.result_info?.total_pages ?? 1)) return { routes, truncated: false };
    }
    return { routes, truncated: true };
  }
  const [workers, routing] = await Promise.all([
    read("scripts").then(value => scripts.parse(value).result).catch(() => null),
    readDomains().catch(() => null),
  ]);
  if (!workers && !routing) return { error: "Cloudflare could not list Workers or custom domains. Check Worker metadata access." };

  type Worker = { name: string; modified?: string; domains: { hostname: string; environment?: string }[] };
  const byName = new Map<string, Worker>();
  for (const script of workers ?? []) {
    byName.set(script.id, { name: script.id, modified: script.modified_on ?? undefined, domains: [] });
  }
  for (const route of routing?.routes ?? []) {
    if (route.enabled === false) continue;
    const worker: Worker = byName.get(route.service) ?? { name: route.service, domains: [] };
    worker.domains.push({ hostname: route.hostname, environment: route.environment });
    byName.set(route.service, worker);
  }
  const matches = (value: string) => value.toLowerCase().includes(query.toLowerCase());
  const items = [...byName.values()].filter(item => matches(item.name) || item.domains.some(d => matches(d.hostname)));
  return {
    accountId: account.id, items: items.slice(0, 100).map(item => ({ ...item, domains: item.domains.slice(0, 20) })),
    truncated: !!routing?.truncated || items.length > 100 || items.some(item => item.domains.length > 20),
    warning: !workers ? "Worker list unavailable. Only custom domain matches are shown."
      : !routing ? "Custom domains unavailable. Only Worker names are shown." : undefined,
  };
}
