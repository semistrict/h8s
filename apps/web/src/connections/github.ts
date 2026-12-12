import { z } from "zod";

const ownerId = 349160;
const appId = 6186901;
const api = "https://api.github.com";

async function request(access: string, path: string, branch?: string) {
  const headers = new Headers({
    Authorization: "Bearer " + access, Accept: "application/vnd.github+json", "User-Agent": "h8s-semistrict",
  });
  if (branch) headers.set("Content-Type", "application/json");
  return fetch(api + path, {
    method: branch ? "POST" : "GET", body: branch ? JSON.stringify({ branch }) : undefined,
    headers, redirect: "manual", signal: AbortSignal.timeout(12000),
  });
}

async function read(access: string, path: string) {
  const response = await request(access, path);
  if (!response.ok) throw new Error("GitHub returned HTTP " + response.status);
  return response.json();
}

export async function isOwner(access: string) {
  return z.object({ id: z.literal(ownerId) }).safeParse(await read(access, "/user")).success;
}

const installations = z.object({ installations: z.array(z.object({
  id: z.number(), app_id: z.number(), account: z.object({ id: z.number() }).nullable(),
  suspended_at: z.string().nullish(),
})) });
const repositories = z.object({
  total_count: z.number(),
  repositories: z.array(z.object({ id: z.number(), full_name: z.string(), owner: z.object({ id: z.number() }) })),
});

export async function githubInventory(access: string) {
  const data = installations.parse(await read(access, "/user/installations?per_page=100"));
  const install = data.installations.find(i => i.app_id === appId && i.account?.id === ownerId && !i.suspended_at);
  if (!install) return { error: "Install h8s-semistrict on GitHub and select repositories." };
  const items: { id: string; name: string }[] = [];
  for (let page = 1; page <= 20; page++) {
    const path = "/user/installations/" + install.id + "/repositories?per_page=100&page=" + page;
    const batch = repositories.parse(await read(access, path));
    for (const repo of batch.repositories) {
      if (repo.owner.id === ownerId) items.push({ id: String(repo.id), name: repo.full_name });
    }
    if (page * 100 >= batch.total_count) return { items, truncated: false };
  }
  return { items, truncated: true };
}

// A GitHub user grant can also read public repositories outside the installation.
// Only use it for repository IDs explicitly returned by the private installation.
export async function selected(access: string, name: string) {
  const listing = await githubInventory(access);
  return listing.items?.find(repo => repo.name.toLowerCase() === name.toLowerCase());
}

export async function githubArchive(access: string, name: string) {
  const repo = await selected(access, name);
  if (!repo) return;
  const response = await request(access, "/repos/" + repo.name + "/zipball/HEAD");
  const location = response.headers.get("location");
  if (response.status !== 302 || !location) throw new Error("Archive unavailable");
  const url = new URL(location);
  if (url.origin !== "https://codeload.github.com" || url.username || url.password) throw new Error("Unexpected archive host");
  // The signed download URL is short-lived. Keep it inside this object and never forward the API header.
  return fetch(url, { headers: { "User-Agent": "h8s-semistrict" }, redirect: "manual", signal: AbortSignal.timeout(15000) });
}

const details = z.object({
  id: z.number(), full_name: z.string(), owner: z.object({ id: z.number() }),
  default_branch: z.string().min(1), fork: z.boolean(), parent: z.object({ full_name: z.string() }).optional(),
});

export async function syncFork(access: string, name: string, upstream?: string) {
  const repo = await selected(access, name);
  if (!repo) return { error: "Select this fork in the GitHub App installation first." };
  const path = "/repos/" + repo.name;
  const info = details.parse(await read(access, path));
  if (!info.fork || !info.parent || String(info.id) !== repo.id || info.owner.id !== ownerId ||
      info.full_name !== repo.name || (upstream && info.parent.full_name.toLowerCase() !== upstream.toLowerCase())) {
    return { error: "The selected repository is not a matching fork." };
  }
  const response = await request(access, path + "/merge-upstream", info.default_branch);
  if (response.status === 409) return { error: "Upstream conflicts with the fork. No force push was attempted." };
  if (response.status !== 200) return { error: "GitHub sync returned HTTP " + response.status };
  const result = z.object({ merge_type: z.string() }).parse(await response.json());
  return { repository: repo.name, branch: info.default_branch, upstream: info.parent.full_name, result: result.merge_type };
}
