import { DurableObject } from "cloudflare:workers";
import type {
  AuditEntry,
  ClusterOverview,
  DeployRequest,
  GlobalRolloutRecord,
  RegionalRolloutDirective,
  RegionalRolloutReport,
  RegionalSnapshot,
  RegionRegistration,
  RegionSummary,
  RouteTarget,
  SkillDocument,
  SkillScope,
} from "@h8s/protocol";
import { desc, eq } from "drizzle-orm";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import migrations from "../../drizzle/global/migrations.js";
import { ensurePiDurableStorage } from "../agent/skill-engine";
import * as schema from "../db/global/schema";
import type { Env } from "../env";
import { getBuiltinSkills, parseSkillMarkdown } from "../skills/builtin";

export class GlobalAgentDO extends DurableObject<Env> {
  private db: DrizzleSqliteDODatabase<typeof schema>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { schema });
    ctx.blockConcurrencyWhile(async () => {
      await migrate(this.db, migrations);
      this.seedDefaults();
    });
  }

  private seedDefaults(): void {
    const now = Date.now();
    this.db
      .insert(schema.clusterMeta)
      .values({ id: 1, clusterId: "default", intentVersion: 0, updatedAt: now })
      .onConflictDoNothing()
      .run();

    for (const skill of getBuiltinSkills()) {
      const id = `${skill.scope}:${skill.name}`;
      this.db
        .insert(schema.skills)
        .values({
          id,
          name: skill.name,
          scope: skill.scope,
          description: skill.description,
          triggersJson: JSON.stringify(skill.triggers),
          markdown: skill.markdown,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .run();
    }
  }

  private recordAudit(
    scope: SkillScope,
    regionId: string | null,
    actor: string,
    skillName: string | null,
    action: string,
    detail: string,
  ): void {
    this.db
      .insert(schema.auditLog)
      .values({
        id: crypto.randomUUID(),
        scope,
        regionId,
        actor,
        skillName,
        action,
        detail,
        createdAt: Date.now(),
      })
      .run();
  }

  private nextIntentVersion(): number {
    const meta = this.db.select().from(schema.clusterMeta).where(eq(schema.clusterMeta.id, 1)).get();
    const next = (meta?.intentVersion ?? 0) + 1;
    this.db
      .update(schema.clusterMeta)
      .set({ intentVersion: next, updatedAt: Date.now() })
      .where(eq(schema.clusterMeta.id, 1))
      .run();
    return next;
  }

  private getRegionStub(regionId: string, locationHint?: string | null) {
    const id = this.env.REGION_AGENT.idFromName(regionId);
    if (locationHint) {
      return this.env.REGION_AGENT.get(id, {
        locationHint: locationHint as DurableObjectLocationHint,
      });
    }
    return this.env.REGION_AGENT.get(id);
  }

  async registerRegion(reg: RegionRegistration): Promise<RegionSummary> {
    const now = Date.now();
    await ensurePiDurableStorage(this.ctx.storage);

    this.db
      .insert(schema.regions)
      .values({
        regionId: reg.regionId,
        provider: reg.provider,
        locationHint: reg.locationHint ?? null,
        displayName: reg.displayName ?? reg.regionId,
        status: "healthy",
        connectedNodes: 0,
        trafficWeight: 50,
        lastHeartbeatAt: now,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: schema.regions.regionId,
        set: {
          provider: reg.provider,
          locationHint: reg.locationHint ?? null,
          displayName: reg.displayName ?? reg.regionId,
          lastHeartbeatAt: now,
        },
      })
      .run();

    // Initialize regional DO via pure Workers RPC.
    const regionStub = this.getRegionStub(reg.regionId, reg.locationHint);
    await regionStub.initializeRegion(reg);

    this.recordAudit("global", reg.regionId, "global-agent", null, "region.registered", `Registered ${reg.regionId} (${reg.provider})`);

    const row = this.db.select().from(schema.regions).where(eq(schema.regions.regionId, reg.regionId)).get()!;
    return this.mapRegion(row);
  }

  async reportRegionHeartbeat(input: {
    regionId: string;
    connectedNodes: number;
    activeVersion: string | null;
    status: "healthy" | "degraded" | "offline";
  }): Promise<{ ok: true; failoverTriggered: boolean }> {
    const now = Date.now();
    const existing = this.db
      .select()
      .from(schema.regions)
      .where(eq(schema.regions.regionId, input.regionId))
      .get();

    const wasHealthy = existing && existing.status === "healthy" && existing.connectedNodes > 0;

    if (!existing) {
      this.db
        .insert(schema.regions)
        .values({
          regionId: input.regionId,
          provider: input.regionId.split(":")[0] || "rewind",
          status: input.status,
          connectedNodes: input.connectedNodes,
          trafficWeight: input.connectedNodes > 0 ? 50 : 0,
          activeVersion: input.activeVersion,
          lastHeartbeatAt: now,
          createdAt: now,
        })
        .run();
      return { ok: true, failoverTriggered: false };
    }

    this.db
      .update(schema.regions)
      .set({
        connectedNodes: input.connectedNodes,
        activeVersion: input.activeVersion ?? existing.activeVersion,
        status: input.status,
        lastHeartbeatAt: now,
      })
      .where(eq(schema.regions.regionId, input.regionId))
      .run();

    // Execute global multi-cloud-failover/SKILL.md when a previously healthy region goes dark.
    let failoverTriggered = false;
    if (wasHealthy && input.connectedNodes === 0) {
      const survivors = this.db
        .select()
        .from(schema.regions)
        .all()
        .filter((r) => r.regionId !== input.regionId && r.connectedNodes > 0 && r.status === "healthy");

      if (survivors.length > 0) {
        failoverTriggered = true;
        this.db
          .update(schema.regions)
          .set({ trafficWeight: 0 })
          .where(eq(schema.regions.regionId, input.regionId))
          .run();

        const perSurvivorWeight = Math.floor(100 / survivors.length);
        for (const s of survivors) {
          this.db
            .update(schema.regions)
            .set({ trafficWeight: perSurvivorWeight })
            .where(eq(schema.regions.regionId, s.regionId))
            .run();
        }

        // Remove impaired region from global routes immediately.
        this.db
          .delete(schema.globalRoutes)
          .where(eq(schema.globalRoutes.regionId, input.regionId))
          .run();

        this.recordAudit(
          "global",
          input.regionId,
          "global-agent",
          "multi-cloud-failover",
          "failover.shifted",
          `Region ${input.regionId} dropped to 0 healthy nodes; shifted 100% traffic to ${survivors.map((s) => s.regionId).join(", ")}`,
        );
      }
    }

    return { ok: true, failoverTriggered };
  }

  async syncRegionRoutes(regionId: string, service: string, routes: RouteTarget[]): Promise<{ ok: true }> {
    const now = Date.now();
    const existing = this.db
      .select()
      .from(schema.globalRoutes)
      .where(eq(schema.globalRoutes.regionId, regionId))
      .all()
      .filter((r) => r.service === service);

    for (const row of existing) {
      this.db.delete(schema.globalRoutes).where(eq(schema.globalRoutes.id, row.id)).run();
    }

    for (const r of routes) {
      this.db
        .insert(schema.globalRoutes)
        .values({
          id: r.id,
          service: r.service,
          version: r.version,
          regionId,
          nodeId: r.nodeId,
          address: r.address,
          weight: r.weight,
          updatedAt: now,
        })
        .run();
    }
    return { ok: true };
  }

  async deployService(req: DeployRequest, actor = "operator"): Promise<GlobalRolloutRecord> {
    const now = Date.now();
    const allRegions = this.db.select().from(schema.regions).all();
    const targetRegions =
      req.targetRegions && req.targetRegions.length > 0
        ? req.targetRegions
        : allRegions.filter((r) => r.status !== "offline").map((r) => r.regionId);

    if (targetRegions.length === 0) {
      throw new Error("No target regions registered in cluster");
    }

    const canaryRegion =
      req.canaryRegion && targetRegions.includes(req.canaryRegion)
        ? req.canaryRegion
        : targetRegions[0];

    const intentVersion = this.nextIntentVersion();
    const rolloutId = `rollout-${intentVersion}-${crypto.randomUUID().slice(0, 6)}`;
    const existingBaseline = allRegions.find((r) => r.activeVersion)?.activeVersion ?? null;

    const regionStatuses: Record<string, { status: string; phase: string; diagnosis: string }> = {};
    for (const regionId of targetRegions) {
      regionStatuses[regionId] = {
        status: regionId === canaryRegion || req.strategy === "direct" ? "dispatched" : "pending_wave",
        phase: regionId === canaryRegion ? "wave-0" : "queued",
        diagnosis: "",
      };
    }

    const phase = req.strategy === "canary" ? "wave-0" : "wave-all";
    this.db
      .insert(schema.globalRollouts)
      .values({
        id: rolloutId,
        intentVersion,
        service: req.service,
        baselineVersion: existingBaseline,
        candidateVersion: req.version,
        command: req.command,
        argsJson: JSON.stringify(req.args ?? []),
        envJson: JSON.stringify(req.env ?? {}),
        port: req.port,
        strategy: req.strategy,
        phase,
        status: "in_progress",
        canaryRegion,
        targetRegionsJson: JSON.stringify(targetRegions),
        regionStatusesJson: JSON.stringify(regionStatuses),
        diagnosis: `Dispatched ${req.service}@${req.version} (${req.strategy}) starting with ${canaryRegion}`,
        prompt: req.prompt ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    this.recordAudit(
      "global",
      canaryRegion,
      actor,
      "multi-region-rollout",
      "rollout.started",
      `Intent v${intentVersion}: ${req.service}@${req.version} (${req.strategy}) -> Wave 0: ${canaryRegion}; pending: ${targetRegions.filter((r) => r !== canaryRegion).join(", ") || "none"}`,
    );

    const waveRegions = req.strategy === "canary" ? [canaryRegion] : targetRegions;
    await Promise.all(
      waveRegions.map(async (regionId) => {
        const reg = allRegions.find((r) => r.regionId === regionId);
        const stub = this.getRegionStub(regionId, reg?.locationHint);
        const directive: RegionalRolloutDirective = {
          intentVersion,
          rolloutId,
          service: req.service,
          baselineVersion: existingBaseline,
          candidateVersion: req.version,
          command: req.command,
          args: req.args ?? [],
          env: req.env ?? {},
          port: req.port,
          strategy: req.strategy,
          soakSeconds: 20,
          prompt: req.prompt,
        };
        await stub.applyRollout(directive);
      }),
    );

    const updated = this.db
      .select()
      .from(schema.globalRollouts)
      .where(eq(schema.globalRollouts.id, rolloutId))
      .get()!;
    return this.mapRollout(updated);
  }

  async reportRegionRollout(report: RegionalRolloutReport): Promise<{ ok: true; globalStatus: string }> {
    const rollout = this.db
      .select()
      .from(schema.globalRollouts)
      .where(eq(schema.globalRollouts.id, report.rolloutId))
      .get();

    if (!rollout || rollout.intentVersion !== report.intentVersion) {
      return { ok: true, globalStatus: "ignored_stale" };
    }

    const now = Date.now();
    const targetRegions = JSON.parse(rollout.targetRegionsJson) as string[];
    const statuses = JSON.parse(rollout.regionStatusesJson) as Record<
      string,
      { status: string; phase: string; diagnosis: string }
    >;

    statuses[report.regionId] = {
      status: report.status,
      phase: report.phase,
      diagnosis: report.diagnosis,
    };

    if (report.status === "rolled_back" || report.status === "failed") {
      // Per global/multi-region-rollout/SKILL.md: HALT remaining waves immediately!
      for (const regionId of targetRegions) {
        if (statuses[regionId]?.status === "pending_wave") {
          statuses[regionId] = {
            status: "halted_untouched",
            phase: "halted",
            diagnosis: `Spared: ${report.regionId} rolled back ${report.service}@${report.candidateVersion}`,
          };
        }
      }

      const diagnosis = `Global rollout HALTED at ${rollout.phase}: ${report.regionId} ${report.status}. ${report.diagnosis}`;
      this.db
        .update(schema.globalRollouts)
        .set({
          status: "halted",
          phase: "halted",
          regionStatusesJson: JSON.stringify(statuses),
          diagnosis,
          updatedAt: now,
        })
        .where(eq(schema.globalRollouts.id, rollout.id))
        .run();

      this.recordAudit("global", report.regionId, "global-agent", "multi-region-rollout", "rollout.halted", diagnosis);
      return { ok: true, globalStatus: "halted" };
    }

    if (report.status === "promoted") {
      this.db
        .update(schema.regions)
        .set({ activeVersion: report.candidateVersion })
        .where(eq(schema.regions.regionId, report.regionId))
        .run();

      const pendingRegions = targetRegions.filter((r) => statuses[r]?.status === "pending_wave");
      if (pendingRegions.length > 0 && rollout.phase === "wave-0") {
        // Wave 0 passed -> fan out Wave 1 in parallel via Workers RPC!
        for (const r of pendingRegions) {
          statuses[r] = { status: "dispatched", phase: "wave-1", diagnosis: "Dispatched after Wave 0 passed" };
        }
        this.db
          .update(schema.globalRollouts)
          .set({
            phase: "wave-1",
            regionStatusesJson: JSON.stringify(statuses),
            diagnosis: `Wave 0 (${report.regionId}) promoted cleanly; rolling Wave 1: ${pendingRegions.join(", ")}`,
            updatedAt: now,
          })
          .where(eq(schema.globalRollouts.id, rollout.id))
          .run();

        this.recordAudit(
          "global",
          null,
          "global-agent",
          "multi-region-rollout",
          "rollout.wave1",
          `Wave 0 (${report.regionId}) promoted -> dispatching Wave 1 (${pendingRegions.join(", ")})`,
        );

        const allRegions = this.db.select().from(schema.regions).all();
        const args = JSON.parse(rollout.argsJson) as string[];
        const envVars = JSON.parse(rollout.envJson) as Record<string, string>;
        await Promise.all(
          pendingRegions.map(async (regionId) => {
            const reg = allRegions.find((r) => r.regionId === regionId);
            const stub = this.getRegionStub(regionId, reg?.locationHint);
            await stub.applyRollout({
              intentVersion: rollout.intentVersion,
              rolloutId: rollout.id,
              service: rollout.service,
              baselineVersion: rollout.baselineVersion,
              candidateVersion: rollout.candidateVersion,
              command: rollout.command,
              args,
              env: envVars,
              port: rollout.port,
              strategy: rollout.strategy as "canary" | "rolling" | "direct",
              soakSeconds: 20,
              prompt: rollout.prompt ?? undefined,
            });
          }),
        );
        return { ok: true, globalStatus: "in_progress" };
      }

      const allPromoted = targetRegions.every((r) => statuses[r]?.status === "promoted");
      this.db
        .update(schema.globalRollouts)
        .set({
          status: allPromoted ? "completed" : "in_progress",
          phase: allPromoted ? "completed" : rollout.phase,
          regionStatusesJson: JSON.stringify(statuses),
          diagnosis: allPromoted
            ? `All ${targetRegions.length} regions promoted to ${rollout.service}@${rollout.candidateVersion}`
            : rollout.diagnosis,
          updatedAt: now,
        })
        .where(eq(schema.globalRollouts.id, rollout.id))
        .run();

      if (allPromoted) {
        this.recordAudit(
          "global",
          null,
          "global-agent",
          "multi-region-rollout",
          "rollout.completed",
          `Completed multi-region rollout of ${rollout.service}@${rollout.candidateVersion} across ${targetRegions.join(", ")}`,
        );
      }

      return { ok: true, globalStatus: allPromoted ? "completed" : "in_progress" };
    }

    // Soaking progress update.
    this.db
      .update(schema.globalRollouts)
      .set({
        regionStatusesJson: JSON.stringify(statuses),
        updatedAt: now,
      })
      .where(eq(schema.globalRollouts.id, rollout.id))
      .run();

    return { ok: true, globalStatus: rollout.status };
  }

  async getSkill(scope: SkillScope, name: string): Promise<SkillDocument | null> {
    const row = this.db
      .select()
      .from(schema.skills)
      .where(eq(schema.skills.id, `${scope}:${name}`))
      .get();
    return row ? this.mapSkill(row) : null;
  }

  async listSkills(): Promise<SkillDocument[]> {
    return this.db.select().from(schema.skills).all().map((r) => this.mapSkill(r));
  }

  async upsertSkill(scope: SkillScope, name: string, markdown: string, actor = "operator"): Promise<SkillDocument> {
    const parsed = parseSkillMarkdown(markdown, scope);
    const id = `${scope}:${name}`;
    const now = Date.now();
    this.db
      .insert(schema.skills)
      .values({
        id,
        name,
        scope,
        description: parsed.description,
        triggersJson: JSON.stringify(parsed.triggers),
        markdown,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: schema.skills.id,
        set: {
          description: parsed.description,
          triggersJson: JSON.stringify(parsed.triggers),
          markdown,
          updatedAt: now,
        },
      })
      .run();

    this.recordAudit("global", null, actor, name, "skill.updated", `Updated Markdown skill ${scope}/${name}`);
    const row = this.db.select().from(schema.skills).where(eq(schema.skills.id, id)).get()!;
    return this.mapSkill(row);
  }

  async getRegionSnapshot(regionId: string): Promise<RegionalSnapshot> {
    const reg = this.db.select().from(schema.regions).where(eq(schema.regions.regionId, regionId)).get();
    const stub = this.getRegionStub(regionId, reg?.locationHint);
    return stub.getSnapshot();
  }

  async getGlobalRoutes(service?: string): Promise<RouteTarget[]> {
    const rows = service
      ? this.db.select().from(schema.globalRoutes).where(eq(schema.globalRoutes.service, service)).all()
      : this.db.select().from(schema.globalRoutes).all();

    return rows.map((r) => ({
      id: r.id,
      service: r.service,
      version: r.version,
      regionId: r.regionId,
      nodeId: r.nodeId,
      address: r.address,
      weight: r.weight,
    }));
  }

  async getClusterOverview(): Promise<ClusterOverview> {
    const meta = this.db.select().from(schema.clusterMeta).where(eq(schema.clusterMeta.id, 1)).get();
    const regionRows = this.db.select().from(schema.regions).all();
    const rolloutRows = this.db
      .select()
      .from(schema.globalRollouts)
      .orderBy(desc(schema.globalRollouts.createdAt))
      .limit(20)
      .all();
    const skillRows = this.db.select().from(schema.skills).all();
    const auditRows = this.db
      .select()
      .from(schema.auditLog)
      .orderBy(desc(schema.auditLog.createdAt))
      .limit(50)
      .all();
    const routeRows = this.db.select().from(schema.globalRoutes).all();

    return {
      clusterId: meta?.clusterId ?? "default",
      intentVersion: meta?.intentVersion ?? 0,
      regions: regionRows.map((r) => this.mapRegion(r)),
      rollouts: rolloutRows.map((r) => this.mapRollout(r)),
      skills: skillRows.map((r) => this.mapSkill(r)),
      audit: auditRows.map((a): AuditEntry => ({
        id: a.id,
        scope: a.scope as SkillScope,
        regionId: a.regionId,
        actor: a.actor,
        skillName: a.skillName,
        action: a.action,
        detail: a.detail,
        createdAt: a.createdAt,
      })),
      routes: routeRows.map((r) => ({
        id: r.id,
        service: r.service,
        version: r.version,
        regionId: r.regionId,
        nodeId: r.nodeId,
        address: r.address,
        weight: r.weight,
      })),
    };
  }

  private mapRegion(r: typeof schema.regions.$inferSelect): RegionSummary {
    return {
      regionId: r.regionId,
      provider: r.provider as RegionSummary["provider"],
      locationHint: r.locationHint,
      status: r.status as RegionSummary["status"],
      connectedNodes: r.connectedNodes,
      trafficWeight: r.trafficWeight,
      activeVersion: r.activeVersion,
      lastHeartbeatAt: r.lastHeartbeatAt,
    };
  }

  private mapRollout(r: typeof schema.globalRollouts.$inferSelect): GlobalRolloutRecord {
    return {
      id: r.id,
      intentVersion: r.intentVersion,
      service: r.service,
      baselineVersion: r.baselineVersion,
      candidateVersion: r.candidateVersion,
      strategy: r.strategy,
      phase: r.phase,
      status: r.status as GlobalRolloutRecord["status"],
      canaryRegion: r.canaryRegion,
      targetRegions: JSON.parse(r.targetRegionsJson) as string[],
      regionStatuses: JSON.parse(r.regionStatusesJson) as GlobalRolloutRecord["regionStatuses"],
      diagnosis: r.diagnosis,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  private mapSkill(r: typeof schema.skills.$inferSelect): SkillDocument {
    return {
      name: r.name,
      scope: r.scope as SkillScope,
      description: r.description,
      triggers: JSON.parse(r.triggersJson) as string[],
      markdown: r.markdown,
      updatedAt: r.updatedAt,
    };
  }
}
