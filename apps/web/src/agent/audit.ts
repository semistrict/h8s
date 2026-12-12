import { GenerationTask, ToolTask, hook } from "@earendil-works/pi-durable";
import { audit, type AuditContext } from "../audit";
import type { Env } from "../env";
import { integrationProvider, failedOutput } from "./tool-status";

async function digest(value: string) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}

// Hooks cover all registered tools, including nested integration calls and
// failed validation. Each replay gets a new row with the original call ID.
export function auditHooks(env: Env, actor: (conversation: number) => AuditContext) {
  return [
    hook(GenerationTask, {
      async beforeProviderRequest({ model }, api) {
        await audit(env, { ...actor(api.conversationId), action: "model.request", outcome: "started",
          correlation: String(api.taskId), provider: model.provider, model: model.id });
        return undefined;
      },
      async afterResponse(message, api) {
        await audit(env, { ...actor(api.conversationId), action: "model.response",
          outcome: message.stopReason === "aborted" ? "aborted" : message.stopReason === "error" ? "failed" : "ok",
          correlation: String(api.taskId), provider: message.provider, model: message.model,
          inputTokens: message.usage.input, outputTokens: message.usage.output });
      },
    }),
    hook(ToolTask, {
      async beforeTool(call, api) {
        const code = call.name === "code_eval" && call.arguments.code;
        const codeHash = typeof code === "string" ? await digest(code) : undefined;
        const path = call.name === "integration_get" && call.arguments.path;
        const pathHash = typeof path === "string" ? await digest(path.split("?")[0]) : undefined;
        const provider = call.name === "web_search" ? "openai"
          : call.name === "list_cloudflare_workers" || call.name === "get_cloudflare_activity" ? "cloudflare"
          : integrationProvider(call.arguments.provider);
        await audit(env, { ...actor(api.conversationId), action: "tool." + call.name, outcome: "started",
          correlation: call.id, parent: call.parent?.callId, codeHash, pathHash, provider });
        return undefined;
      },
      async afterTool(call, result, api) {
        const read = call.name === "integration_get";
        const status = read ? (result.details as { status?: number } | undefined)?.status : undefined;
        const failed = result.isError || failedOutput(result.output);
        await audit(env, { ...actor(api.conversationId), action: "tool." + call.name,
          outcome: status === 401 || status === 403 ? "denied" : failed ? "failed" : "ok",
          provider: read ? integrationProvider(call.arguments.provider) : undefined, status,
          correlation: call.id, parent: call.parent?.callId });
        return undefined;
      },
    }),
  ];
}
