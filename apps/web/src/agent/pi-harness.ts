import { auditHooks } from "./audit";
import type { AuditContext } from "../audit";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AgentTranscriptEntry } from "@h8s/protocol";
import { createModels, fauxProvider, type FauxResponseFactory, type Message, type ToolResultMessage } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import {
  createRegistry,
  defineExtension,
  Harness,
  section,
  type ModelRef,
  type ToolRegistration,
  type Wake,
} from "@earendil-works/pi-durable";
import {
  openDurableObjectSqliteStorage,
  type DurableObjectSqliteStorage,
} from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { Env } from "../env";
import { workersAIProvider, modelId } from "./workers-ai";
import { createDeterministicFauxResponder } from "./faux-operator";

export interface AgentRuntime {
  harness: Harness;
  modelRef: ModelRef;
  isRealLlm: boolean;
  submitAndWait(input: string): Promise<string>;
  submitFollowUpOrWait(input: string): Promise<void>;
  getTranscript(limit?: number): Promise<AgentTranscriptEntry[]>;
  close(): Promise<void>;
}

function resolveModels(env: Env, scope: "global" | "regional") {
  const envMap: Record<string, string | undefined> = {
    ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY,
    OPENAI_API_KEY: env.OPENAI_API_KEY,
    GEMINI_API_KEY: env.GEMINI_API_KEY,
  };

  const models = createModels({
    authContext: {
      env: async (name: string) => envMap[name],
      fileExists: async () => false,
    },
  });

  const preferred = env.H8S_LLM_PROVIDER?.trim() || "auto";

  if (preferred === "workers-ai") {
    if (!env.AI) throw new Error("Workers AI binding is missing");
    const provider = workersAIProvider(env.AI);
    models.setProvider(provider);
    return { models, modelRef: { provider: provider.id, modelId }, isRealLlm: true };
  }

  if ((preferred === "auto" || preferred === "anthropic") && env.ANTHROPIC_API_KEY?.trim()) {
    models.setProvider(anthropicProvider());
    return {
      models,
      modelRef: { provider: "anthropic", modelId: env.H8S_LLM_MODEL?.trim() || "claude-sonnet-4-5" },
      isRealLlm: true,
    };
  }

  if (preferred === "openai" && !env.OPENAI_API_KEY?.trim()) {
    throw new Error("OpenAI is selected but OPENAI_API_KEY is missing");
  }
  if ((preferred === "auto" || preferred === "openai") && env.OPENAI_API_KEY?.trim()) {
    models.setProvider(openaiProvider());
    return {
      models,
      modelRef: { provider: "openai", modelId: env.H8S_LLM_MODEL?.trim() || "gpt-6.3-astra" },
      isRealLlm: true,
    };
  }

  if ((preferred === "auto" || preferred === "google") && env.GEMINI_API_KEY?.trim()) {
    models.setProvider(googleProvider());
    return {
      models,
      modelRef: { provider: "google", modelId: env.H8S_LLM_MODEL?.trim() || "gemini-2.5-pro" },
      isRealLlm: true,
    };
  }

  // Zero-token deterministic mode: runs the exact same Pi Durable Harness + defineTool + SQLite stack!
  const faux = fauxProvider({
    provider: "h8s-faux",
    models: [{ id: "skill-sim", name: "h8s deterministic skill simulator" }],
    tokensPerSecond: 1_000_000,
  });
  const responder = createDeterministicFauxResponder(scope);
  // Long-lived objects serve many independent chats. Replenish each simulated step.
  const respond: FauxResponseFactory = (...args) => {
    faux.appendResponses([respond]);
    return responder(...args);
  };
  faux.setResponses(Array(16).fill(respond));
  models.setProvider(faux.provider);

  return {
    models,
    modelRef: { provider: "h8s-faux", modelId: "skill-sim" },
    isRealLlm: false,
  };
}

/**
 * Opens a crash-safe, multi-turn Pi Durable `Harness` inside a SQLite Durable Object (`pi_*` tables),
 * coexisting cleanly with Drizzle-managed `h8s_*` tables and DO alarms.
 */
