import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import config from "./cloudflare.config.ts";

test("org members can follow shared chats, while only their owner can operate them", async t => {
  const { worker } = await config({ mode: "production" });
  const bundle = await build({
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        export { GlobalAgentDO } from "./src/do/global-agent";
        import { handleThreads } from "./src/server/threads";
        import { authUser } from "./src/lib/bouncer";
        export default {
          fetch(request, env) {
            const { sub, role, orgId } = JSON.parse(request.headers.get("test-claims"));
            return handleThreads(request, env, authUser({
              sub, orgId, appRole: "member", role, roles: [role], permissions: ["threads:read"],
            }), {});
          }
        };
      `,
    },
    bundle: true, write: false, format: "esm", platform: "node", target: "es2023",
    external: ["cloudflare:workers"], loader: { ".sql": "text" },
    plugins: [{
      name: "in-memory-conversations",
      setup(build) {
        build.onLoad({ filter: /\/pi-harness\.ts$/ }, () => ({ contents: `
          export function openPiAgentRuntime() {
            const chats = new Map();
            return { harness: {
              resume() {},
              conversation(id) { return chats.get(id); },
              createConversation() {
                const id = chats.size + 1;
                const entries = [];
                const chat = {
                  id, configure() {}, abort() {},
                  submit({ content }) {
                    entries.push({ id: entries.length, model: [{ role: "user", content }] });
                    return { wait: async () => {} };
                  },
                  watch: () => ({ value: { entries, docs: {} }, closed: new Promise(() => {}), stop() {} }),
                };
                chats.set(id, chat);
                return chat;
              }
            }};
          }
        ` }));
      },
    }],
  });
  const runtime = new Miniflare({
    cf: false, workers: [{ config: {
      name: worker.name, compatibilityDate: worker.compatibilityDate, compatibilityFlags: worker.compatibilityFlags,
      manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
      env: { GLOBAL_AGENT: worker.env.GLOBAL_AGENT }, exports: { GlobalAgentDO: worker.exports.GlobalAgentDO },
    } }],
  });
  t.after(() => runtime.dispose());
  const origin = "https://h8s.example";
  const call = (user, body, id) => runtime.dispatchFetch(origin + "/api/threads" + (id ? "?id=" + id : ""), {
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
    headers: { origin, "Content-Type": "application/json", "test-claims": JSON.stringify(user) },
  });
  const owner = { sub: "owner", role: "admin", orgId: "work" };
  const viewer = { sub: "colleague", role: "viewer", orgId: "work" };
  const peer = { ...viewer, role: "operator" };
  const prompt = { type: "send", prompt: "Hello team" };
  const { id } = await (await call(owner, { ...prompt, shareWith: "work" })).json();
  const { id: personal } = await (await call(owner, prompt)).json();
  assert.ok(id && personal);
  const list = await (await call(viewer)).json();
  assert.deepEqual(list.map(app => [app.id, app.readOnly]), [[id, true]]);
  assert.equal((await (await call(viewer, null, id)).json()).messages[0].content, prompt.prompt);
  assert.equal((await call(viewer, null, personal)).status, 404);
  for (const orgId of ["another", undefined]) {
    const outsider = { ...viewer, orgId };
    assert.deepEqual(await (await call(outsider)).json(), []);
    assert.equal((await call(outsider, null, id)).status, 404);
  }
  assert.equal((await call(viewer, prompt)).status, 403);
  for (const action of [{ ...prompt, id }, { type: "stop", id }, { type: "archive", id },
    { type: "share", id, shareWith: null }]) {
    assert.equal((await call(viewer, action)).status, 403);
    assert.equal((await call(peer, action)).status, 404);
  }
  assert.equal((await call(owner, { ...prompt, shareWith: "another" })).status, 403);
  assert.equal((await call(owner, { type: "share", id, shareWith: null })).status, 200);
  assert.equal((await call(viewer, null, id)).status, 404);
  assert.equal((await call(owner, { type: "share", id: personal, shareWith: "work" })).status, 200);
  assert.equal((await call(viewer, null, personal)).status, 200);
  assert.equal((await call(owner, { type: "archive", id: personal })).status, 200);
  assert.equal((await call(viewer, null, personal)).status, 404);
  assert.equal((await call(owner, { ...prompt, id: personal })).status, 200);
  assert.deepEqual(await (await call(viewer)).json(), []);
});
