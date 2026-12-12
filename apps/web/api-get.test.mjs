import assert from "node:assert/strict";
import test from "node:test";
import { apiGet, maxApiBytes } from "./src/connections/api-get.ts";

test("generic reads stay under the provider's API root with server-supplied authentication", async t => {
  const seen = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    seen.push(url.href);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), "Bearer test-access");
    assert.equal(init.redirect, "manual");
    assert.equal(init.method, "GET");
    if (url.pathname === "/user/installations") {
      return Response.json({ installations: [{ id: 25, app_id: 6186901, account: { id: 349160 } }] });
    }
    if (url.pathname === "/user/installations/25/repositories") {
      return Response.json({ total_count: 1, repositories: [{ id: 1, owner: { id: 349160 }, full_name: "semistrict/demo" }] });
    }
    return Response.json({ id: 1, title: "demo", nested: { token: "private", link: "https://example.org/signed?token=private" },
      echo: "test-access", download_url: "private" });
  });
  for (const [provider, path, target] of [
    ["cloudflare", "/accounts/abc/workers/scripts?limit=5", "https://api.cloudflare.com/client/v4/accounts/abc/workers/scripts?limit=5"],
    ["google", "/v3/projects:search?pageSize=3", "https://cloudresourcemanager.googleapis.com/v3/projects:search?pageSize=3"],
    ["github", "/repos/semistrict/demo/commits", "https://api.github.com/repos/semistrict/demo/commits"],
  ]) {
    const result = await apiGet("test-access", { provider, path });
    assert.equal(result.status, 200);
    assert.equal(result.data.title, "demo");
    assert.doesNotMatch(JSON.stringify(result), /private|test-access/);
    assert.equal(seen.at(-1), target);
  }
  const denied = await apiGet("test-access", { provider: "github", path: "/repos/semistrict/unselected/commits" });
  assert.equal(denied.status, 403);
  assert.ok(!seen.some(url => url.includes("unselected")));
});

test("only relative GET paths reach the provider", async t => {
  const network = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  for (const path of ["https://example.org", "//example.org", "/a/../b", "/%2e%2e/b", "/a#b",
    "/a%2fb", "/a\\b", "/accounts?access_token=x", "/accounts?_method=POST"]) {
    assert.equal((await apiGet("test-access", { provider: "cloudflare", path })).status, 400);
  }
  assert.equal((await apiGet("test-access", { provider: "google", path: "/v1/projects", method: "POST" })).status, 400);
  assert.equal(network.mock.callCount(), 0);
});

test("GET never follows redirects or returns oversized responses, raw errors or non-JSON content", async t => {
  const replies = [Response.redirect("https://example.org/?token=private"), new Response("private", { status: 403 }),
    new Response("private"), Response.json({ data: "x".repeat(maxApiBytes) })];
  const network = t.mock.method(globalThis, "fetch", async () => replies.shift());
  for (const status of [302, 403, 200, 413]) {
    const result = await apiGet("test-access", { provider: "google", path: "/v1/projects" });
    assert.ok(result.error);
    assert.equal(result.status, status);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  assert.equal(network.mock.callCount(), 4);
});
