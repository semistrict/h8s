import { DurableObject } from "cloudflare:workers";
import type {
  AuditEntry,
  NodeCommand,
  NodeEvent,
  NodeRecordView,
  RegionalRolloutDirective,
  RegionalSnapshot,
  RegionRegistration,
  RouteTarget,
  WorkloadStatus,
} from "@h8s/protocol";
import { NodeEventSchema } from "@h8s/protocol";
import { desc, eq } from "drizzle-orm";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import migrations from "../../drizzle/region/migrations.js";
import {
  ensurePiDurableStorage,
  evaluateCanaryLogsWithSkill,
  parseCanarySkillParameters,
} from "../agent/skill-engine";
import * as schema from "../db/region/schema";
import type { Env } from "../env";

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

  async initializeRegion(reg: RegionRegistration): Promise<{ ok: true; regionId: string }> {
    const now = Date.now();
    this.db
      .insert(schema.regionMeta)
      .values({
        id: 1,
        regionId: reg.regionId,
        provider: reg.provider,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.regionMeta.id,
        set: { regionId: reg.regionId, provider: reg.provider, updatedAt: now },
      })
      .run();

    await ensurePiDurableStorage(this.ctx.storage);
    this.recordAudit("system", null, "region.initialized", `Initialized region ${reg.regionId} (${reg.provider})`);
    return { ok: true, regionId: reg.regionId };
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
    if (!nodeId) return;
    await this.markNodeOffline(nodeId, "websocket_closed");
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const [nodeId] = this.ctx.getTags(ws);
    if (!nodeId) return;
    await this.markNodeOffline(nodeId, "websocket_error");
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
        .set({
          status: "online",
          workloadsJson: JSON.stringify(event.workloads),
          lastSeenAt: now,
        })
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
        "region-agent",
        "crashloop-triage",
        "workload.crashed",
        `${event.workloadId} crashed on ${event.nodeId} (exit=${event.exitCode ?? "unknown"}): ${event.tailLogs.slice(-3).join(" | ")}`,
      );
      await this.notifyGlobalHeartbeat();
      return { ok: true };
    }

    return { ok: true };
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

    // Push route update to any proxy nodes in this region.
    const proxyNodes = this.getOnlineNodes().filter((n) => n.role === "proxy" && n.status === "online");
    for (const proxy of proxyNodes) {
      this.enqueueCommand(proxy.nodeId, {
        type: "set_routes",
        requestId: crypto.randomUUID(),
        service,
        targets,
      });
    }

    // Sync routes to GlobalAgentDO via pure Workers RPC.
    const regionId = this.getRegionIdSync();
    const globalStub = this.env.GLOBAL_AGENT.getByName("default");
    await globalStub.syncRegionRoutes(regionId, service, targets);
  }

  async applyRollout(directive: RegionalRolloutDirective): Promise<{ ok: true; phase: string }> {
    const regionId = this.getRegionIdSync();
    const now = Date.now();
    const allNodes = this.getOnlineNodes();
    const workerNodes = allNodes.filter((n) => n.role === "worker" && n.status === "online");

    if (workerNodes.length === 0) {
      const globalStub = this.env.GLOBAL_AGENT.getByName("default");
      await globalStub.reportRegionRollout({
        intentVersion: directive.intentVersion,
        rolloutId: directive.rolloutId,
        regionId,
        service: directive.service,
        candidateVersion: directive.candidateVersion,
        status: "failed",
        phase: "failed",
        diagnosis: `No healthy worker nodes online in ${regionId}`,
        evidence: [],
        reportedAt: now,
      });
      return { ok: true, phase: "failed" };
    }

    // Load regional canary skill from GlobalAgentDO via Workers RPC.
    const globalStub = this.env.GLOBAL_AGENT.getByName("default");
    const canarySkill = await globalStub.getSkill("regional", "canary-rollout");
    const { stages } = canarySkill
      ? parseCanarySkillParameters(canarySkill)
      : {
          stages: [
            { phase: "canary-10", baselineWeight: 90, candidateWeight: 10, soakSeconds: 20 },
            { phase: "canary-50", baselineWeight: 50, candidateWeight: 50, soakSeconds: 20 },
            { phase: "promoted", baselineWeight: 0, candidateWeight: 100, soakSeconds: 0 },
          ],
        };

    // Locate any existing baseline workload in this region.
    let baselineNode: NodeRecordView | undefined;
    let baselineWorkload: WorkloadStatus | undefined;
    for (const node of workerNodes) {
      const found = node.workloads.find(
        (w) => w.service === directive.service && w.status === "running" && w.version !== directive.candidateVersion,
      );
      if (found) {
        baselineNode = node;
        baselineWorkload = found;
        break;
      }
    }

    // Prefer a distinct worker node for the candidate if one is available.
    const candidateNode =
      workerNodes.find((n) => n.nodeId !== baselineNode?.nodeId) ?? workerNodes[0];
    const candidatePort =
      baselineNode && candidateNode.nodeId === baselineNode.nodeId && baselineWorkload?.port === directive.port
        ? directive.port + 1
        : directive.port;
    const candidateWorkloadId = `${directive.service}@${directive.candidateVersion}`;

    this.enqueueCommand(candidateNode.nodeId, {
      type: "start_workload",
      requestId: crypto.randomUUID(),
      spec: {
        id: candidateWorkloadId,
        service: directive.service,
        version: directive.candidateVersion,
        command: directive.command,
        args: directive.args,
        env: { ...directive.env, PORT: String(candidatePort), APP_VERSION: directive.candidateVersion },
        port: candidatePort,
      },
    });

    const isDirectOrNoBaseline = directive.strategy === "direct" || !baselineNode || !baselineWorkload;
    const firstStage = isDirectOrNoBaseline
      ? { phase: "promoted", baselineWeight: 0, candidateWeight: 100, soakSeconds: 0 }
      : stages[0];

    const targets: RouteTarget[] = [];
    if (!isDirectOrNoBaseline && baselineNode && baselineWorkload && firstStage.baselineWeight > 0) {
      targets.push({
        id: `${regionId}:${directive.service}:${baselineWorkload.version}`,
        service: directive.service,
        version: baselineWorkload.version,
        regionId,
        nodeId: baselineNode.nodeId,
        address: `http://${baselineNode.ip}:${baselineWorkload.port}`,
        weight: firstStage.baselineWeight,
      });
    }
    targets.push({
      id: `${regionId}:${directive.service}:${directive.candidateVersion}`,
      service: directive.service,
      version: directive.candidateVersion,
      regionId,
      nodeId: candidateNode.nodeId,
      address: `http://${candidateNode.ip}:${candidatePort}`,
      weight: firstStage.candidateWeight,
    });

    await this.setServiceRoutes(directive.service, targets);

    const status = firstStage.phase === "promoted" ? "promoted" : "soaking";
    this.db
      .insert(schema.regionRollouts)
      .values({
        id: directive.rolloutId,
        intentVersion: directive.intentVersion,
        service: directive.service,
        baselineVersion: baselineWorkload?.version ?? directive.baselineVersion,
        candidateVersion: directive.candidateVersion,
        command: directive.command,
        argsJson: JSON.stringify(directive.args),
        envJson: JSON.stringify(directive.env),
        port: directive.port,
        strategy: directive.strategy,
        phase: firstStage.phase,
        status,
        candidateNode: candidateNode.nodeId,
        candidatePort,
        soakSeconds: directive.soakSeconds || firstStage.soakSeconds,
        diagnosis: isDirectOrNoBaseline
          ? `Direct deploy of ${candidateWorkloadId} on ${candidateNode.nodeId}:${candidatePort}`
          : `Started ${firstStage.phase} (${firstStage.baselineWeight}%/${firstStage.candidateWeight}%) on ${candidateNode.nodeId}:${candidatePort}`,
        prompt: directive.prompt ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.regionRollouts.id,
        set: {
          phase: firstStage.phase,
          status,
          candidateNode: candidateNode.nodeId,
          candidatePort,
          updatedAt: now,
        },
      })
      .run();

    this.recordAudit(
      "region-agent",
      "canary-rollout",
      `rollout.${firstStage.phase}`,
      `Scheduled ${candidateWorkloadId} on ${candidateNode.nodeId}:${candidatePort} (${firstStage.baselineWeight}% baseline / ${firstStage.candidateWeight}% candidate)`,
    );

    if (status === "soaking") {
      await this.scheduleWakeup("alarm:canary_soak", directive.soakSeconds || firstStage.soakSeconds, {
        rolloutId: directive.rolloutId,
      });
      await globalStub.reportRegionRollout({
        intentVersion: directive.intentVersion,
        rolloutId: directive.rolloutId,
        regionId,
        service: directive.service,
        candidateVersion: directive.candidateVersion,
        status: "soaking",
        phase: firstStage.phase,
        diagnosis: `Soaking ${firstStage.phase} on ${candidateNode.nodeId}:${candidatePort}`,
        evidence: [],
        reportedAt: now,
      });
    } else {
      await globalStub.reportRegionRollout({
        intentVersion: directive.intentVersion,
        rolloutId: directive.rolloutId,
        regionId,
        service: directive.service,
        candidateVersion: directive.candidateVersion,
        status: "promoted",
        phase: "promoted",
        diagnosis: `Deployed ${candidateWorkloadId} directly to ${candidateNode.nodeId}:${candidatePort}`,
        evidence: [],
        reportedAt: now,
      });
    }

    return { ok: true, phase: firstStage.phase };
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

      const payload = JSON.parse(alarm.payloadJson) as { rolloutId?: string };
      if (alarm.reason === "alarm:canary_soak" && payload.rolloutId) {
        await this.evaluateCanarySoak(payload.rolloutId);
      }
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

  /**
   * Evaluates a canary rollout soak window using the regional `canary-rollout/SKILL.md`.
   * Can be triggered by DO `alarm()` or explicitly by the Rewind deterministic test harness
   * after stepping virtual cluster time (`c.advance(ms=...)`).
   */
  async evaluateCanarySoak(
    rolloutId: string,
    suppliedLogs?: { baselineLogs: string[]; candidateLogs: string[] },
  ): Promise<{
    phase: string;
    status: string;
    diagnosis: string;
    evidence: string[];
    usedLlm: boolean;
  }> {
    const regionId = this.getRegionIdSync();
    const rollout = this.db
      .select()
      .from(schema.regionRollouts)
      .where(eq(schema.regionRollouts.id, rolloutId))
      .get();

    if (!rollout) {
      throw new Error(`Rollout ${rolloutId} not found in ${regionId}`);
    }
    if (rollout.status === "promoted" || rollout.status === "rolled_back" || rollout.status === "failed") {
      return {
        phase: rollout.phase,
        status: rollout.status,
        diagnosis: rollout.diagnosis ?? "Already terminal",
        evidence: [],
        usedLlm: false,
      };
    }

    const globalStub = this.env.GLOBAL_AGENT.getByName("default");
    const skill = await globalStub.getSkill("regional", "canary-rollout");
    if (!skill) {
      throw new Error("Missing regional skill canary-rollout");
    }

    const baselineLogs = suppliedLogs?.baselineLogs ?? this.findLatestLogsForWorkload(`${rollout.service}@${rollout.baselineVersion}`);
    const candidateLogs = suppliedLogs?.candidateLogs ?? this.findLatestLogsForWorkload(`${rollout.service}@${rollout.candidateVersion}`);

    const analysis = await evaluateCanaryLogsWithSkill({
      env: this.env,
      skill,
      service: rollout.service,
      baselineVersion: rollout.baselineVersion,
      candidateVersion: rollout.candidateVersion,
      phase: rollout.phase,
      baselineLogs,
      candidateLogs,
    });

    const now = Date.now();
    const allNodes = this.getOnlineNodes();
    const baselineNode = allNodes.find((n) =>
      n.workloads.some((w) => w.service === rollout.service && w.version === rollout.baselineVersion),
    );
    const baselineWorkload = baselineNode?.workloads.find(
      (w) => w.service === rollout.service && w.version === rollout.baselineVersion,
    );
    const candidateNode = allNodes.find((n) => n.nodeId === rollout.candidateNode);

    if (!analysis.healthy) {
      // Immediate rollback per canary-rollout/SKILL.md
      if (baselineNode && baselineWorkload) {
        await this.setServiceRoutes(rollout.service, [
          {
            id: `${regionId}:${rollout.service}:${baselineWorkload.version}`,
            service: rollout.service,
            version: baselineWorkload.version,
            regionId,
            nodeId: baselineNode.nodeId,
            address: `http://${baselineNode.ip}:${baselineWorkload.port}`,
            weight: 100,
          },
        ]);
      }

      if (rollout.candidateNode) {
        this.enqueueCommand(rollout.candidateNode, {
          type: "stop_workload",
          requestId: crypto.randomUUID(),
          workloadId: `${rollout.service}@${rollout.candidateVersion}`,
        });
      }

      this.db
        .update(schema.regionRollouts)
        .set({
          phase: "rolled_back",
          status: "rolled_back",
          diagnosis: analysis.diagnosis,
          updatedAt: now,
        })
        .where(eq(schema.regionRollouts.id, rolloutId))
        .run();

      this.recordAudit("region-agent", "canary-rollout", "rollout.rolled_back", analysis.diagnosis);

      await globalStub.reportRegionRollout({
        intentVersion: rollout.intentVersion,
        rolloutId: rollout.id,
        regionId,
        service: rollout.service,
        candidateVersion: rollout.candidateVersion,
        status: "rolled_back",
        phase: "rolled_back",
        diagnosis: analysis.diagnosis,
        evidence: analysis.anomalies,
        reportedAt: now,
      });

      return {
        phase: "rolled_back",
        status: "rolled_back",
        diagnosis: analysis.diagnosis,
        evidence: analysis.anomalies,
        usedLlm: analysis.usedLlm,
      };
    }

    // Healthy -> advance to the next stage defined in `canary-rollout/SKILL.md`.
    const { stages } = parseCanarySkillParameters(skill);
    const currentIndex = stages.findIndex((s) => s.phase === rollout.phase);
    const nextStage = stages[currentIndex + 1] ?? {
      phase: "promoted",
      baselineWeight: 0,
      candidateWeight: 100,
      soakSeconds: 0,
    };

    const nextTargets: RouteTarget[] = [];
    if (baselineNode && baselineWorkload && nextStage.baselineWeight > 0) {
      nextTargets.push({
        id: `${regionId}:${rollout.service}:${baselineWorkload.version}`,
        service: rollout.service,
        version: baselineWorkload.version,
        regionId,
        nodeId: baselineNode.nodeId,
        address: `http://${baselineNode.ip}:${baselineWorkload.port}`,
        weight: nextStage.baselineWeight,
      });
    }
    if (candidateNode && rollout.candidatePort) {
      nextTargets.push({
        id: `${regionId}:${rollout.service}:${rollout.candidateVersion}`,
        service: rollout.service,
        version: rollout.candidateVersion,
        regionId,
        nodeId: candidateNode.nodeId,
        address: `http://${candidateNode.ip}:${rollout.candidatePort}`,
        weight: nextStage.candidateWeight,
      });
    }
    await this.setServiceRoutes(rollout.service, nextTargets);

    const promoted = nextStage.phase === "promoted" || nextStage.candidateWeight >= 100;
    if (promoted && baselineNode && baselineWorkload) {
      this.enqueueCommand(baselineNode.nodeId, {
        type: "stop_workload",
        requestId: crypto.randomUUID(),
        workloadId: baselineWorkload.id,
      });
    }

    const nextStatus = promoted ? "promoted" : "soaking";
    this.db
      .update(schema.regionRollouts)
      .set({
        phase: nextStage.phase,
        status: nextStatus,
        diagnosis: analysis.diagnosis,
        updatedAt: now,
      })
      .where(eq(schema.regionRollouts.id, rolloutId))
      .run();

    this.recordAudit(
      "region-agent",
      "canary-rollout",
      `rollout.${nextStage.phase}`,
      `${analysis.diagnosis} -> advanced to ${nextStage.phase} (${nextStage.baselineWeight}%/${nextStage.candidateWeight}%)`,
    );

    if (!promoted) {
      await this.scheduleWakeup("alarm:canary_soak", nextStage.soakSeconds || rollout.soakSeconds, {
        rolloutId: rollout.id,
      });
    }

    await globalStub.reportRegionRollout({
      intentVersion: rollout.intentVersion,
      rolloutId: rollout.id,
      regionId,
      service: rollout.service,
      candidateVersion: rollout.candidateVersion,
      status: nextStatus,
      phase: nextStage.phase,
      diagnosis: analysis.diagnosis,
      evidence: [],
      reportedAt: now,
    });

    return {
      phase: nextStage.phase,
      status: nextStatus,
      diagnosis: analysis.diagnosis,
      evidence: [],
      usedLlm: analysis.usedLlm,
    };
  }

  private findLatestLogsForWorkload(workloadId: string): string[] {
    const completed = this.db
      .select()
      .from(schema.pendingCommands)
      .orderBy(desc(schema.pendingCommands.updatedAt))
      .all();

    for (const row of completed) {
      const cmd = JSON.parse(row.commandJson) as NodeCommand;
      if (cmd.type === "fetch_logs" && cmd.workloadId === workloadId && row.resultJson) {
        const res = JSON.parse(row.resultJson) as { logs?: string[] };
        if (Array.isArray(res.logs)) return res.logs;
      }
    }
    return [];
  }

  async requestWorkloadLogs(nodeId: string, workloadId: string, tail = 100): Promise<{ requestId: string }> {
    const requestId = crypto.randomUUID();
    this.enqueueCommand(nodeId, {
      type: "fetch_logs",
      requestId,
      workloadId,
      tail,
    });
    return { requestId };
  }

  private async notifyGlobalHeartbeat(): Promise<void> {
    const regionId = this.getRegionIdSync();
    if (regionId === "unknown") return;
    const allNodes = this.getOnlineNodes();
    const onlineWorkers = allNodes.filter((n) => n.role === "worker" && n.status === "online");
    const runningWorkload = onlineWorkers.flatMap((n) => n.workloads).find((w) => w.status === "running");

    const globalStub = this.env.GLOBAL_AGENT.getByName("default");
    await globalStub.reportRegionHeartbeat({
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
