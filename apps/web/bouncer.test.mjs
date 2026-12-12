import assert from "node:assert/strict";
import test from "node:test";
import { generateOriginKeyPair } from "@bouncer/client";
import { withBouncer } from "./src/lib/bouncer.ts";

const origin = "https://h8s.semistrict.com";
const env = { BOUNCER_ORIGIN_KEY_SEED: (await generateOriginKeyPair()).seed };
const deny = () => assert.fail("Protected handler ran without a session");

test("only loopback development can run without a seed", async () => {
  await assert.rejects(withBouncer(new Request(origin), {}, deny), /Bouncer is required/);
  for (const host of ["localhost", "127.0.0.1"]) {
    const response = await withBouncer(new Request(`http://${host}:8787/`), {}, async () => new Response("local"));
    assert.equal(await response.text(), "local");
  }
});

test("chat links return through Bouncer and login errors stop redirecting", async () => {
  const response = await withBouncer(new Request(origin + "/skills"), env, deny);
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), origin + "/auth/login?return_to=%2Fskills");
  assert.equal((await withBouncer(new Request(origin + "/?bouncer_error=access_denied"), env, deny)).status, 401);
});

test("anonymous machine and server function requests cannot reach the control plane", async () => {
  for (const [path, method] of [
    ["/api/connections", "GET"],
    ["/api/connections/google/callback", "GET"],
    ["/api/connections/cloudflare/start", "POST"],
    ["/api/threads", "GET"],
    ["/api/threads", "POST"],
    ["/api/bridge/overview", "GET"],
    ["/api/bridge/deploy", "POST"],
    ["/ws/regions/test/nodes/test", "GET"],
    ["/_serverFn/test", "POST"],
  ]) {
    const response = await withBouncer(new Request(origin + path, { method }), env, deny);
    assert.equal(response.status, 401);
  }
});
