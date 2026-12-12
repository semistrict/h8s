import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";
import config from "./cloudflare.config.ts";

test("Workers can complete each provider flow and read inventory without forwarding credentials on redirects", async t => {
  const { worker } = await config({ mode: "production" });
  const bundle = await build({
    stdin: {
      resolveDir: import.meta.dirname,
      contents: `
        export { ConnectionsDO } from "./src/do/connections.ts";
        export default {
          async fetch(request, env) {
            const [provider, action] = new URL(request.url).pathname.slice(1).split("/");
            const stub = env.CONNECTIONS.getByName("test-user");
            if (action === "list") return Response.json(await stub.list(provider));
            const url = new URL(await stub.start(provider));
            const reason = await stub.complete(provider, url.searchParams.get("state"), "test-code", "");
            return Response.json({ reason, status: await stub.status() });
          }
        };
      `,
    },
    bundle: true, write: false, format: "esm", external: ["cloudflare:workers"],
  });

  const requests = [];
  let redirect = false;
  let githubUser = 349160;
  const handler = async request => {
    const url = new URL(request.url);
    requests.push(url.host);
    if (redirect) return Response.redirect("https://unexpected.example/", 307);
    if (request.method === "POST") {
      assert.match(request.headers.get("content-type") ?? "", /^application\/x-www-form-urlencoded/);
      const body = new URLSearchParams(await request.text());
      assert.equal(body.get("code"), "test-code");
      const secrets = { "oauth2.googleapis.com": "test-secret", "github.com": "test-github" };
      assert.equal(body.get("client_secret"), secrets[url.host] ?? null);
      if (url.host === "github.com") assert.equal(request.headers.get("accept"), "application/json");
      assert.ok(body.get("code_verifier"));
      return Response.json({ access_token: "test-access", expires_in: 3600 });
    }
    assert.equal(request.headers.get("authorization"), "Bearer test-access");
    if (url.host === "api.github.com") {
      if (url.pathname === "/user") return Response.json({ id: githubUser });
      if (url.pathname === "/user/installations") {
        return Response.json({ installations: [{ app_id: 6186901, account: { id: 349160 }, id: 42 }] });
      }
      assert.equal(url.pathname, "/user/installations/42/repositories");
      return Response.json({ total_count: 1, repositories: [{ id: 1, full_name: "semistrict/demo", owner: { id: 349160 } }] });
    }
    return Response.json(url.host === "api.cloudflare.com"
      ? { success: true, result: [{ id: "test", name: "test" }] }
      : { projects: [{ projectId: "test" }] });
  };
  const runtime = new Miniflare({
    cf: false,
    workers: [{
      config: {
        name: worker.name,
        compatibilityDate: worker.compatibilityDate,
        compatibilityFlags: worker.compatibilityFlags,
        manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
        env: {
          GOOGLE_CLIENT_SECRET: { type: "text", value: "test-secret" },
          GH_APP_CLIENT_SECRET: { type: "text", value: "test-github" },
          CONNECTIONS: worker.env.CONNECTIONS,
        },
        exports: { ConnectionsDO: worker.exports.ConnectionsDO },
      },
      dev: { outboundService: { type: "fetcher", handler } },
    }],
  });
  t.after(() => runtime.dispose());
  const call = async path => (await runtime.dispatchFetch("https://test.example/" + path)).json();
  for (const [provider, tokenHost, apiHost] of [
    ["cloudflare", "dash.cloudflare.com", "api.cloudflare.com"],
    ["google", "oauth2.googleapis.com", "cloudresourcemanager.googleapis.com"],
  ]) {
    redirect = false;
    const result = await call(provider + "/connect");
    assert.equal(result.reason, null, provider + " should complete the exchange");
    assert.equal(result.status.find(s => s.provider === provider).connected, true);
    assert.deepEqual(await call(provider + "/list"), { items: [{ id: "test", name: "test" }], truncated: false });
    redirect = true;
    assert.ok((await call(provider + "/connect")).reason);
    assert.ok((await call(provider + "/list")).error);
    assert.deepEqual(requests.splice(0), [tokenHost, apiHost, tokenHost, apiHost]);
  }
  redirect = false;
  githubUser = 1;
  assert.equal((await call("github/connect")).reason, "account");
  assert.ok((await call("github/list")).error);
  githubUser = 349160;
  assert.equal((await call("github/connect")).reason, null);
  assert.deepEqual(await call("github/list"), { items: [{ id: "1", name: "semistrict/demo" }], truncated: false });
});
