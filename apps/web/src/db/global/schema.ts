import type { AppConfig } from "../../apps/model";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const clusterMeta = sqliteTable("h8s_cluster_meta", {
  id: integer("id").primaryKey(),
  clusterId: text("cluster_id").notNull(),
  intentVersion: integer("intent_version").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

export const regions = sqliteTable("h8s_regions", {
  regionId: text("region_id").primaryKey(),
  provider: text("provider").notNull(),
  locationHint: text("location_hint"),
  displayName: text("display_name"),
  status: text("status").notNull().default("healthy"),
  connectedNodes: integer("connected_nodes").notNull().default(0),
  trafficWeight: integer("traffic_weight").notNull().default(50),
  activeVersion: text("active_version"),
  lastHeartbeatAt: integer("last_heartbeat_at"),
  createdAt: integer("created_at").notNull(),
});

export const skills = sqliteTable("h8s_skills", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  scope: text("scope").notNull(),
  description: text("description").notNull(),
  triggersJson: text("triggers_json").notNull(),
  markdown: text("markdown").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const globalRollouts = sqliteTable("h8s_global_rollouts", {
  id: text("id").primaryKey(),
  intentVersion: integer("intent_version").notNull(),
  service: text("service").notNull(),
  baselineVersion: text("baseline_version"),
  candidateVersion: text("candidate_version").notNull(),
  command: text("command").notNull(),
  argsJson: text("args_json").notNull(),
  envJson: text("env_json").notNull(),
  port: integer("port").notNull(),
  strategy: text("strategy").notNull(),
  phase: text("phase").notNull(),
  status: text("status").notNull(),
  canaryRegion: text("canary_region"),
  targetRegionsJson: text("target_regions_json").notNull(),
  regionStatusesJson: text("region_statuses_json").notNull(),
  diagnosis: text("diagnosis"),
  prompt: text("prompt"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const globalRoutes = sqliteTable("h8s_global_routes", {
  id: text("id").primaryKey(),
  service: text("service").notNull(),
  version: text("version").notNull(),
  regionId: text("region_id").notNull(),
  nodeId: text("node_id").notNull(),
  address: text("address").notNull(),
  weight: integer("weight").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const auditLog = sqliteTable("h8s_audit_log", {
  id: text("id").primaryKey(),
  scope: text("scope").notNull(),
  regionId: text("region_id"),
  actor: text("actor").notNull(),
  skillName: text("skill_name"),
  action: text("action").notNull(),
  detail: text("detail").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const threads = sqliteTable("h8s_threads", {
  sharedOrgId: text("shared_org_id"),
  parentId: text("parent_id"),
  app: text("app", { mode: "json" }).$type<AppConfig>(),
  id: text("id").primaryKey(),
  owner: text("owner").notNull(),
  conversation: integer("conversation").notNull().unique(),
  title: text("title").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const regionWakes = sqliteTable("h8s_region_wakes", {
  regionId: text("region_id").primaryKey(),
  at: integer("at").notNull(),
});

export const agentEvents = sqliteTable("h8s_agent_events", {
  seq: integer("seq").primaryKey({ autoIncrement: true }),
  owner: text("owner"),
  sender: text("sender").notNull(),
  recipient: text("recipient"),
  topic: text("topic").notNull(),
  body: text("body").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const agentInboxes = sqliteTable("h8s_agent_inboxes", {
  agent: text("agent").primaryKey(),
  topics: text("topics", { mode: "json" }).$type<string[]>().notNull(),
  cursor: integer("cursor").notNull(),
});
