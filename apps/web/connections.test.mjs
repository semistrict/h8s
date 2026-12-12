import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { begin, consume, exchange, ExchangeError } from "./src/connections/oauth.ts";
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
    assert.deepEqual(consume(new Map(), provider, state), { error: "stale" });
    assert.deepEqual(consume(store, provider, (await begin(provider)).pending.state), { error: "stale" });
    assert.deepEqual(consume(store, provider, state), { verifier: pending.verifier });
    assert.deepEqual(consume(store, provider, state), { error: "stale" });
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

test("a long interactive sign-in can complete once, while a timed-out request is discarded", async t => {
  const start = Date.now();
  const clock = t.mock.method(Date, "now", () => start);
  for (const provider of ["google", "cloudflare"]) {
    clock.mock.mockImplementation(() => start);
    const { pending } = await begin(provider);
    const store = new Map([[provider + ":pending", pending]]);
    clock.mock.mockImplementation(() => start + 17 * 60_000 + 17_000);
    assert.deepEqual(consume(store, provider, pending.state), { verifier: pending.verifier });
    assert.equal(store.size, 0);
    const next = await begin(provider);
    store.set(provider + ":pending", next.pending);
    clock.mock.mockImplementation(() => start + 77 * 60_000 + 17_000);
    assert.deepEqual(consume(store, provider, next.pending.state), { error: "expired" });
    assert.equal(store.size, 0);
  }
});

test("the token exchange reports only safe, actionable failure categories", async t => {
  let error;
  t.mock.method(globalThis, "fetch", async () => Response.json({ error, error_description: "private details" }, { status: 400 }));
  for (const [value, reason] of [["invalid_client", "client"], ["invalid_grant", "grant"], ["private details", "exchange"]]) {
    error = value;
    await assert.rejects(exchange("google", "test-client", { code: "test-code", verifier: "test-proof" }), err => {
      assert.ok(err instanceof ExchangeError);
      assert.equal(err.reason, reason);
      assert.doesNotMatch(String(err) + JSON.stringify(err), /private details|test-client|test-code|test-proof/);
      return true;
    });
  }
});
