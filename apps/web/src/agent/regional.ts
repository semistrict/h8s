import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { RegionalRolloutReport } from "@h8s/protocol";
import type { Env } from "../env";
import type { GlobalAgentDO } from "../do/global-agent";
import type { RegionAgentDO } from "../do/region-agent";
import { messageInstructions } from "./events";
import { awsEc2Call, gcpComputeCall, rewindClusterCall } from "./cloud-tools";

function jsonResult(value: unknown) {
  return { output: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

export function regionalAgent(regionId: string, controller: () => DurableObjectStub<RegionAgentDO>,
  host: Pick<GlobalAgentDO, "reportRegionRollout">, env: Env, skills: ToolRegistration[]) {
  const systemPrompt = [
    messageInstructions,
    `You are the regional control-plane agent for hallucin8s (region: ${regionId}).`,
    "You have NO hardcoded controllers. Always load the relevant Markdown skill(s) via `list_skills` / `load_skill` before acting.",
    "For raw cloud provisioning or debugging, use `aws_ec2_call`, `gcp_compute_call`, or `rewind_cluster_call` guided by `skills/cloud/*`.",
    "Keep all decisions grounded in observed tool outputs and logs, and report regional rollout outcomes to GlobalAgent via `report_to_global`.",
  ].join("\n");

  const tools = [
    ...skills,
    defineTool({
      name: "list_nodes",
      description: "List all worker and proxy nodes in this region with their live workloads.",
      replay: "safe",
      parameters: { type: "object", properties: {} },
      execute: async () => jsonResult(await controller().getOnlineNodes()),
    }),
    defineTool({
      name: "get_rollout",
      description: "Fetch a persisted regional rollout checkpoint row by rolloutId.",
      replay: "safe",
      parameters: {
        type: "object",
        properties: { rolloutId: { type: "string" } },
        required: ["rolloutId"],
      },
      execute: async (args) => controller().getRollout(args),
    }),
    defineTool({
      name: "save_rollout",
      description: "Insert or update a regional rollout checkpoint row in SQLite.",
      replay: "safe",
      parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: true },
      execute: async (args) => controller().saveRollout(args),
    }),
    defineTool({
      name: "send_node_command",
      description: "Send a raw NodeCommand (`start_workload`, `stop_workload`, `fetch_logs`, `status`) to a node.",
      replay: "unsafe",
      parameters: {
        type: "object",
        properties: {
          nodeId: { type: "string" },
          command: { type: "object" },
        },
        required: ["nodeId", "command"],
      },
      execute: async (args) => controller().sendNodeCommand(args),
    }),
    defineTool({
      name: "get_command_results",
      description: "Read recent completed command results (including fetched workload logs) from SQLite.",
      replay: "safe",
      parameters: {
        type: "object",
        properties: { limit: { type: "number" } },
      },
      execute: async (args) => controller().getCommandResults(args),
    }),
    defineTool({
      name: "set_routes",
      description: "Set weighted traffic targets for a service in this region, pushing updates to proxies and GlobalAgent.",
      replay: "safe",
      parameters: {
        type: "object",
        properties: {
          service: { type: "string" },
          targets: { type: "array", items: { type: "object" } },
        },
        required: ["service", "targets"],
      },
      execute: async (args) => controller().setRoutes(args),
    }),
    defineTool({
      name: "schedule_wakeup",
      description: "Schedule a future Durable Object alarm that will wake this regional agent with a prompt.",
      replay: "safe",
      parameters: {
        type: "object",
        properties: {
          reason: { type: "string" },
          delaySec: { type: "number" },
          payload: { type: "object" },
        },
        required: ["reason", "delaySec"],
      },
      execute: async (args) => controller().scheduleWakeup(args),
    }),
    defineTool({
      name: "report_to_global",
      description: "Report regional rollout progress, promotion, or rollback up to GlobalAgentDO.",
      replay: "unsafe",
      parameters: {
        type: "object",
        properties: {
          intentVersion: { type: "number" },
          rolloutId: { type: "string" },
          service: { type: "string" },
          candidateVersion: { type: "string" },
          status: { type: "string", enum: ["soaking", "promoted", "rolled_back", "failed"] },
          phase: { type: "string" },
          diagnosis: { type: "string" },
          evidence: { type: "array", items: { type: "string" } },
        },
        required: ["intentVersion", "rolloutId", "service", "candidateVersion", "status", "phase", "diagnosis"],
      },
      execute: async (args) => {
        const a = args as Omit<RegionalRolloutReport, "regionId" | "reportedAt">;
        const report: RegionalRolloutReport = {
          ...a,
          regionId: regionId,
          evidence: a.evidence ?? [],
          reportedAt: Date.now(),
        };
        const res = await host.reportRegionRollout(report);
        return jsonResult(res);
      },
    }),
    defineTool({
      name: "aws_ec2_call",
      description: "Invoke the raw AWS EC2 Query API (SigV4-signed by the DO; no abstraction layer).",
      replay: "unsafe",
      parameters: {
        type: "object",
        properties: {
          region: { type: "string" },
          action: { type: "string" },
          params: { type: "object" },
        },
        required: ["region", "action"],
      },
      execute: async (args) => {
        const input = args as { region: string; action: string; params?: Record<string, string> };
        return jsonResult(await awsEc2Call(env, input));
      },
    }),
    defineTool({
      name: "gcp_compute_call",
      description: "Invoke the raw GCP Compute Engine v1 REST API (authenticated with Service Account OAuth2 JWT).",
      replay: "unsafe",
      parameters: {
        type: "object",
        properties: {
          method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
          path: { type: "string" },
          body: { type: "object" },
        },
        required: ["method", "path"],
      },
      execute: async (args) => {
        const input = args as {
          method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
          path: string;
          body?: Record<string, unknown>;
        };
        return jsonResult(await gcpComputeCall(env, input));
      },
    }),
    defineTool({
      name: "rewind_cluster_call",
      description: "Invoke a raw Rewind VM ClusterService RPC via the local bridge.",
      replay: "unsafe",
      parameters: {
        type: "object",
        properties: {
          rpc: { type: "string" },
          params: { type: "object" },
        },
        required: ["rpc"],
      },
      execute: async (args) => {
        const input = args as { rpc: string; params?: Record<string, unknown> };
        return jsonResult(await rewindClusterCall(env, input));
      },
    }),
    defineTool({
      name: "record_audit",
      description: "Append an entry to the regional audit log.",
      replay: "safe",
      parameters: {
        type: "object",
        properties: {
          skillName: { type: "string" },
          action: { type: "string" },
          detail: { type: "string" },
        },
        required: ["action", "detail"],
      },
      execute: async (args) => controller().recordAudit(args),
    }),
  ];

  return { systemPrompt, tools };
}
