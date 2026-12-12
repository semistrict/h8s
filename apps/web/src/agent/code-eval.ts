import { RpcTarget, type WorkerEntrypoint } from "cloudflare:workers";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi } from "@earendil-works/pi-durable";
import { activityRequest } from "../connections/worker-activity";
import { toolFailed, type ToolSummary } from "./tool-status";
import { z } from "zod";

const maxSource = 16_384;
const maxOutput = 16_384;
const input = z.strictObject({ code: z.string().trim().min(1).max(maxSource) });

// These are the only RPC methods the snippet receives. Pi resolves each nested
// call against this conversation's tools, retaining the owner and audit context.
class Integrations extends RpcTarget {
  #api: ToolExecutionApi;
  #context: Context;
  #calls: ToolSummary[];

  constructor(api: ToolExecutionApi, context: Context, calls: ToolSummary[]) {
    super();
    this.#calls = calls;
    this.#api = api;
    this.#context = context;
  }

  async #call(name: string, args: Record<string, string | number> = {}) {
    if (this.#calls.length >= 8) throw new Error("Integration call limit exceeded");
    const call: ToolSummary = { name, status: "interrupted" };
    if (typeof args.provider === "string") call.provider = args.provider;
    if (name === "get_cloudflare_activity" || name === "list_cloudflare_workers") call.provider = "cloudflare";
    this.#calls.push(call);
    const started = Date.now();
    try {
      const result = await this.#api.executeTool(name, args, this.#context);
      if (result.isError || typeof result.structuredOutput !== "string") throw new Error("Integration unavailable");
      const value: unknown = JSON.parse(result.structuredOutput);
      call.status = toolFailed(value) ? "failed" : "done";
      return value;
    } catch (error) {
      call.status = "failed";
      throw error;
    } finally {
      call.durationMs = Date.now() - started;
    }
  }

  listRepositories() { return this.#call("list_repositories"); }
  listProjects() { return this.#call("list_cloud_targets", { provider: "google" }); }
  listAccounts() { return this.#call("list_cloud_targets", { provider: "cloudflare" }); }
  listWorkers(query?: string, accountId?: string) {
    const args: Record<string, string> = {};
    if (query !== undefined) args.query = z.string().max(128).parse(query);
    if (accountId !== undefined) args.accountId = z.string().max(32).parse(accountId);
    return this.#call("list_cloudflare_workers", args);
  }
  workerActivity(input: unknown) {
    return this.#call("get_cloudflare_activity", activityRequest.parse(input));
  }
  inspectRepository(repository: string) {
    return this.#call("inspect_selected_repository", { repository: z.string().max(512).parse(repository) });
  }
  getApp() { return this.#call("get_app"); }
  listApps() { return this.#call("list_apps"); }
  listRegions() { return this.#call("list_regions"); }
}

declare abstract class Runner extends WorkerEntrypoint {
  abstract run(integrations: Integrations): Promise<string>;
}

// The entrypoint receives a per-call capability, never the parent Worker's env.
// Keep the model-supplied module separate from the runner.
const runner = `
import { WorkerEntrypoint } from "cloudflare:workers";
import run from "./snippet.js";
export default class extends WorkerEntrypoint {
  async run(api) {
    const env = {
      github: { listRepositories: () => api.listRepositories(), inspectRepository: repo => api.inspectRepository(repo) },
      google: { listProjects: () => api.listProjects() },
      cloudflare: { listAccounts: () => api.listAccounts(), listWorkers: (query, accountId) => api.listWorkers(query, accountId),
        activity: input => api.workerActivity(input) },
      h8s: { getApp: () => api.getApp(), listApps: () => api.listApps(), listRegions: () => api.listRegions() },
    };
    const logs = [];
    let remaining = 4096;
    const log = (...args) => {
      if (!remaining || logs.length >= 64) return;
      const line = args.map(value => typeof value === "string" ? value : JSON.stringify(value)).join(" ").slice(0, remaining);
      remaining -= line.length;
      logs.push(line);
    };
    try {
      const result = await run(env, { log, info: log, warn: log, error: log });
      const text = JSON.stringify({ ok: true, result: result ?? null, logs });
      if (text.length > ${maxOutput}) throw new Error("Output exceeds 16 KiB. Return a smaller summary.");
      return text;
    } catch (error) {
      return JSON.stringify({ ok: false, error: String(error).slice(0, 1024), logs });
    }
  }
}`;

export function codeEvalTool(loader: WorkerLoader) {
  return defineTool({
    name: "code_eval",
    callers: ["model"],
    replay: "safe",
    description: [
      "Run a JavaScript async function body in a fresh isolated Worker. Use return for JSON, console.log for diagnostics.",
      "Await up to eight read-only calls using the current app's integrations. Inventory returns {items:[{id,name}],truncated} or {error}.",
      "env.github.listRepositories(), env.github.inspectRepository('semistrict/repo'), env.google.listProjects(), env.cloudflare.listAccounts(),",
      "env.cloudflare.listWorkers(query?, accountId?) returns {items:[{name,modified,domains:[{hostname,environment}]}],truncated,warning?} or {error}.",
      "env.cloudflare.activity({view, minutes?, accountId?}) for the connected site. view is logs, errors, metrics or deployments.",
      "env.h8s.getApp(), env.h8s.listApps(), env.h8s.listRegions(). No raw network, packages, filesystem or secrets. Keep output under 16 KiB.",
    ].join(" "),
    parameters: {
      type: "object", additionalProperties: false,
      properties: { code: { type: "string", minLength: 1, maxLength: maxSource } },
      required: ["code"],
    },
    execute: async (args, api, context) => {
      const calls: ToolSummary[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const { code } = input.parse(args);
        const worker = loader.load({
          compatibilityDate: "2026-12-01",
          compatibilityFlags: ["disallow_importable_env"],
          mainModule: "runner.js",
          modules: {
            "runner.js": runner,
            "snippet.js": `export default async function(env, console) {\n${code}\n}`,
          },
          env: {},
          globalOutbound: null,
          limits: { cpuMs: 100, subRequests: 8 },
        });
        const text = await Promise.race([
          worker.getEntrypoint<Runner>().run(new Integrations(api, context, calls)),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Code evaluation timed out")), 30_000);
          }),
        ]);
        if (typeof text !== "string" || new TextEncoder().encode(text).length > maxOutput) {
          throw new Error("Output exceeds 16 KiB. Return a smaller summary.");
        }
        return { details: { calls }, isError: !JSON.parse(text).ok, output: [{ type: "text" as const, text }] };
      } catch (error) {
        const text = JSON.stringify({ ok: false, error: String(error).slice(0, 1024) });
        return { details: { calls }, isError: true, output: [{ type: "text" as const, text }] };
      } finally {
        clearTimeout(timer);
      }
    },
  });
}
