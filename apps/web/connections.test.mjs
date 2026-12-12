import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { begin, consume, exchange } from "./src/connections/oauth.ts";
import { inventory } from "./src/connections/inventory.ts";

test("connections use unique owner-bound, single-use PKCE challenges and discovery permissions", async () => {
  for (const provider of ["google", "cloudflare"]) {
    const { url, pending } = await begin(provider);
    const params = new URL(url).searchParams;
    assert.equal(params.get("redirect_uri"), "https://h8s.semistrict.com/api/connections/" + provider + "/callback");
    assert.equal(params.get("code_challenge_method"), "S256");
    assert.equal(params.get("code_challenge"), createHash("sha256").update(pending.verifier).digest("base64url"));
    assert.equal(url.includes(pending.verifier), false);
    assert.equal(params.get("scope"), provider === "google" ? "https://www.googleapis.com/auth/cloudplatformprojects.readonly"
      : "account-settings.read workers-scripts.metadata_read");
    const key = provider + ":pending";
    const store = new Map([[key, pending]]);
    const state = params.get("state");
    assert.equal(consume(new Map(), provider, state), undefined);
    assert.equal(consume(store, provider, (await begin(provider)).pending.state), undefined);
    assert.equal(consume(store, provider, state), pending.verifier);
    assert.equal(consume(store, provider, state), undefined);
    store.set(key, { ...pending, expires: Date.now() - 1 });
    assert.equal(consume(store, provider, state), undefined);
  }
});

test("refresh preserves a Google grant and rotates Cloudflare credentials without sending a client secret to Cloudflare", async t => {
  t.mock.method(globalThis, "fetch", async (url, { body, redirect }) => {
    assert.equal(redirect, "error");
    assert.equal(body.get("grant_type"), "refresh_token");
    const google = new URL(url).hostname === "oauth2.googleapis.com";
    assert.equal(body.get("client_secret"), google ? "test-client" : null);
    return Response.json({ access_token: "test", expires_in: 3600, refresh_token: google ? undefined : "rotated" });
  });
  assert.equal((await exchange("google", "test-client", { refresh: "initial" })).refresh, "initial");
  assert.equal((await exchange("cloudflare", "test-client", { refresh: "initial" })).refresh, "rotated");
});

test("inventory paginates both providers and returns only identifiers and names", async t => {
  t.mock.method(globalThis, "fetch", async (input, { headers, redirect }) => {
    const url = new URL(input);
    assert.equal(redirect, "error");
    assert.equal(headers.Authorization, "Bearer test");
    if (url.host === "cloudresourcemanager.googleapis.com") {
      const second = url.searchParams.get("pageToken") === "next";
      return Response.json({ projects: [{ projectId: second ? "b" : "a", labels: { internal: true } }],
        nextPageToken: second ? undefined : "next" });
    }
    assert.equal(url.host, "api.cloudflare.com");
    const id = url.searchParams.get("page");
    return Response.json({ success: true, result: [{ id, name: id, email: "private" }], result_info: { total_pages: 2 } });
  });
  for (const [provider, ids] of [["google", ["a", "b"]], ["cloudflare", ["1", "2"]]]) {
    assert.deepEqual(await inventory(provider, "test"), { items: ids.map(id => ({ id, name: id })), truncated: false });
  }
});
