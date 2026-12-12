import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import config from "./cloudflare.config.ts";

test("an agent turn shows GET calls in chat while the SQLite audit skips inbound and provider GETs", async t => {
  const { worker } = await config({ mode: "production" });
  assert.equal(worker.env.H8S_LLM_MODEL.value, "gpt-6.3-astra");
  assert.equal(worker.env.H8S_LLM_PROVIDER.value, "openai");
  assert.equal(worker.env.OPENAI_API_KEY.type, "secret");
  const bundle = await build({
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        export { GlobalAgentDO } from "./src/do/global-agent";
        export { AuditDO } from "./src/do/audit";
        import { DurableObject } from "cloudflare:workers";
        import { handleThreads } from "./src/server/threads";
        import { auditRequest, readAudit } from "./src/server/audit";
        export class ConnectionsDO extends DurableObject {
          getJSON(request) {
            if (request.provider === "github") return { status: 403, error: "No access" };
            return { status: 200, data: { owner: this.ctx.id.name, provider: request.provider, data: "private body" } };
          }
          list(provider) { return {items: [{name: this.ctx.id.name, id: provider}]}; }
        }
        export default {
          fetch(request, env) {
            const admin = !request.headers.has("viewer");
            const user = { sub: admin ? "owner" : "reader", appAdmin: admin, canWrite: admin, orgId: "team" };
            return auditRequest(request, env, (record, identify) => {
              identify(user);
              return new URL(request.url).pathname === "/api/audit"
                ? readAudit(request, env, user) : handleThreads(request, env, user, record);
            });
          }
        };
      `,
    },
    bundle: true, write: false, format: "esm", platform: "node", target: "es2023",
    external: ["cloudflare:workers"], loader: { ".sql": "text" },
    plugins: [{
      name: "scripted-turn",
      setup(build) {
        build.onLoad({ filter: /\/faux-operator\.ts$/ }, () => ({ resolveDir: import.meta.dirname, contents: `
          import { fauxAssistantMessage, fauxToolCall, fauxText } from "@earendil-works/pi-ai";
          export function createDeterministicFauxResponder() {
            return ctx => {
              const output = ctx.messages.find(m => m.role === "toolResult");
              if (output) return fauxAssistantMessage([fauxText(output.content[0].text)]);
              const code = 'const privateMarker = 1; const c = await env.CLOUDFLARE.get("/accounts?name=private-filter"); const g = await env.GITHUB.get("/repos/org/repo"); return [c.owner,c.provider,g.status,(await env.GOOGLE.listProjects()).items[0]];';
              return fauxAssistantMessage([fauxToolCall("code_eval", {code})], {stopReason:"toolUse"});
            };
          }
        ` }));
      },
    }],
  });
  const runtime = new Miniflare({
    cf: false, workers: [{ config: {
      name: worker.name, compatibilityDate: worker.compatibilityDate, compatibilityFlags: worker.compatibilityFlags,
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
      env: Object.fromEntries(["AUDIT", "CODE_LOADER", "CONNECTIONS", "GLOBAL_AGENT"].map(key => [key, worker.env[key]])),
      exports: Object.fromEntries(["AuditDO", "ConnectionsDO", "GlobalAgentDO"].map(key => [key, worker.exports[key]])),
    } }],
  });
  t.after(() => runtime.dispose());
  const origin = "https://example.org";
  const call = (path, init) => runtime.dispatchFetch(origin + "/api/" + path, init);
  const { id } = await (await call("threads", {
    method: "POST", headers: { origin, "Content-Type": "application/json" },
    body: JSON.stringify({ type: "send", prompt: "sensitive prompt" }),
  })).json();
  assert.ok(id);
  const stream = await (await call("threads?id=" + id)).text();
  assert.match(stream, /owner/);
  assert.match(stream, /google/);
  const timeline = stream.trim().split("\n").reduce((items, line) => {
    const { keep, messages } = JSON.parse(line);
    return [...items.slice(0, keep), ...messages];
  }, []);
  const tools = timeline.flatMap(m => m.calls ?? []);
  assert.deepEqual(tools.map(c => [c.name, c.status, !!c.nested]), [
    ["code_eval", "done", false], ["integration_get", "done", true], ["integration_get", "failed", true],
    ["list_cloud_targets", "done", true],
  ]);
  assert.deepEqual(tools.slice(1).map(c => c.provider), ["cloudflare", "github", "google"]);
  assert.match(stream, /403/);
  assert.doesNotMatch(stream, /private-filter|private body/);
  assert.doesNotMatch(stream, /privateMarker|listProjects/);
  assert.equal((await call("audit?code=private-query", { headers: { viewer: "true" } })).status, 403);
  const rows = await (await call("audit")).json();
  assert.equal((await call("threads")).status, 200);
  assert.deepEqual(await (await call("audit")).json(), rows);
  assert.ok(!rows.some(r => ["audit.read", "thread.read", "thread.list", "tool.integration_get"].includes(r.action)));
  const events = rows.filter(r => r.actor === "owner" && r.appId === id);
  assert.ok(events.some(r => r.action === "thread.send" && r.orgId === "team"));
  assert.ok(events.some(r => r.action === "model.response"));
  const script = events.find(r => r.action === "tool.code_eval" && r.outcome === "started");
  assert.match(script.codeHash, /^[a-f0-9]{64}$/);
  assert.ok(events.some(r => r.action === "tool.list_cloud_targets" && r.parent === script.correlation && r.outcome === "ok"));
  const deniedPost = await call("audit", { method: "POST", headers: { origin, viewer: "true" } });
  assert.equal(deniedPost.status, 403);
  const [denied] = await (await call("audit")).json();
  assert.equal(denied.actor, "reader");
  assert.equal(denied.outcome, "denied");
  assert.equal(denied.status, 403);
  assert.doesNotMatch(JSON.stringify(rows), /sensitive prompt|privateMarker|private-query|listProjects|private-filter|private body|accounts|repos\/org/);
  const older = await (await call("audit?before=" + script.seq)).json();
  assert.ok(older.length && older.every(r => r.seq < script.seq));
});
