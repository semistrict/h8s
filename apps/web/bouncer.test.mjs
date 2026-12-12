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

test("viewer sessions can browse chat but cannot invoke management, agent, connection or bridge actions", async t => {
  const { BouncerClient } = await import("@bouncer/client");
  const user = {
    sub: "colleague", role: "viewer", roles: ["viewer"], appRole: "member",
    orgId: "work", permissions: ["threads:read"], waitlisted: false,
  };
  t.mock.method(BouncerClient.prototype, "getSession", async () => ({ user, setCookie: [] }));
  for (const path of ["/", "/api/threads", "/api/threads?id=1"]) {
    const response = await withBouncer(new Request(origin + path), env, async session => {
      assert.equal(session.canWrite, false);
      assert.equal(session.orgId, "work");
      return new Response("read");
    });
    assert.equal(response.status, 200);
  }
  for (const [path, method] of [
    ["/api/connections", "GET"], ["/api/connections/google/callback", "GET"],
    ["/api/connections/cloudflare/start", "POST"], ["/api/organizations", "POST"],
    ["/api/threads", "POST"], ["/api/bridge/overview", "GET"], ["/api/bridge/deploy", "POST"],
    ["/ws/regions/test/nodes/test", "GET"], ["/_serverFn/test", "POST"],
  ]) {
    const response = await withBouncer(new Request(origin + path, { method }), env, deny);
    assert.equal(response.status, 403, path);
  }
  user.waitlisted = true;
  assert.equal((await withBouncer(new Request(origin + "/api/threads"), env, deny)).status, 401);
});

test("viewer takes precedence over operator and app admin, and org reads require the policy grant", async () => {
  const { authUser } = await import("./src/lib/bouncer.ts");
  const user = { sub: "user", role: "operator", roles: ["operator"], orgId: "work", permissions: ["cluster:deploy"] };
  assert.equal(authUser(user).canWrite, true);
  assert.equal(authUser(user).orgId, undefined);
  assert.equal(authUser({ ...user, appRole: "admin", roles: ["operator", "viewer"] }).canWrite, false);
  assert.equal(authUser({ ...user, role: "viewer", appRole: "admin" }).canWrite, false);
  assert.equal(authUser({ ...user, role: "member", roles: [] }).canWrite, false);
});
