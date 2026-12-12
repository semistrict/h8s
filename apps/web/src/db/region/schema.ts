import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const regionMeta = sqliteTable("h8s_region_meta", {
  id: integer("id").primaryKey(),
  regionId: text("region_id").notNull(),
  provider: text("provider").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const nodes = sqliteTable("h8s_nodes", {
  nodeId: text("node_id").primaryKey(),
  provider: text("provider").notNull(),
  ip: text("ip").notNull(),
  role: text("role").notNull().default("worker"),
  status: text("status").notNull().default("online"),
  workloadsJson: text("workloads_json").notNull().default("[]"),
  lastSeenAt: integer("last_seen_at").notNull(),
});

export const regionRoutes = sqliteTable("h8s_region_routes", {
  id: text("id").primaryKey(),
  service: text("service").notNull(),
  version: text("version").notNull(),
  nodeId: text("node_id").notNull(),
  address: text("address").notNull(),
  weight: integer("weight").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const regionRollouts = sqliteTable("h8s_region_rollouts", {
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
  candidateNode: text("candidate_node"),
  candidatePort: integer("candidate_port"),
  soakSeconds: integer("soak_seconds").notNull().default(20),
  diagnosis: text("diagnosis"),
  prompt: text("prompt"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const pendingCommands = sqliteTable("h8s_pending_commands", {
  requestId: text("request_id").primaryKey(),
  nodeId: text("node_id").notNull(),
  commandJson: text("command_json").notNull(),
  status: text("status").notNull().default("pending"),
  resultJson: text("result_json"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const regionAlarms = sqliteTable("h8s_region_alarms", {
  id: text("id").primaryKey(),
  reason: text("reason").notNull(),
  payloadJson: text("payload_json").notNull(),
  fireAt: integer("fire_at").notNull(),
  fired: integer("fired").notNull().default(0),
});

export const regionAudit = sqliteTable("h8s_region_audit", {
  id: text("id").primaryKey(),
  actor: text("actor").notNull(),
  skillName: text("skill_name"),
  action: text("action").notNull(),
  detail: text("detail").notNull(),
  createdAt: integer("created_at").notNull(),
});
