import { audited } from "../audit";
import { rolloutId as requireRolloutId } from "../agent/rollout";
import { DurableObject } from "cloudflare:workers";
import type {
  AuditEntry,
  NodeCommand,
  NodeEvent,
  NodeRecordView,
  RegionalSnapshot,
  RegionRegistration,
  RouteTarget,
  WorkloadStatus,
} from "@h8s/protocol";
import { NodeCommandSchema, NodeEventSchema } from "@h8s/protocol";
import { desc, eq } from "drizzle-orm";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import migrations from "../../drizzle/region/migrations.js";
import * as schema from "../db/region/schema";
import type { Env } from "../env";

function jsonResult(value: unknown) {
  return { output: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/** Regional executor. Keeps node state and sockets close to workloads. All model turns run centrally. */
export class RegionAgentDO extends DurableObject<Env> {
  private db: DrizzleSqliteDODatabase<typeof schema>;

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

  private appendAudit(actor: string, skillName: string | null, action: string, detail: string) {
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

  getOnlineNodes(): NodeRecordView[] {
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

  async getRollout(args: unknown) {
    const { rolloutId } = args as { rolloutId: string };
    const row = this.db
      .select()
      .from(schema.regionRollouts)
      .where(eq(schema.regionRollouts.id, rolloutId))
      .get();
    return jsonResult(row ?? null);
  }

  async saveRollout(args: unknown) {
    const a = args as Record<string, unknown>;
    const id = requireRolloutId(a.id);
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
  }

  async sendNodeCommand(args: unknown) {
    const { nodeId, command } = args as { nodeId: string; command: unknown };
    const parsed = NodeCommandSchema.parse(command);
    this.enqueueCommand(nodeId, parsed);
    return jsonResult({ ok: true, nodeId, requestId: parsed.requestId });
  }

  async getCommandResults(args: unknown) {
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
  }

  async setRoutes(args: unknown) {
    const { service, targets } = args as { service: string; targets: RouteTarget[] };
    await this.setServiceRoutes(service, targets);
    return jsonResult({ ok: true, service, count: targets.length });
  }

  async scheduleWakeup(args: unknown) {
    const { reason, delaySec, payload } = args as {
      reason: string;
      delaySec: number;
      payload?: Record<string, unknown>;
    };
    await this.setRegionAlarm(reason, delaySec, payload ?? {});
    return jsonResult({ ok: true, reason, delaySec });
  }

  async recordAudit(args: unknown) {
    const { skillName, action, detail } = args as {
      skillName?: string;
      action: string;
      detail: string;
    };
    this.appendAudit("region-agent", skillName ?? null, action, detail);
    return jsonResult({ ok: true });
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

    this.appendAudit("system", null, "region.initialized", `Initialized region ${reg.regionId} (${reg.provider})`);
    return { ok: true, regionId: reg.regionId };
  }

  private submitAgentMessage(message: string) {
    return this.env.GLOBAL_AGENT.getByName("default").submitRegionMessage(this.getRegionIdSync(), message);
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
    const existing = this.db.select().from(schema.regionRollouts).where(eq(schema.regionRollouts.id, requireRolloutId(rolloutId))).get();
    if (!existing) return { phase: "unknown", status: "unknown", diagnosis: "Unknown rollout", usedLlm: false };
    const { usedLlm } = await this.submitAgentMessage(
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
      usedLlm,
    };
  }

  private async setRegionAlarm(reason: string, delaySec: number, payload: Record<string, unknown>): Promise<void> {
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
    return audited(this.env, { actor: "system", action: "region.alarm", regionId: this.getRegionIdSync() }, () => this.runAlarm());
  }

  private async runAlarm(): Promise<void> {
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
      await this.submitAgentMessage(JSON.stringify({ event: alarm.reason, ...payload }));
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
    return audited(this.env, { actor: nodeId, action: "node.offline", regionId: this.getRegionIdSync() },
      () => this.offline(nodeId, reason));
  }

  private async offline(nodeId: string, reason: string): Promise<void> {
    this.db
      .update(schema.nodes)
      .set({ status: "offline", lastSeenAt: Date.now() })
      .where(eq(schema.nodes.nodeId, nodeId))
      .run();

    this.appendAudit("region-agent", "crashloop-triage", "node.offline", `Node ${nodeId} offline (${reason})`);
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
    return audited(this.env, { actor: event.nodeId, action: "node." + event.type, regionId: this.getRegionIdSync() },
      () => this.applyNodeEvent(event));
  }

  private async applyNodeEvent(event: NodeEvent): Promise<{ ok: true }> {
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

      this.appendAudit(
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
      this.appendAudit(
        "h8s-node",
        "crashloop-triage",
        "workload.crashed",
        `${event.workloadId} crashed on ${event.nodeId} (exit=${event.exitCode ?? "unknown"})`,
      );
      await this.submitAgentMessage(JSON.stringify({ event: "workload_crashed", ...event }));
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
