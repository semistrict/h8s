import type { ChatFrame, ThreadUpdate } from "../agent/thread-stream";
import type { Application } from "../apps/model";

async function request(path: string, init?: RequestInit) {
  const response = await fetch("/api/threads" + path, init);
  if (response.status === 401) throw new Error("Session expired. Reload to sign in.");
  if (response.status === 403) throw new Error("You don’t have permission to do that.");
  if (response.status === 404) throw new Error("Conversation not found.");
  if (!response.ok) throw new Error("Could not reach the operator. Please try again.");
  return response;
}

export async function listApps(): Promise<Application[]> {
  return (await request("")).json();
}

export async function post(action: { type: "send"; prompt: string; id?: string; shareWith?: string } | { type: "stop" | "archive"; id: string } | { type: "share"; id: string; shareWith: string | null }) {
  const response = await request("", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(action),
  });
  return response.json() as Promise<{ id: string }>;
}

export async function readThread(id: string, signal: AbortSignal, publish: (frame: ChatFrame) => void) {
  const response = await request("?id=" + encodeURIComponent(id), { signal });
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let messages: ChatFrame["messages"] = [];
  let pending = "";
  let finished = false;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      const update: ThreadUpdate = JSON.parse(line);
      messages = [...messages.slice(0, update.keep), ...update.messages];
      publish({ messages, running: update.running, activity: update.activity, error: update.error });
      finished = !update.running;
    }
  }
  if (!finished) throw new Error("Connection interrupted. Reopen this chat to continue.");
}
