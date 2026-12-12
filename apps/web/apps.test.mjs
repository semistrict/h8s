import assert from "node:assert/strict";
import test from "node:test";
import { appSettings, deploymentPlan, nextCheck, publicSite, settingPatch } from "./src/apps/model.ts";

const settings = { service: "catalog", command: "server", port: 8000, version: "v2" };
const regions = [
  { regionId: "east", status: "healthy", connectedNodes: 3 },
  { regionId: "west", status: "offline", connectedNodes: 1 },
  { regionId: "north", status: "healthy", connectedNodes: 0 },
];

test("app settings are incremental and cannot select a different conversation", () => {
  assert.deepEqual(appSettings.parse({ name: " Catalog " }), { name: "Catalog" });
  for (const patch of [{ port: 0 }, { port: 65536 }, { id: "another" }, { owner: "someone" },
    { repository: "invalid" }, { repository: "https://user:secret@example.org/repo" }, { archived: true }, { monitoring: true }]) {
    assert.equal(appSettings.safeParse(patch).success, false);
  }
});

test("deployment needs complete settings and connected workers for every selected region", () => {
  const empty = deploymentPlan(settings, []);
  assert.equal(empty.ready, false);
  assert.match(empty.blockers[0], /No healthy workers/);
  assert.equal(deploymentPlan({ name: "Catalog" }, regions).ready, false);
  assert.deepEqual(deploymentPlan(settings, regions), { ready: true, targets: ["east"], blockers: [] });
  for (const target of ["west", "north", "unknown"]) {
    const plan = deploymentPlan({ ...settings, targetRegions: ["east", target] }, regions);
    assert.equal(plan.ready, false);
    assert.ok(plan.blockers[0].includes(target));
  }
});

test("website checks use only the public HTTPS origin", () => {
  assert.equal(publicSite("example.org/path?x=1").href, "https://example.org/");
  for (const address of ["localhost", "host.internal", "127.0.0.1", "http://example.org", "https://[::1]",
    "https://me@example.org", "https://example.org:8000", "file:///tmp/test"]) {
    assert.throws(() => publicSite(address));
  }
});

test("only active sites opted in to monitoring wake again after five minutes", () => {
  const site = { origin: "https://example.org", checkedAt: 1000, status: null, icon: null };
  assert.equal(nextCheck({ site }), undefined);
  assert.equal(nextCheck({ monitoring: true }), undefined);
  assert.equal(nextCheck({ monitoring: true, site, archived: true }), undefined);
  assert.equal(nextCheck({ monitoring: true, site }), 301000);
});

import { zipSync, strToU8 } from "fflate";
import { githubRepo, detectLayout, inspectArchive } from "./src/apps/source.ts";
import { rolloutId } from "./src/agent/rollout.ts";

test("reuse owned GitHub repositories and plan a separate destination for other sources", () => {
  assert.deepEqual(githubRepo("https://github.com/semistrict/h8s.git/"), {
    upstream: "semistrict/h8s", name: "h8s", owned: true, destination: "semistrict/h8s",
  });
  assert.equal(githubRepo("example/catalog").destination, "semistrict/catalog");
  assert.equal(githubRepo("example/catalog").owned, false);
  for (const url of ["https://github.com.attacker.org/org/repo", "https://github.com/a/..", "a/b/c", "foo/.."]) {
    assert.equal(githubRepo(url), undefined);
  }
});

test("monorepo deployment discovery keeps Worker targets separate from node commands", () => {
  const layout = detectLayout(["pnpm-lock.yaml", "package.json", "apps/web/cloudflare.config.ts",
    "apps/web/drizzle/global/0002.sql", "apps/api/Dockerfile", "src/query.sql", "node/Cargo.toml"]);
  assert.deepEqual(layout.workers, ["apps/web"]);
  assert.equal(layout.manager, "pnpm");
  assert.equal(layout.migrations, 1);
  assert.deepEqual(layout.candidates.map((item) => item.kind), ["JavaScript", "Cloudflare Worker", "container", "Rust"]);
  const plan = deploymentPlan({ source: layout, command: "pnpm dev" }, []);
  assert.equal(plan.provider, "cloudflare");
  assert.equal(plan.ready, false);
  assert.doesNotMatch(plan.blockers.join(" "), /port\b|healthy workers/i);
  assert.equal(deploymentPlan({ ...settings, source: layout, target: "cluster" }, regions).ready, true);
});

test("only a concrete rollout ID can be checkpointed", () => {
  assert.equal(rolloutId("rollout-1-90c330"), "rollout-1-90c330");
  for (const invalid of [undefined, null, "undefined", "null", " ", {}]) assert.throws(() => rolloutId(invalid));
});

test("one immutable archive yields only script names and layout, never commands or arbitrary contents", () => {
  const revision = "a".repeat(40);
  const zip = zipSync({
    "repo-main/web/package.json": strToU8(JSON.stringify({ scripts: { build: "private command", deploy: "private command" } })),
    "repo-main/web/wrangler.toml": strToU8("private settings"),
    "repo-main/web/migrations/001.sql": strToU8("private sql"),
  });
  const archive = new Uint8Array(zip.length + revision.length);
  archive.set(zip);
  archive[zip.length - 2] = revision.length;
  archive.set(strToU8(revision), zip.length);
  const result = inspectArchive(archive);
  assert.equal(result.revision, revision);
  assert.deepEqual(result.workers, ["web"]);
  assert.deepEqual(result.scripts, [{ file: "web/package.json", commands: ["build", "deploy"] }]);
  assert.equal(result.migrations, 1);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  assert.throws(() => inspectArchive(zip), /revision/);
});


test("a display name change preserves unrelated settings even with empty provider defaults", () => {
  const patch = settingPatch({ name: "H8s Check", repository: "", command: null, version: "  " });
  const previous = { ...settings, repository: "https://github.com/semistrict/h8s" };
  assert.deepEqual({ ...previous, ...appSettings.parse(patch) }, { ...previous, name: "H8s Check" });
});
