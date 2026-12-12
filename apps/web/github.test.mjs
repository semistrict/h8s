import test from "node:test";
import assert from "node:assert/strict";
import { githubArchive, githubInventory, syncFork } from "./src/connections/github.ts";

const repo = { id: 4, full_name: "semistrict/site", owner: { id: 349160 }, fork: true,
  parent: { full_name: "upstream/site" }, default_branch: "trunk" };

function mockGitHub(t, route) {
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { hostname, pathname } = new URL(url);
    assert.equal(init.redirect, "manual");
    if (hostname === "codeload.github.com") {
      assert.equal(new Headers(init.headers).has("Authorization"), false);
      return new Response("archive");
    }
    assert.equal(hostname, "api.github.com");
    assert.equal(init.headers.get("authorization"), "Bearer test");
    if (pathname === "/user/installations") return Response.json({ installations: [
      { id: 10, account: { id: 42 }, app_id: 6186901 },
      { id: 11, account: { id: 349160 }, app_id: 6186901 },
    ] });
    if (pathname === "/user/installations/11/repositories") return Response.json({ total_count: 1, repositories: [repo] });
    return route(pathname, init);
  });
}

test("private inspection uses the selected installation and keeps credentials off archive downloads", async t => {
  mockGitHub(t, path => {
    assert.equal(path, "/repos/semistrict/site/zipball/HEAD");
    return Response.redirect("https://codeload.github.com/semistrict/site/legacy.zip/HEAD", 302);
  });
  assert.deepEqual(await githubInventory("test"), { items: [{ id: "4", name: "semistrict/site" }], truncated: false });
  assert.equal(await githubArchive("test", "semistrict/other"), undefined);
  assert.equal(await (await githubArchive("test", "semistrict/site")).text(), "archive");
});

test("sync only merges a selected matching fork on its actual default branch", async t => {
  let writes = 0;
  mockGitHub(t, (path, init) => {
    if (path === "/repos/semistrict/site") return Response.json(repo);
    writes++;
    assert.equal(path, "/repos/semistrict/site/merge-upstream");
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { branch: "trunk" });
    return Response.json({ merge_type: "fast-forward" });
  });
  assert.ok((await syncFork("test", "semistrict/other")).error);
  assert.ok((await syncFork("test", "semistrict/site", "unrelated/site")).error);
  assert.equal(writes, 0);
  assert.equal((await syncFork("test", "semistrict/site", "upstream/site")).result, "fast-forward");
  assert.equal(writes, 1);
});
