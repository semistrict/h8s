import assert from "node:assert/strict";
import test from "node:test";
import { workerActivity } from "./src/connections/worker-activity.ts";
import { searchWeb } from "./src/agent/web-search.ts";

function routes(t, handle) {
  const id = "a".repeat(32);
  const base = "/client/v4/accounts/" + id + "/workers/";
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.cloudflare.com");
    assert.equal(init.redirect, "manual");
    assert.equal(init.headers.Authorization, "Bearer test");
    const ok = result => Response.json({ success: true, result });
    if (url.pathname === "/client/v4/accounts") return ok([{ id, name: "account" }]);
    if (url.pathname === base + "scripts") return ok([{ id: "demo" }]);
    if (url.pathname === base + "domains") return ok([
      { hostname: "demo.example.org", service: "demo", environment: "production" },
      { hostname: "dev.example.org", service: "dev", environment: "staging" },
    ]);
    assert.ok(url.pathname.startsWith(base));
    return ok(handle(url.pathname.slice(base.length), init));
  });
}

const site = "https://demo.example.org";
test("activity resolves an exact production route and returns only bounded structured events", async t => {
  let count = 0;
  routes(t, (path, init) => {
    count++;
    assert.equal(path, "observability/telemetry/query");
    const { parameters, timeframe, limit } = JSON.parse(init.body);
    assert.equal(timeframe.to - timeframe.from, 300000);
    assert.deepEqual(parameters.datasets, ["cloudflare-workers"]);
    assert.deepEqual(parameters.filters.map(f => [f.key, f.value]), [["$metadata.service", "demo"], ["$metadata.level", "error"]]);
    assert.equal(limit, 20);
    const event = { timestamp: Date.now(), dataset: "cloudflare-workers", source: { message: "private" },
      $metadata: { service: "demo", level: "error", message: "private" },
      $workers: { scriptName: "demo", outcome: "exception", cpuTimeMs: 4,
        event: { request: { headers: "private" }, response: { status: 500 } } } };
    return { events: { events: [event, { ...event, $metadata: { service: "other" } }] } };
  });
  const result = await workerActivity("test", site, { view: "errors", minutes: 5 });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].outcome, "exception");
  assert.equal(result.items[0].status, 500);
  assert.doesNotMatch(JSON.stringify(result), /private/);
  for (const origin of ["https://example.org", "https://dev.example.org"]) {
    assert.ok((await workerActivity("test", origin, { view: "logs" })).error);
  }
  await assert.rejects(workerActivity("test", site, { view: "logs", worker: "other" }));
  await assert.rejects(workerActivity("test", site, { view: "logs", minutes: 100000 }));
  assert.equal(count, 1);
});

test("metrics separate HTTP status from Worker outcome, deployment history strips email and annotations", async t => {
  routes(t, (path, init) => {
    if (path === "scripts/demo/deployments") {
      assert.equal(init.method, "GET");
      return { deployments: [{ id: "1", created_on: "today", author_email: "private", annotations: { message: "private" },
        versions: [{ version_id: "abc", percentage: 100 }] }] };
    }
    const body = JSON.parse(init.body);
    assert.equal(body.view, "calculations");
    assert.equal(body.parameters.filters.find(f => f.key === "$workers.eventType").value, "fetch");
    return { calculations: body.parameters.calculations.map(({ alias }, n) => ({ alias, aggregates: [{
      groupKey: "ok 401", value: [124, 3, 10][n], groups: [{ key: "$workers.outcome", value: "ok" },
        { key: "$workers.event.response.status", value: 401 }],
    }] })) };
  });
  const { groups } = await workerActivity("test", site, { view: "metrics" });
  assert.deepEqual(groups.map(g => [g.outcome, g.status, g.requests, g.cpuAvgMs, g.cpuP99Ms]), [["ok", 401, 124, 3, 10]]);
  const history = await workerActivity("test", site, { view: "deployments" });
  assert.equal(history.deployments[0].versions[0].percentage, 100);
  assert.doesNotMatch(JSON.stringify(history), /private/);
});

test("web search requires a completed search and HTTPS citations", async t => {
  const output = [{ type: "message", content: [{ type: "output_text", text: "A summary", annotations: [
    { type: "url_citation", url: "https://example.org/doc", title: "Reference" },
    { type: "url_citation", url: "javascript:alert(1)" },
  ] }] }];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.openai.com/v1/responses");
    const body = JSON.parse(init.body);
    assert.equal(body.store, false);
    assert.equal(body.tool_choice, "required");
    assert.equal(body.input, "public docs");
    return Response.json({ status: "completed", output });
  });
  const search = () => searchWeb("test", "gpt-6.3-astra", "public docs");
  assert.ok((await search()).error);
  output.push({ type: "web_search_call", status: "completed" });
  assert.deepEqual((await search()).sources, [{ url: "https://example.org/doc", title: "Reference" }]);
});
