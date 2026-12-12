import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Conversation, ConversationView, LiveState } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { integrationProvider, failedOutput, type ToolSummary } from "./tool-status.ts";

export type ChatMessage = { id: string; role: "user" | "assistant"; content: string; calls?: ToolSummary[] };
export type ChatFrame = { messages: ChatMessage[]; running: boolean; activity?: string; error?: string };

// Keep the unchanged prefix in the browser instead of retransmitting history for every token.
export type ThreadUpdate = ChatFrame & { keep: number };

function visibleText(message: Message) {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
}

const activityLabels: Record<string, string> = {
  web_search: "Searching the web", get_cloudflare_activity: "Checking Worker activity",
  list_cloudflare_workers: "Finding Cloudflare Workers", list_cloud_targets: "Reading cloud inventory", list_repositories: "Reading GitHub repositories",
  code_eval: "Running JavaScript",
  rename_app: "Renaming app", inspect_repository: "Inspecting GitHub repository", configure_app: "Saving app settings", connect_site: "Checking website", get_app: "Checking app settings",
  subscribe_events: "Updating subscriptions", read_events: "Reading events", list_agents: "Finding agents",
  send_message: "Sending a note", start_subagent: "Consulting a specialist",
  monitor_site: "Updating monitoring", list_regions: "Checking regions", list_apps: "Reading inventory", deploy_app: "Starting rollout",
  list_skills: "Finding skills", load_skill: "Reading skill", get_region_snapshot: "Checking workloads",
};

function frame(view: ConversationView): ChatFrame {
  const messages: ChatMessage[] = [];
  const live = view.docs["pi.live"] as LiveState | undefined;
  const calls = new Map<string, ToolSummary>();
  const children = new Map<ToolSummary, ToolSummary[]>();

  // Coalesce consecutive calls into one disclosure. Project only public status
  // fields into the stream, including for owners who later share a chat.
  function appendCall(id: string, call: ToolSummary) {
    const last = messages.at(-1);
    if (last?.calls) last.calls.push(call);
    else messages.push({ id: "tools-" + id, role: "assistant", content: "Tool calls", calls: [call] });
  }

  for (const entry of view.entries) {
    entry.model?.forEach((message, index) => {
      if (message.role === "toolResult" && message.toolName) {
        const call = calls.get(message.toolCallId);
        const status = message.isError || failedOutput(message.content) ? "failed" : "done";
        const summary = { name: message.toolName, status, durationMs: message.durationMs } satisfies ToolSummary;
        if (call) Object.assign(call, summary);
        else appendCall(String(entry.id), summary);
        if (message.toolName === "code_eval") {
          const details = message.details as { calls?: ToolSummary[] } | undefined;
          if (details?.calls?.length) children.set(call ?? summary, details.calls.map(child => ({
            name: child.name, status: child.status, durationMs: child.durationMs,
            provider: integrationProvider(child.provider), nested: true,
          })));
        }
        return;
      }
      if (message.role !== "user" && message.role !== "assistant") return;
      if (entry.kind === "h8s.event") {
        messages.push({ id: String(entry.id), role: "assistant", content: visibleText(message).replace(/[\`*_{}[\]<>#]/g, "\\$&") });
        return;
      }
      const content = visibleText(message);
      if (content) messages.push({ id: `${entry.id}-${index}`, role: message.role, content });
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block.type !== "toolCall") continue;
          const slot = live?.tools?.find(tool => tool.callId === block.id);
          const call: ToolSummary = { name: block.name, provider: integrationProvider(block.arguments?.provider),
            status: slot && slot.status !== "done" ? "running" : "interrupted" };
          calls.set(block.id, call);
          appendCall(String(entry.id), call);
        }
      }
    });
  }
  // Parallel tools can finish out of order. Attach each integration to its own parent.
  for (const message of messages) {
    if (message.calls) message.calls = message.calls.flatMap(call => [call, ...(children.get(call) ?? [])]);
  }
  const partial = live?.generation?.message;
  if (partial) {
    const content = visibleText(partial as Message);
    if (content) messages.push({ id: "partial", role: "assistant", content });
  }
  const failed = !live?.run && live?.runFailure && live.runFailure.reason !== "aborted";
  const tool = live?.tools?.find((slot) => slot.status === "running");
  const activity = tool && activityLabels[tool.name];
  return { messages, activity, running: !!live?.run, error: failed ? "The agent could not finish this turn. Try again." : undefined };
}

// The watch attaches before the first frame, so a fast answer cannot race the subscription.
export async function threadStream(conversation: Conversation, canRead?: () => boolean) {
  const watch = await conversation.watch(BACKGROUND_CONTEXT, { min: 500 });
  const encoder = new TextEncoder();
  let ended = false;
  let lastActivity: string | undefined;
  let previous: ChatMessage[] = [];
  return new ReadableStream<Uint8Array>({
    type: "bytes",
    start(controller) {
      function publish(view: ConversationView) {
        if (ended) return;
        if (canRead && !canRead()) {
          ended = true;
          controller.close();
          void watch.stop();
          return;
        }
        const update = frame(view);
        let keep = 0;
        while (keep < previous.length && previous[keep].id === update.messages[keep]?.id &&
          previous[keep].content === update.messages[keep].content &&
          JSON.stringify(previous[keep].calls) === JSON.stringify(update.messages[keep].calls)) keep++;
        if (update.running && lastActivity === update.activity && keep === previous.length && keep === update.messages.length && keep > 0) return;
        lastActivity = update.activity;
        previous = update.messages;
        const delta: ThreadUpdate = { ...update, keep, messages: update.messages.slice(keep) };
        controller.enqueue(encoder.encode(JSON.stringify(delta) + "\n"));
        if (!update.running) {
          ended = true;
          controller.close();
          void watch.stop();
        }
      }
      void watch.closed.then(() => {
        if (!ended) controller.error(new Error("Conversation watch interrupted"));
      });
      publish(watch.value);
      if (!ended) watch.start(async (call) => {
        if (call.kind === "value") publish(call.value);
      });
    },
    async cancel() {
      ended = true;
      await watch.stop();
    },
  });
}
