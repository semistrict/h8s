import assert from "node:assert/strict";
import test from "node:test";
import { threadStream } from "./src/agent/thread-stream.ts";
import { readThread } from "./src/chat/api.ts";

test("stream preserves user text across partial replies and excludes tool payloads", async (t) => {
  const entries = [
    { id: 1, model: [{ role: "user", content: "List skills" }] },
    { id: 2, model: [{ role: "toolResult", content: "private tool payload" }] },
  ];
  const live = (content) => ({ entries, docs: { "pi.live": { run: {}, generation: {
    message: { role: "assistant", content: [{ type: "text", text: content }] },
  } } } });
  let stopped = false;
  const stream = await threadStream({ watch: async () => ({
    value: live("Reading"),
    closed: new Promise(() => {}),
    async start(listener) {
      await listener({ kind: "value", value: live("Reading Git") });
      await listener({ kind: "value", value: {
        entries: [...entries, { id: 3, model: [{ role: "assistant", content: "✓ Finished" }] }], docs: {},
      } });
    },
    async stop() { stopped = true; },
  }) });
  t.mock.method(globalThis, "fetch", async () => new Response(stream));
  const frames = [];
  await readThread("thread", new AbortController().signal, (frame) => frames.push(frame));
  assert.deepEqual(frames.map((f) => f.messages.map((m) => m.content)), [
    ["List skills", "Reading"], ["List skills", "Reading Git"], ["List skills", "✓ Finished"],
  ]);
  assert.deepEqual(frames.map((f) => f.running), [true, true, false]);
  assert.ok(stopped);
});

test("an app tool starting and finishing updates progress without exposing arguments or output", async (t) => {
  const entries = [{ id: 1, model: [{ role: "user", content: "Connect the app" }] }];
  const active = { name: "connect_site", status: "running", output: "hidden payload" };
  const live = (tools) => ({ entries, docs: { "pi.live": { run: {}, tools } } });
  const stream = await threadStream({ watch: async () => ({
    value: live([]), closed: new Promise(() => {}),
    async start(listener) {
      for (const value of [live([active]), live([]), { entries, docs: {} }]) {
        await listener({ kind: "value", value });
      }
    },
    async stop() {},
  }) });
  t.mock.method(globalThis, "fetch", async () => new Response(stream));
  const frames = [];
  await readThread("app", new AbortController().signal, (frame) => frames.push(frame));
  assert.deepEqual(frames.map((frame) => frame.activity), [undefined, "Checking website", undefined, undefined]);
  assert.doesNotMatch(JSON.stringify(frames), /hidden payload/);
});

test("agent messages appear as attributed notes and cannot impersonate a user prompt", async (t) => {
  const entries = [{ id: 21, kind: "h8s.event", model: [
    { role: "user", content: "[message #8 from Orders] Paused rollout" },
  ] }];
  const stream = await threadStream({ watch: async () => ({
    value: { entries, docs: {} }, closed: new Promise(() => {}), async stop() {},
  }) });
  t.mock.method(globalThis, "fetch", async () => new Response(stream));
  const frames = [];
  await readThread("app", new AbortController().signal, (frame) => frames.push(frame));
  const [note] = frames[0].messages;
  assert.equal(note.role, "assistant");
  assert.match(note.content, /from Orders/);
  assert.match(note.content, /Paused rollout/);
});

test("a withdrawn share stops a live watch before publishing another frame", async () => {
  let shared = true;
  let stopped = false;
  const stream = await threadStream({ watch: async () => ({
    value: { entries: [], docs: { "pi.live": { run: {} } } },
    closed: new Promise(() => {}),
    async start(listener) {
      shared = false;
      await listener({ kind: "value", value: {
        entries: [{ id: 1, model: [{ role: "assistant", content: "private" }] }], docs: {},
      } });
    },
    async stop() { stopped = true; },
  }) }, () => shared);
  const frame = JSON.parse(await new Response(stream).text());
  assert.deepEqual(frame.messages, []);
  assert.equal(frame.running, true);
  assert.ok(stopped);
});
