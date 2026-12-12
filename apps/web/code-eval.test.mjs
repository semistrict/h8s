import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import config from "./cloudflare.config.ts";

test("code_eval runs isolated JavaScript with bounded output and scoped RPC bindings", async t => {
  const { worker } = await config({ mode: "production" });
  const bundle = await build({
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        import { codeEvalTool } from "./src/agent/code-eval";
        export default {
          async fetch(request, env) {
            const tool = codeEvalTool(env.CODE_LOADER);
            const result = await tool.execute({ code: await request.text() }, {
              async executeTool(name, args) {
                return { structuredOutput: JSON.stringify(name === "integration_get" ? { status: 200, data: args } : { name, args }) };
              },
            });
            return new Response(result.output[0].text);
          }
        };
      `,
    },
    bundle: true, write: false, format: "esm", platform: "node", external: ["cloudflare:workers"],
  });
  let outbound = 0;
  const runtime = new Miniflare({
    cf: false, workers: [{
      config: {
        name: worker.name, compatibilityDate: worker.compatibilityDate, compatibilityFlags: worker.compatibilityFlags,
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
        env: { CODE_LOADER: worker.env.CODE_LOADER, HOST_ONLY: { type: "text", value: "private" } },
      },
      dev: { outboundService: { type: "fetcher", handler() { outbound++; throw new Error("Unexpected outbound"); } } },
    }],
  });
  t.after(() => runtime.dispose());
  async function run(code) {
    return (await runtime.dispatchFetch("https://test.example/", { method: "POST", body: code })).json();
  }

  assert.deepEqual(await run('console.log("total", 42); globalThis.x = 42; return await Promise.resolve({ value: x });'),
    { ok: true, result: { value: 42 }, logs: ["total 42"] });
  assert.deepEqual(await run("return [typeof globalThis.x, typeof env, typeof HOST_ONLY];"),
    { ok: true, result: ["undefined", "object", "undefined"], logs: [] });
  const reads = await run(`return Promise.all([
    env.CLOUDFLARE.get("/accounts", {per_page:5}),
    env.GOOGLE.get("/v3/projects:search", {query:"name:demo"}),
    env.GITHUB.get("/repos/semistrict/demo/commits?per_page=3", {page:2}),
    env.H8S.listApps()
  ])`);
  assert.deepEqual(reads.result, [
    { provider: "cloudflare", path: "/accounts?per_page=5" },
    { provider: "google", path: "/v3/projects:search?query=name%3Ademo" },
    { provider: "github", path: "/repos/semistrict/demo/commits?per_page=3&page=2" },
    { name: "list_apps", args: {} },
  ]);
  assert.equal((await run("return env.GITHUB.post('/repos/semistrict/demo')")).ok, false);
  assert.match((await run('for (let i=0;i<9;i++) await env.GOOGLE.get("/v1/projects");')).error, /limit exceeded/);
  const calls = await run(`return await Promise.all([
    env.github.listRepositories(), env.google.listProjects(), env.cloudflare.listAccounts(),
    env.github.inspectRepository("semistrict/demo"), env.h8s.getApp(), env.cloudflare.listWorkers("demo"),
    env.cloudflare.activity({view: "metrics", minutes: 15})
  ]);`);
  assert.deepEqual(calls.result, [
    { name: "list_repositories", args: {} }, { name: "list_cloud_targets", args: { provider: "google" } },
    { name: "list_cloud_targets", args: { provider: "cloudflare" } },
    { name: "inspect_selected_repository", args: { repository: "semistrict/demo" } }, { name: "get_app", args: {} },
    { name: "list_cloudflare_workers", args: { query: "demo" } },
    { name: "get_cloudflare_activity", args: { view: "metrics", minutes: 15 } },
  ]);
  assert.equal((await run("return env.github.syncRepository()")).ok, false);
  assert.equal((await run("return env.HOST_ONLY")).result, null);
  assert.equal((await run('return await fetch("https://test.example/");')).ok, false);
  assert.equal(outbound, 0);
  assert.equal((await run("return )")).ok, false);
  assert.match((await run('throw new Error("missing field")')).error, /missing field/);
  assert.match((await run('return "x".repeat(20000);')).error, /16 KiB/);
  assert.equal((await run("return 1; //" + "x".repeat(16_385))).ok, false);
  assert.equal((await run("return 6 * 7")).result, 42);
});
