import { unzipSync } from "fflate";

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

// The GitHub zip comment contains the source commit. Inspect one snapshot so the
// detected layout and scripts cannot come from different revisions of HEAD.
export function inspectArchive(bytes: Uint8Array) {
  const decoder = new TextDecoder();
  const revision = decoder.decode(bytes.subarray(-40));
  const end = bytes.length - 62;
  if (end < 0 || !/^[a-f0-9]{40}$/.test(revision) ||
    new DataView(bytes.buffer, bytes.byteOffset).getUint32(end, true) !== 0x06054b50) {
    throw new Error("Missing GitHub archive revision");
  }
  const paths: string[] = [];
  let manifests = 0;
  const files = unzipSync(bytes, {
    filter({ name, originalSize }) {
      if (name.endsWith("/")) return false;
      const path = name.slice(name.indexOf("/") + 1);
      if (paths.length >= 30000) throw new Error("Too many files to inspect");
      paths.push(path);
      return /(^|\/)package\.json$/.test(path) && originalSize <= 256 * 1024 && ++manifests <= 12;
    },
  });
  const scripts = Object.entries(files).map(([name, data]) => {
    const file = name.slice(name.indexOf("/") + 1);
    try {
      const manifest = JSON.parse(decoder.decode(data));
      const commands = ["build", "dev", "start", "test", "deploy", "migrate"]
        .filter((key) => typeof manifest.scripts?.[key] === "string");
      return { file, commands };
    } catch {
      return { file, commands: null };
    }
  });
  return { revision, ...detectLayout(paths), scripts };
}

export async function inspectRepository(value: string, archive?: Response) {
  const repo = githubRepo(value);
  if (!repo) throw new Error("Use a GitHub repository URL or owner/repository.");
  const response = archive ?? await fetch("https://codeload.github.com/" + repo.upstream + "/zip/HEAD", {
    headers: { "User-Agent": "h8s-app-controller" }, redirect: "manual", signal: AbortSignal.timeout(15000),
  });
  if (!response.ok || !response.body) throw new Error("GitHub archive returned HTTP " + response.status);
  const chunks: Uint8Array[] = [];
  const reader = response.body.getReader();
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 16 * 1024 * 1024) {
      await reader.cancel();
      throw new Error("Repository archive exceeds the 16 MiB inspection limit.");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ...repo, ...inspectArchive(bytes), checkedAt: Date.now() };
}

export type Source = Awaited<ReturnType<typeof inspectRepository>>;