export async function openPiAgentRuntime(params: {
  storage: DurableObjectStorage;
  prefix?: string;
  env: Env;
  scope: "global" | "regional";
  actor: (conversation: number) => AuditContext;
  systemPrompt: string;
  tools: readonly ToolRegistration[];
  applicationTools?: readonly ToolRegistration[];
  onWake?: (wake: Wake) => void;
}): Promise<AgentRuntime> {
  const piStorage = await openDurableObjectSqliteStorage(
    params.storage as unknown as DurableObjectSqliteStorage,
    { prefix: params.prefix ?? "pi_" },
  );

  const { models, modelRef, isRealLlm } = resolveModels(params.env, params.scope);
  const registry = createRegistry();
  registry.install(
    defineExtension({
      name: `h8s-${params.scope}`,
      hooks: auditHooks(params.env, params.actor),
      sections: [
        section("h8s-system", ({ agent }) => agent.instructions ? undefined : params.systemPrompt, { tag: false }),
      ],
      tools: [...params.tools, ...(params.applicationTools ?? [])],
    }),
  );

  const harness = await Harness.open(
    piStorage,
    {
      models,
      registry,
      onWake: (wake) => {
        if (params.onWake) params.onWake(wake);
        else if (wake.at !== undefined) {
          void params.storage.getAlarm().then((existing) => {
            if (!existing || wake.at! < existing) {
              return params.storage.setAlarm(wake.at!);
            }
          });
        }
      },
    },
    BACKGROUND_CONTEXT,
  );

  const conv = await harness.root(BACKGROUND_CONTEXT, {
    agent: { model: modelRef, maxTurns: 24, tools: params.tools },
  });
  await conv.configure({ model: modelRef, maxTurns: 24, tools: params.tools }, BACKGROUND_CONTEXT);

  let inFlightTurn = false;

  return {
    harness,
    modelRef,
    isRealLlm,
    async submitAndWait(input: string): Promise<string> {
      inFlightTurn = true;
      try {
        const sub = await conv.submit(
          { type: "input", content: input, whenBusy: "followUp" },
          BACKGROUND_CONTEXT,
        );
        await sub.wait(BACKGROUND_CONTEXT);
        await conv.waitForIdle(BACKGROUND_CONTEXT);
        const view = await conv.context(BACKGROUND_CONTEXT);
        for (let i = view.messages.length - 1; i >= 0; i--) {
          const m = view.messages[i];
          if (m.role === "assistant") {
            return formatMessageText(m);
          }
        }
        return "";
      } finally {
        inFlightTurn = false;
      }
    },
    async submitFollowUpOrWait(input: string): Promise<void> {
      const sub = await conv.submit(
        { type: "input", content: input, whenBusy: "followUp" },
        BACKGROUND_CONTEXT,
      );
      if (!inFlightTurn) {
        await sub.wait(BACKGROUND_CONTEXT);
        await conv.waitForIdle(BACKGROUND_CONTEXT);
      }
    },
    async getTranscript(limit = 40): Promise<AgentTranscriptEntry[]> {
      const view = await conv.context(BACKGROUND_CONTEXT);
      const slice = view.messages.slice(-limit);
      return slice.map((m, idx): AgentTranscriptEntry => {
        if (m.role === "toolResult") {
          const tr = m as ToolResultMessage;
          return {
            id: `msg-${idx}`,
            role: "tool",
            toolName: tr.toolName,
            text: formatMessageText(tr).slice(0, 600),
            createdAt: tr.timestamp ?? Date.now(),
          };
        }
        return {
          id: `msg-${idx}`,
          role: m.role === "assistant" ? "assistant" : "user",
          text: formatMessageText(m).slice(0, 600),
          createdAt: m.timestamp ?? Date.now(),
        };
      });
    },
    async close(): Promise<void> {
      await harness.close(BACKGROUND_CONTEXT);
    },
  };
}

function formatMessageText(m: Message): string {
  if (typeof m.content === "string") return m.content;
  if (!Array.isArray(m.content)) return "";
  return m.content
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "toolCall") {
        return `→ ${block.name}(${JSON.stringify(block.arguments)})`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}
