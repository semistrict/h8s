import { DurableObject } from "cloudflare:workers";
import type {
  AuditEntry,
  NodeCommand,
  NodeEvent,
  NodeRecordView,
  RegionalRolloutReport,
  RegionalSnapshot,
  RegionRegistration,
  RouteTarget,
  SkillScope,
  WorkloadStatus,
} from "@h8s/protocol";
import { NodeCommandSchema, NodeEventSchema } from "@h8s/protocol";
import { defineTool } from "@earendil-works/pi-durable";
import { desc, eq } from "drizzle-orm";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import migrations from "../../drizzle/region/migrations.js";
import { awsEc2Call, gcpComputeCall, rewindClusterCall } from "../agent/cloud-tools";
import { openPiAgentRuntime, type AgentRuntime } from "../agent/pi-harness";
import * as schema from "../db/region/schema";
import type { Env } from "../env";

function jsonResult(value: unknown) {
  return { output: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/**
 * Regional control-plane Durable Object (`RegionAgentDO`).
 * Contains ZERO hardcoded rollout, canary, or triage business logic: it exposes only thin
 * Drizzle SQLite, node-command, routing, alarm, Workers RPC, and raw signed cloud API tools
 * to a multi-turn Pi Durable `Harness` guided by layered Markdown skills.
 */
export class RegionAgentDO extends DurableObject<Env> {
  private db: DrizzleSqliteDODatabase<typeof schema>;
  private runtimePromise: Promise<AgentRuntime> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { schema });
    ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
    });
  }

  private getRegionIdSync(): string {
    const row = this.db.select().from(schema.regionMeta).where(eq(schema.regionMeta.id, 1)).get();
    return row?.regionId ?? "unknown";
  }

  private recordAudit(actor: string, skillName: string | null, action: string, detail: string) {
    this.db
      .insert(schema.regionAudit)
      .values({
        id: crypto.randomUUID(),
        actor,
        skillName,
        action,
        detail,
        createdAt: Date.now(),
      })
      .run();
  }

  private getOnlineNodes(): NodeRecordView[] {
    const regionId = this.getRegionIdSync();
    return this.db
      .select()
      .from(schema.nodes)
      .all()
      .map((n) => ({
        nodeId: n.nodeId,
        regionId,
        provider: n.provider as NodeRecordView["provider"],
        ip: n.ip,
        role: n.role as "worker" | "proxy",
        status: n.status as "online" | "offline" | "cordoned",
        lastSeenAt: n.lastSeenAt,
        workloads: JSON.parse(n.workloadsJson) as WorkloadStatus[],
      }));
  }

  private enqueueCommand(nodeId: string, command: NodeCommand): void {
    const now = Date.now();
    const sockets = this.ctx.getWebSockets(nodeId);
    const deliveredDirectly = sockets.length > 0;
    for (const ws of sockets) {
      try {
        ws.send(JSON.stringify(command));
      } catch {
        // Fallback to queued poll delivery
      }
    }

    this.db
      .insert(schema.pendingCommands)
      .values({
        requestId: command.requestId,
        nodeId,
        commandJson: JSON.stringify(command),
        status: deliveredDirectly ? "dispatched" : "pending",
        createdAt: now,
        updatedAt: now,
      })
      .run();
  }

  private async setServiceRoutes(service: string, targets: RouteTarget[]): Promise<void> {
    const now = Date.now();
    this.db.delete(schema.regionRoutes).where(eq(schema.regionRoutes.service, service)).run();
    for (const target of targets) {
      this.db
        .insert(schema.regionRoutes)
        .values({
          id: target.id,
          service: target.service,
          version: target.version,
          nodeId: target.nodeId,
          address: target.address,
          weight: target.weight,
          updatedAt: now,
        })
        .run();
    }

    const proxyNodes = this.getOnlineNodes().filter((n) => n.role === "proxy" && n.status === "online");
    for (const proxy of proxyNodes) {
      this.enqueueCommand(proxy.nodeId, {
        type: "set_routes",
        requestId: crypto.randomUUID(),
        service,
        targets,
      });
    }

    const regionId = this.getRegionIdSync();
    await this.env.GLOBAL_AGENT.getByName("default").syncRegionRoutes(regionId, service, targets);
  }

  private async getRuntime(): Promise<AgentRuntime> {
    if (!this.runtimePromise) {
      this.runtimePromise = this.createRuntime();
    }
    return this.runtimePromise;
  }

  private async createRuntime(): Promise<AgentRuntime> {
    const regionId = this.getRegionIdSync();
    const systemPrompt = [
      `You are the regional control-plane agent for hallucin8s (region: ${regionId}).`,
      "You have NO hardcoded controllers. Always load the relevant Markdown skill(s) via `list_skills` / `load_skill` before acting.",
      "For raw cloud provisioning or debugging, use `aws_ec2_call`, `gcp_compute_call`, or `rewind_cluster_call` guided by `skills/cloud/*`.",
      "Keep all decisions grounded in observed tool outputs and logs, and report regional rollout outcomes to GlobalAgent via `report_to_global`.",
    ].join("\n");

    const tools = [
      defineTool({
        name: "list_skills",
        description: "List all available Markdown operator skills across global, regional, and cloud layers.",
        replay: "safe",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          const all = await this.env.GLOBAL_AGENT.getByName("default").listSkills();
          return jsonResult(all.map((s) => ({ scope: s.scope, name: s.name, description: s.description })));
        },
      }),
      defineTool({
        name: "load_skill",
        description: "Load the full Markdown instructions for a skill by scope and name.",
        replay: "safe",
        parameters: {
          type: "object",
          properties: {
            scope: { type: "string", enum: ["global", "regional", "cloud"] },
            name: { type: "string" },
          },
          required: ["scope", "name"],
        },
        execute: async (args) => {
          const { scope, name } = args as { scope: SkillScope; name: string };
          const skill = await this.env.GLOBAL_AGENT.getByName("default").getSkill(scope, name);
          return jsonResult(skill ?? { error: `Skill ${scope}/${name} not found` });
        },
      }),
      defineTool({
        name: "list_nodes",
        description: "List all worker and proxy nodes in this region with their live workloads.",
        replay: "safe",
        parameters: { type: "object", properties: {} },
        execute: async () => jsonResult(this.getOnlineNodes()),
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
        execute: async (args) => {
          const { rolloutId } = args as { rolloutId: string };
          const row = this.db
            .select()
            .from(schema.regionRollouts)
            .where(eq(schema.regionRollouts.id, rolloutId))
            .get();
          return jsonResult(row ?? null);
        },
      }),
      defineTool({
        name: "save_rollout",
        description: "Insert or update a regional rollout checkpoint row in SQLite.",
        replay: "safe",
        parameters: { type: "object", properties: {}, additionalProperties: true },
        execute: async (args) => {
          const a = args as Record<string, unknown>;
          const id = String(a.id);
          const now = Date.now();
          const existing = this.db
            .select()
            .from(schema.regionRollouts)
            .where(eq(schema.regionRollouts.id, id))
            .get();

          if (!existing) {
            this.db
              .insert(schema.regionRollouts)
              .values({
                id,
                intentVersion: Number(a.intentVersion ?? 1),
                service: String(a.service ?? "api"),
                baselineVersion: a.baselineVersion ? String(a.baselineVersion) : null,
                candidateVersion: String(a.candidateVersion ?? "v1"),
                command: String(a.command ?? "/app/demo-app"),
                argsJson: JSON.stringify(a.args ?? []),
                envJson: JSON.stringify(a.env ?? {}),
                port: Number(a.port ?? 8081),
                strategy: String(a.strategy ?? "canary"),
                phase: String(a.phase ?? "init"),
                status: String(a.status ?? "soaking"),
                candidateNode: a.candidateNode ? String(a.candidateNode) : null,
                candidatePort: a.candidatePort ? Number(a.candidatePort) : null,
                soakSeconds: Number(a.soakSeconds ?? 20),
                diagnosis: a.diagnosis ? String(a.diagnosis) : null,
                prompt: a.prompt ? String(a.prompt) : null,
                createdAt: now,
                updatedAt: now,
              })
              .run();
          } else {
            this.db
              .update(schema.regionRollouts)
              .set({
                phase: a.phase !== undefined ? String(a.phase) : existing.phase,
                status: a.status !== undefined ? String(a.status) : existing.status,
                candidateNode: a.candidateNode !== undefined ? String(a.candidateNode) : existing.candidateNode,
                candidatePort: a.candidatePort !== undefined ? Number(a.candidatePort) : existing.candidatePort,
                diagnosis: a.diagnosis !== undefined ? String(a.diagnosis) : existing.diagnosis,
                updatedAt: now,
              })
              .where(eq(schema.regionRollouts.id, id))
              .run();
          }
          return jsonResult({ ok: true, id });
        },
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
        execute: async (args) => {
          const { nodeId, command } = args as { nodeId: string; command: unknown };
          const parsed = NodeCommandSchema.parse(command);
          this.enqueueCommand(nodeId, parsed);
          return jsonResult({ ok: true, nodeId, requestId: parsed.requestId });
        },
      }),
      defineTool({
        name: "get_command_results",
        description: "Read recent completed command results (including fetched workload logs) from SQLite.",
        replay: "safe",
        parameters: {
          type: "object",
          properties: { limit: { type: "number" } },
        },
        execute: async (args) => {
          const limit = Number((args as { limit?: number }).limit ?? 20);
          const rows = this.db
            .select()
            .from(schema.pendingCommands)
            .orderBy(desc(schema.pendingCommands.updatedAt))
            .limit(limit)
            .all()
            .map((r) => ({
              requestId: r.requestId,
              nodeId: r.nodeId,
              status: r.status,
              command: JSON.parse(r.commandJson),
              result: r.resultJson ? JSON.parse(r.resultJson) : null,
            }));
          return jsonResult(rows);
        },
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
        execute: async (args) => {
          const { service, targets } = args as { service: string; targets: RouteTarget[] };
          await this.setServiceRoutes(service, targets);
          return jsonResult({ ok: true, service, count: targets.length });
        },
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
        execute: async (args) => {
          const { reason, delaySec, payload } = args as {
            reason: string;
            delaySec: number;
            payload?: Record<string, unknown>;
          };
          await this.scheduleWakeup(reason, delaySec, payload ?? {});
          return jsonResult({ ok: true, reason, delaySec });
        },
      }),
      defineTool({
        name: "report_to_global",
        description: "Report regional rollout progress, promotion, or rollback up to GlobalAgentDO via Workers RPC.",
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
            regionId: this.getRegionIdSync(),
            evidence: a.evidence ?? [],
            reportedAt: Date.now(),
          };
          const res = await this.env.GLOBAL_AGENT.getByName("default").reportRegionRollout(report);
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
          return jsonResult(await awsEc2Call(this.env, input));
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
          return jsonResult(await gcpComputeCall(this.env, input));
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
          return jsonResult(await rewindClusterCall(this.env, input));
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
        execute: async (args) => {
          const { skillName, action, detail } = args as {
            skillName?: string;
            action: string;
            detail: string;
          };
          this.recordAudit("region-agent", skillName ?? null, action, detail);
          return jsonResult({ ok: true });
        },
      }),
    ];

    return openPiAgentRuntime({
      storage: this.ctx.storage,
      env: this.env,
      scope: "regional",
      systemPrompt,
      tools,
    });
  }

  async initializeRegion(reg: RegionRegistration): Promise<{ ok: true; regionId: string }> {
    const now = Date.now();
    this.db
      .insert(schema.regionMeta)
      .values({ id: 1, regionId: reg.regionId, provider: reg.provider, updatedAt: now })
      .onConflictDoUpdate({
        target: schema.regionMeta.id,
        set: { regionId: reg.regionId, provider: reg.provider, updatedAt: now },
      })
      .run();

    await this.getRuntime();
    this.recordAudit("system", null, "region.initialized", `Initialized region ${reg.regionId} (${reg.provider})`);
    return { ok: true, regionId: reg.regionId };
  }

  /** Workers RPC entrypoint: deliver any natural-language or JSON event straight into Pi Durable. */
  async submitAgentMessage(message: string): Promise<{ reply: string; usedLlm: boolean }> {
    const runtime = await this.getRuntime();
    const reply = await runtime.submitAndWait(message);
    return { reply, usedLlm: runtime.isRealLlm };
  }

  /** Trigger a canary soak evaluation turn inside the regional Pi Durable agent. */
  async evaluateCanarySoak(
    rolloutId: string,
    suppliedLogs?: { baselineLogs: string[]; candidateLogs: string[] },
  ): Promise<{
    phase: string;
    status: string;
    diagnosis: string;
    usedLlm: boolean;
  }> {
    const runtime = await this.getRuntime();
    await runtime.submitAndWait(
      JSON.stringify({
        event: "alarm:canary_soak",
        rolloutId,
        baselineLogs: suppliedLogs?.baselineLogs ?? [],
        candidateLogs: suppliedLogs?.candidateLogs ?? [],
      }),
    );

    const row = this.db
      .select()
      .from(schema.regionRollouts)
      .where(eq(schema.regionRollouts.id, rolloutId))
      .get();

    return {
      phase: row?.phase ?? "unknown",
      status: row?.status ?? "unknown",
      diagnosis: row?.diagnosis ?? "",
      usedLlm: runtime.isRealLlm,
    };
  }

  async scheduleWakeup(reason: string, delaySec: number, payload: Record<string, unknown>): Promise<void> {
    const fireAt = Date.now() + Math.max(1, delaySec) * 1000;
    this.db
      .insert(schema.regionAlarms)
      .values({
        id: crypto.randomUUID(),
        reason,
        payloadJson: JSON.stringify(payload),
        fireAt,
        fired: 0,
      })
      .run();

    const currentAlarm = await this.ctx.storage.getAlarm();
    if (!currentAlarm || fireAt < currentAlarm) {
      await this.ctx.storage.setAlarm(fireAt);
    }
  }

  async alarm(): Promise<void> {
    const runtime = await this.getRuntime();
    runtime.harness.resume();

    const now = Date.now();
    const due = this.db
      .select()
      .from(schema.regionAlarms)
      .all()
      .filter((a) => a.fired === 0 && a.fireAt <= now + 250);

    for (const alarm of due) {
      this.db
        .update(schema.regionAlarms)
        .set({ fired: 1 })
        .where(eq(schema.regionAlarms.id, alarm.id))
        .run();

      const payload = JSON.parse(alarm.payloadJson) as Record<string, unknown>;
      await runtime.submitAndWait(JSON.stringify({ event: alarm.reason, ...payload }));
    }

    const next = this.db
      .select()
      .from(schema.regionAlarms)
      .all()
      .filter((a) => a.fired === 0)
      .sort((a, b) => a.fireAt - b.fireAt)[0];

    if (next) {
      await this.ctx.storage.setAlarm(next.fireAt);
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("RegionAgentDO expects WebSocket upgrade or Workers RPC", { status: 426 });
    }
    const url = new URL(request.url);
    const nodeId = url.searchParams.get("nodeId") || `node-${crypto.randomUUID().slice(0, 8)}`;
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [nodeId]);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    try {
      const parsed = NodeEventSchema.parse(JSON.parse(raw));
      await this.handleNodeEvent(parsed);
    } catch (err) {
      ws.send(JSON.stringify({ type: "error", message: String(err) }));
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const [nodeId] = this.ctx.getTags(ws);
    if (nodeId) await this.markNodeOffline(nodeId, "websocket_closed");
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const [nodeId] = this.ctx.getTags(ws);
    if (nodeId) await this.markNodeOffline(nodeId, "websocket_error");
  }

  async markNodeOffline(nodeId: string, reason: string): Promise<void> {
    this.db
      .update(schema.nodes)
      .set({ status: "offline", lastSeenAt: Date.now() })
      .where(eq(schema.nodes.nodeId, nodeId))
      .run();

    this.recordAudit("region-agent", "crashloop-triage", "node.offline", `Node ${nodeId} offline (${reason})`);
    await this.notifyGlobalHeartbeat();
  }

  async pollPendingCommands(nodeId: string): Promise<NodeCommand[]> {
    const rows = this.db
      .select()
      .from(schema.pendingCommands)
      .where(eq(schema.pendingCommands.nodeId, nodeId))
      .all()
      .filter((r) => r.status === "pending");

    const now = Date.now();
    const commands: NodeCommand[] = [];
    for (const row of rows) {
      this.db
        .update(schema.pendingCommands)
        .set({ status: "dispatched", updatedAt: now })
        .where(eq(schema.pendingCommands.requestId, row.requestId))
        .run();
      commands.push(JSON.parse(row.commandJson) as NodeCommand);
    }
    return commands;
  }

  async handleNodeEvent(event: NodeEvent): Promise<{ ok: true }> {
    const now = Date.now();

    if (event.type === "hello") {
      this.db
        .insert(schema.regionMeta)
        .values({ id: 1, regionId: event.regionId, provider: event.provider, updatedAt: now })
        .onConflictDoNothing()
        .run();

      this.db
        .insert(schema.nodes)
        .values({
          nodeId: event.nodeId,
          provider: event.provider,
          ip: event.ip,
          role: event.role,
          status: "online",
          workloadsJson: JSON.stringify(event.workloads),
          lastSeenAt: now,
        })
        .onConflictDoUpdate({
          target: schema.nodes.nodeId,
          set: {
            ip: event.ip,
            role: event.role,
            status: "online",
            workloadsJson: JSON.stringify(event.workloads),
            lastSeenAt: now,
          },
        })
        .run();

      this.recordAudit(
        "h8s-node",
        null,
        "node.registered",
        `Node ${event.nodeId} (${event.role}) joined ${event.regionId} at ${event.ip}`,
      );
      await this.notifyGlobalHeartbeat();
      return { ok: true };
    }

    if (event.type === "heartbeat") {
      this.db
        .update(schema.nodes)
        .set({ status: "online", workloadsJson: JSON.stringify(event.workloads), lastSeenAt: now })
        .where(eq(schema.nodes.nodeId, event.nodeId))
        .run();
      await this.notifyGlobalHeartbeat();
      return { ok: true };
    }

    if (event.type === "command_result") {
      this.db
        .update(schema.pendingCommands)
        .set({
          status: event.ok ? "completed" : "failed",
          resultJson: JSON.stringify(event),
          updatedAt: now,
        })
        .where(eq(schema.pendingCommands.requestId, event.requestId))
        .run();

      if (event.workloads) {
        this.db
          .update(schema.nodes)
          .set({ workloadsJson: JSON.stringify(event.workloads), lastSeenAt: now })
          .where(eq(schema.nodes.nodeId, event.nodeId))
          .run();
      }
      return { ok: true };
    }

    if (event.type === "workload_crashed") {
      this.recordAudit(
        "h8s-node",
        "crashloop-triage",
        "workload.crashed",
        `${event.workloadId} crashed on ${event.nodeId} (exit=${event.exitCode ?? "unknown"})`,
      );
      const runtime = await this.getRuntime();
      await runtime.submitAndWait(JSON.stringify({ event: "workload_crashed", ...event }));
      await this.notifyGlobalHeartbeat();
      return { ok: true };
    }

    return { ok: true };
  }

  private async notifyGlobalHeartbeat(): Promise<void> {
    const regionId = this.getRegionIdSync();
    if (regionId === "unknown") return;
    const allNodes = this.getOnlineNodes();
    const onlineWorkers = allNodes.filter((n) => n.role === "worker" && n.status === "online");
    const runningWorkload = onlineWorkers.flatMap((n) => n.workloads).find((w) => w.status === "running");

    await this.env.GLOBAL_AGENT.getByName("default").reportRegionHeartbeat({
      regionId,
      connectedNodes: onlineWorkers.length,
      activeVersion: runningWorkload?.version ?? null,
      status: onlineWorkers.length > 0 ? "healthy" : "offline",
    });
  }

  async getRoutes(): Promise<RouteTarget[]> {
    const regionId = this.getRegionIdSync();
    return this.db
      .select()
      .from(schema.regionRoutes)
      .all()
      .map((r) => ({
        id: r.id,
        service: r.service,
        version: r.version,
        regionId,
        nodeId: r.nodeId,
        address: r.address,
        weight: r.weight,
      }));
  }

  async getSnapshot(): Promise<RegionalSnapshot> {
    const regionId = this.getRegionIdSync();
    const nodes = this.getOnlineNodes();
    const routes = await this.getRoutes();
    const rollouts = this.db
      .select()
      .from(schema.regionRollouts)
      .orderBy(desc(schema.regionRollouts.updatedAt))
      .all()
      .map((r) => ({
        id: r.id,
        intentVersion: r.intentVersion,
        service: r.service,
        baselineVersion: r.baselineVersion,
        candidateVersion: r.candidateVersion,
        phase: r.phase,
        status: r.status,
        diagnosis: r.diagnosis,
        updatedAt: r.updatedAt,
      }));

    const pending = this.db
      .select()
      .from(schema.pendingCommands)
      .all()
      .filter((r) => r.status === "pending")
      .map((r) => ({
        nodeId: r.nodeId,
        command: JSON.parse(r.commandJson) as NodeCommand,
      }));

    const audit: AuditEntry[] = this.db
      .select()
      .from(schema.regionAudit)
      .orderBy(desc(schema.regionAudit.createdAt))
      .limit(50)
      .all()
      .map((a) => ({
        id: a.id,
        scope: "regional",
        regionId,
        actor: a.actor,
        skillName: a.skillName,
        action: a.action,
        detail: a.detail,
        createdAt: a.createdAt,
      }));

    return { regionId, nodes, routes, rollouts, pendingCommands: pending, audit };
  }
}
