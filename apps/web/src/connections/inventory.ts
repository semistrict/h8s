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
