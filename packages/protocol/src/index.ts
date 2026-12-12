import { z } from "zod";

export const CloudProviderSchema = z.enum(["rewind", "aws", "gcp", "hetzner", "baremetal"]);
export type CloudProvider = z.infer<typeof CloudProviderSchema>;

export const SkillScopeSchema = z.enum(["global", "regional", "cloud"]);
export type SkillScope = z.infer<typeof SkillScopeSchema>;

export const WorkloadSpecSchema = z.object({
  id: z.string(),
  service: z.string(),
  version: z.string(),
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  port: z.number().int().positive(),
});
export type WorkloadSpec = z.infer<typeof WorkloadSpecSchema>;

export const RouteTargetSchema = z.object({
  id: z.string(),
  service: z.string(),
  version: z.string(),
  regionId: z.string(),
  nodeId: z.string(),
  address: z.string(),
  weight: z.number().int().min(0).max(100),
});
export type RouteTarget = z.infer<typeof RouteTargetSchema>;

export const NodeCommandSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("start_workload"),
    requestId: z.string(),
    spec: WorkloadSpecSchema,
  }),
  z.object({
    type: z.literal("stop_workload"),
    requestId: z.string(),
    workloadId: z.string(),
  }),
  z.object({
    type: z.literal("fetch_logs"),
    requestId: z.string(),
    workloadId: z.string(),
    tail: z.number().int().positive().default(100),
  }),
  z.object({
    type: z.literal("set_routes"),
    requestId: z.string(),
    service: z.string(),
    targets: z.array(RouteTargetSchema),
  }),
  z.object({
    type: z.literal("status"),
    requestId: z.string(),
  }),
]);
export type NodeCommand = z.infer<typeof NodeCommandSchema>;

export const WorkloadStatusSchema = z.object({
  id: z.string(),
  service: z.string(),
  version: z.string(),
  port: z.number().int(),
  status: z.enum(["starting", "running", "crashed", "stopped"]),
  pid: z.number().int().nullable(),
  restarts: z.number().int().default(0),
  startedAt: z.number().int(),
});
export type WorkloadStatus = z.infer<typeof WorkloadStatusSchema>;

export const NodeEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    nodeId: z.string(),
    regionId: z.string(),
    provider: CloudProviderSchema,
    ip: z.string(),
    role: z.enum(["worker", "proxy"]).default("worker"),
    workloads: z.array(WorkloadStatusSchema).default([]),
  }),
  z.object({
    type: z.literal("heartbeat"),
    nodeId: z.string(),
    ts: z.number().int(),
    workloads: z.array(WorkloadStatusSchema).default([]),
  }),
  z.object({
    type: z.literal("command_result"),
    requestId: z.string(),
    nodeId: z.string(),
    ok: z.boolean(),
    error: z.string().optional(),
    logs: z.array(z.string()).optional(),
    workloads: z.array(WorkloadStatusSchema).optional(),
  }),
  z.object({
    type: z.literal("workload_crashed"),
    nodeId: z.string(),
    workloadId: z.string(),
    service: z.string(),
    version: z.string(),
    exitCode: z.number().int().nullable(),
    tailLogs: z.array(z.string()).default([]),
  }),
]);
export type NodeEvent = z.infer<typeof NodeEventSchema>;

export interface RegionRegistration {
  regionId: string;
  provider: CloudProvider;
  locationHint?: string;
  displayName?: string;
}

export interface DeployRequest {
  service: string;
  version: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  port: number;
  strategy: "canary" | "rolling" | "direct";
  canaryRegion?: string;
  targetRegions?: string[];
  prompt?: string;
}

export interface RegionalRolloutDirective {
  intentVersion: number;
  rolloutId: string;
  service: string;
  baselineVersion: string | null;
  candidateVersion: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  port: number;
  strategy: "canary" | "rolling" | "direct";
  soakSeconds: number;
  prompt?: string;
}

export interface RegionalRolloutReport {
  intentVersion: number;
  rolloutId: string;
  regionId: string;
  service: string;
  candidateVersion: string;
  status: "soaking" | "promoted" | "rolled_back" | "failed";
  phase: string;
  diagnosis: string;
  evidence: string[];
  reportedAt: number;
}

export interface SkillDocument {
  name: string;
  scope: SkillScope;
  description: string;
  triggers: string[];
  markdown: string;
  updatedAt: number;
}

export interface RegionSummary {
  regionId: string;
  provider: CloudProvider;
  locationHint: string | null;
  status: "healthy" | "degraded" | "offline";
  connectedNodes: number;
  trafficWeight: number;
  activeVersion: string | null;
  lastHeartbeatAt: number | null;
}

export interface AuditEntry {
  id: string;
  scope: SkillScope;
  regionId: string | null;
  actor: string;
  skillName: string | null;
  action: string;
  detail: string;
  createdAt: number;
}

export interface GlobalRolloutRecord {
  id: string;
  intentVersion: number;
  service: string;
  baselineVersion: string | null;
  candidateVersion: string;
  strategy: string;
  phase: string;
  status: "in_progress" | "completed" | "halted" | "failed";
  canaryRegion: string | null;
  targetRegions: string[];
  regionStatuses: Record<string, { status: string; phase: string; diagnosis: string }>;
  diagnosis: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface NodeRecordView {
  nodeId: string;
  regionId: string;
  provider: CloudProvider;
  ip: string;
  role: "worker" | "proxy";
  status: "online" | "offline" | "cordoned";
  lastSeenAt: number;
  workloads: WorkloadStatus[];
}

export interface RegionalSnapshot {
  regionId: string;
  nodes: NodeRecordView[];
  routes: RouteTarget[];
  rollouts: Array<{
    id: string;
    intentVersion: number;
    service: string;
    baselineVersion: string | null;
    candidateVersion: string;
    phase: string;
    status: string;
    diagnosis: string | null;
    updatedAt: number;
  }>;
  pendingCommands: Array<{ nodeId: string; command: NodeCommand }>;
  audit: AuditEntry[];
}

export interface AgentTranscriptEntry {
  id: string;
  role: "user" | "assistant" | "tool";
  text: string;
  toolName?: string;
  createdAt: number;
}

export interface ClusterOverview {
  clusterId: string;
  intentVersion: number;
  regions: RegionSummary[];
  rollouts: GlobalRolloutRecord[];
  skills: SkillDocument[];
  audit: AuditEntry[];
  routes: RouteTarget[];
  transcript: AgentTranscriptEntry[];
}
