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
