import { z } from "zod";

export function githubRepo(value: string) {
  const match = /^(?:https:\/\/github\.com\/)?([a-z0-9-]+)\/([a-z0-9_.-]+?)\/?$/i.exec(value.trim());
  if (!match) return;
  const name = match[2].replace(/\.git$/i, "");
  if (!name || /^\.+$/.test(name)) return;
  const upstream = match[1] + "/" + name;
  const owned = match[1].toLowerCase() === "semistrict";
  return { upstream, name, owned, destination: "semistrict/" + name };
}

export function detectLayout(paths: string[]) {
  const has = (file: string) => paths.includes(file);
  const manager = has("pnpm-lock.yaml") ? "pnpm" : has("bun.lock") ? "bun" : has("yarn.lock") ? "yarn" : null;
  const candidates = paths.flatMap((path) => {
    const file = path.split("/").at(-1)!;
    const kind = file === "Dockerfile" ? "container" :
      /^(cloudflare\.config\.ts|wrangler\.(toml|jsonc?))$/.test(file) ? "Cloudflare Worker" :
      file === "package.json" ? "JavaScript" :
      file === "Cargo.toml" ? "Rust" : file === "go.mod" ? "Go" :
      /^(requirements\.txt|pyproject\.toml)$/.test(file) ? "Python" : null;
    if (!kind || path.split("/").length > 4) return [];
    return [{ file: path, kind }];
  });
  const workers = candidates.filter((item) => item.kind === "Cloudflare Worker").map(({ file }) =>
    file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".");
  const migrations = paths.filter((path) => /(^|\/)(migrations|drizzle)\/.*\.sql$/.test(path));
  return { manager, workers, candidates: candidates.slice(0, 16), migrations: migrations.length,
    migrationExamples: migrations.slice(0, 3) };
}

const tree = z.object({ tree: z.array(z.object({ path: z.string(), type: z.string() })), truncated: z.boolean() });

export async function inspectRepository(value: string) {
  const repo = githubRepo(value);
  if (!repo) throw new Error("Use a GitHub repository URL or owner/repository.");
  const base = "https://api.github.com/repos/" + repo.upstream;
  async function get(path: string, accept = "application/vnd.github+json") {
    const response = await fetch(base + path, {
      headers: { Accept: accept, "User-Agent": "h8s-app-controller" },
      redirect: "manual", signal: AbortSignal.timeout(9000),
    });
    if (!response.ok) throw new Error("GitHub returned HTTP " + response.status);
    return response;
  }
  const revision = (await (await get("/commits/HEAD", "application/vnd.github.sha")).text()).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("No GitHub commit found");
  const response = await get("/git/trees/" + revision + "?recursive=1");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let data = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    data += decoder.decode(value, { stream: true });
    if (data.length > 4_000_000) {
      await reader.cancel();
      throw new Error("Repository tree too large. Specify an app directory.");
    }
  }
  const listing = tree.parse(JSON.parse(data + decoder.decode()));
  const files = listing.tree.filter((item) => item.type === "blob").map((item) => item.path);
  const layout = detectLayout(files);
  // Return known script names only. Repository text and commands never become agent instructions.
  const manifests = files.filter((path) => path === "package.json" || layout.workers.some((dir) =>
    path === dir + "/package.json")).slice(0, 4);
  const scripts = await Promise.all(manifests.map(async (file) => {
    const path = file.split("/").map(encodeURIComponent).join("/");
    try {
      const manifest = await get("/contents/" + path + "?ref=" + revision, "application/vnd.github.raw+json");
      const { scripts } = z.object({ scripts: z.record(z.string(), z.string()).optional() }).parse(await manifest.json());
      return { file, commands: ["build", "dev", "start", "test", "deploy", "migrate"].filter((key) => scripts?.[key]) };
    } catch {
      return { file, commands: null };
    }
  }));
  return { ...repo, revision, checkedAt: Date.now(), truncated: listing.truncated, ...layout, scripts };
}

export type Source = Awaited<ReturnType<typeof inspectRepository>>;
