import { DurableObject } from "cloudflare:workers";
import type {
  AgentTranscriptEntry,
  AuditEntry,
  ClusterOverview,
  DeployRequest,
  GlobalRolloutRecord,
  RegionalRolloutReport,
  RegionalSnapshot,
  RegionRegistration,
  RegionSummary,
  RouteTarget,
  SkillDocument,
  SkillScope,
} from "@h8s/protocol";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { threadStream } from "../agent/thread-stream";
import { defineTool, type ConversationId } from "@earendil-works/pi-durable";
import { desc, eq } from "drizzle-orm";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import migrations from "../../drizzle/global/migrations.js";
import { openPiAgentRuntime, type AgentRuntime } from "../agent/pi-harness";
import * as schema from "../db/global/schema";
import type { Env } from "../env";
import { SkillRepository } from "../skills/repository";

function jsonResult(value: unknown) {
  return { output: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/**
 * Global control-plane Durable Object (`GlobalAgentDO`).
 * Contains ZERO hardcoded wave rollout or failover business logic: all operational decisions
 * are made by its multi-turn Pi Durable `Harness` reading layered Markdown skills and calling
 * thin Drizzle SQLite + Workers RPC tools.
 */
export class GlobalAgentDO extends DurableObject<Env> {
  private readonly skills = new SkillRepository();
  private db: DrizzleSqliteDODatabase<typeof schema>;
  private runtimePromise: Promise<AgentRuntime> | null = null;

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

  private async getRuntime(): Promise<AgentRuntime> {
    if (!this.runtimePromise) {
      this.runtimePromise = this.createRuntime();
    }
    return this.runtimePromise;
  }

  private async createRuntime(): Promise<AgentRuntime> {
    const systemPrompt = [
      "You are the global control-plane agent for hallucin8s (h8s), coordinating multi-region, multi-cloud infrastructure.",
      "For questions about apps, services, or deployments, call list_apps and answer using the current data. Distinguish observed workloads from routes and historical rollouts. This inventory covers only h8s.",
      "For read-only questions, use only read tools. Never invent resources or infer workloads from skill examples. Answer concisely.",
      "Before making changes, load the appropriate Markdown skill via list_skills / load_skill. Only make changes when explicitly requested.",
      "Coordinate regions purely by messaging their `RegionAgentDO` via `tell_region` (Workers RPC).",
      "During a rollout persist progress via `save_rollout` and explain your actions via `record_audit`.",
    ].join("\n");

    const tools = [
      defineTool({
        name: "list_skills",
        description: "List all available Markdown skills across global, regional, and cloud scopes.",
        replay: "safe",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          const all = await this.listSkills();
          return jsonResult(all.map((s) => ({ scope: s.scope, name: s.name, description: s.description })));
        },
      }),
      defineTool({
        name: "load_skill",
        description: "Load the full Markdown instructions for a skill.",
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
          return jsonResult((await this.getSkill(scope, name)) ?? { error: `Skill ${scope}/${name} not found` });
        },
      }),
      defineTool({
        name: "list_apps",
        description: "List h8s apps by service, including workloads on nodes, traffic routes and rollout records.",
        replay: "safe",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          const regions = this.db.select().from(schema.regions).all();
          const observations = await Promise.all(regions.map(async ({ regionId, locationHint }) => {
            try {
              const { nodes, routes } = await this.getRegionStub(regionId, locationHint).getSnapshot();
              return {
                regionId,
                workloads: nodes.flatMap((node) => node.workloads.map(({ service, version, status }) => ({
                  service, version, status, nodeId: node.nodeId, nodeStatus: node.status,
                }))),
                routes: routes.map(({ service, version, weight }) => ({ service, version, weight })),
              };
            } catch {
              return { regionId, unavailable: true };
            }
          }));
          const { service, candidateVersion, status, updatedAt } = schema.globalRollouts;
          const rollouts = this.db.select({ service, candidateVersion, status, updatedAt })
            .from(schema.globalRollouts).orderBy(desc(updatedAt)).all();
          const latest = new Map<string, typeof rollouts[number]>();
          for (const row of rollouts) if (!latest.has(row.service)) latest.set(row.service, row);
          const routes = (await this.getGlobalRoutes()).map(({ service, version, regionId, weight }) =>
            ({ service, version, regionId, weight }));
          return jsonResult({ regions: observations, routes, latestRollouts: [...latest.values()] });
        },
      }),
      defineTool({
        name: "list_regions",
        description: "List all registered regions with provider, node count, traffic weight, and status.",
        replay: "safe",
        parameters: { type: "object", properties: {} },
        execute: async () => {
          const rows = this.db.select().from(schema.regions).all();
          return jsonResult(rows.map((r) => this.mapRegion(r)));
        },
      }),
      defineTool({
        name: "get_region_snapshot",
        description: "Fetch live nodes, routes, and rollouts from a RegionAgentDO via Workers RPC.",
        replay: "safe",
        parameters: {
          type: "object",
          properties: { regionId: { type: "string" } },
          required: ["regionId"],
        },
        execute: async (args) => {
          const { regionId } = args as { regionId: string };
          return jsonResult(await this.getRegionSnapshot(regionId));
        },
      }),
      defineTool({
        name: "get_rollout",
        description: "Read a global rollout record by rolloutId from SQLite.",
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
            .from(schema.globalRollouts)
            .where(eq(schema.globalRollouts.id, rolloutId))
            .get();
          return jsonResult(
            row
              ? {
                  ...this.mapRollout(row),
                  command: row.command,
                  args: JSON.parse(row.argsJson),
                  env: JSON.parse(row.envJson),
                  port: row.port,
                }
              : null,
          );
        },
      }),
      defineTool({
        name: "save_rollout",
        description: "Create or update a global rollout ledger entry in SQLite.",
        replay: "safe",
        parameters: { type: "object", properties: {}, additionalProperties: true },
        execute: async (args) => {
          const a = args as Record<string, unknown>;
          const id = String(a.id);
          const now = Date.now();
          const existing = this.db
            .select()
            .from(schema.globalRollouts)
            .where(eq(schema.globalRollouts.id, id))
            .get();

          if (!existing) {
            this.db
              .insert(schema.globalRollouts)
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
                phase: String(a.phase ?? "wave-0"),
                status: String(a.status ?? "in_progress"),
                canaryRegion: a.canaryRegion ? String(a.canaryRegion) : null,
                targetRegionsJson: JSON.stringify(a.targetRegions ?? []),
                regionStatusesJson: JSON.stringify(a.regionStatuses ?? {}),
                diagnosis: a.diagnosis ? String(a.diagnosis) : null,
                prompt: a.prompt ? String(a.prompt) : null,
                createdAt: now,
                updatedAt: now,
              })
              .run();
          } else {
            this.db
              .update(schema.globalRollouts)
              .set({
                phase: a.phase !== undefined ? String(a.phase) : existing.phase,
                status: a.status !== undefined ? String(a.status) : existing.status,
                regionStatusesJson:
                  a.regionStatuses !== undefined
                    ? JSON.stringify(a.regionStatuses)
                    : existing.regionStatusesJson,
                diagnosis: a.diagnosis !== undefined ? String(a.diagnosis) : existing.diagnosis,
                updatedAt: now,
              })
              .where(eq(schema.globalRollouts.id, id))
              .run();
          }
          return jsonResult({ ok: true, id });
        },
      }),
      defineTool({
        name: "tell_region",
        description: "Send a task/directive message directly to a RegionAgentDO's Pi Durable agent via Workers RPC.",
        replay: "unsafe",
        parameters: {
          type: "object",
          properties: {
            regionId: { type: "string" },
            message: { type: "string" },
          },
          required: ["regionId", "message"],
        },
        execute: async (args) => {
          const { regionId, message } = args as { regionId: string; message: string };
          const reg = this.db.select().from(schema.regions).where(eq(schema.regions.regionId, regionId)).get();
          const stub = this.getRegionStub(regionId, reg?.locationHint);
          const reply = await stub.submitAgentMessage(message);
          return jsonResult({ ok: true, regionId, ...reply });
        },
      }),
      defineTool({
        name: "set_region_active_version",
        description: "Record the active promoted version on a region row.",
        replay: "safe",
        parameters: {
          type: "object",
          properties: {
            regionId: { type: "string" },
            version: { type: "string" },
          },
          required: ["regionId", "version"],
        },
        execute: async (args) => {
          const { regionId, version } = args as { regionId: string; version: string };
          this.db
            .update(schema.regions)
            .set({ activeVersion: version })
            .where(eq(schema.regions.regionId, regionId))
            .run();
          return jsonResult({ ok: true });
        },
      }),
      defineTool({
        name: "set_region_weights",
        description: "Update global edge traffic weights across regions and optionally clear routes for an offline region.",
        replay: "safe",
        parameters: {
          type: "object",
          properties: {
            weights: { type: "object" },
            clearRoutesForRegion: { type: "string" },
          },
          required: ["weights"],
        },
        execute: async (args) => {
          const { weights, clearRoutesForRegion } = args as {
            weights: Record<string, number>;
            clearRoutesForRegion?: string;
          };
          for (const [regionId, weight] of Object.entries(weights)) {
            this.db
              .update(schema.regions)
              .set({ trafficWeight: Number(weight) })
              .where(eq(schema.regions.regionId, regionId))
              .run();
          }
          if (clearRoutesForRegion) {
            this.db
              .delete(schema.globalRoutes)
              .where(eq(schema.globalRoutes.regionId, clearRoutesForRegion))
              .run();
          }
          return jsonResult({ ok: true, weights });
        },
      }),
      defineTool({
        name: "record_audit",
        description: "Append an entry to the global audit log.",
        replay: "safe",
        parameters: {
          type: "object",
          properties: {
            regionId: { type: "string" },
            skillName: { type: "string" },
            action: { type: "string" },
            detail: { type: "string" },
          },
          required: ["action", "detail"],
        },
        execute: async (args) => {
          const { regionId, skillName, action, detail } = args as {
            regionId?: string;
            skillName?: string;
            action: string;
            detail: string;
          };
          this.recordAudit("global", regionId ?? null, "global-agent", skillName ?? null, action, detail);
          return jsonResult({ ok: true });
        },
      }),
    ];

    return openPiAgentRuntime({
      storage: this.ctx.storage,
      env: this.env,
      scope: "global",
      systemPrompt,
      tools,
    });
  }

  async alarm(): Promise<void> {
    const runtime = await this.getRuntime();
    runtime.harness.resume();
  }

  async registerRegion(reg: RegionRegistration): Promise<RegionSummary> {
    const now = Date.now();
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

    const regionStub = this.getRegionStub(reg.regionId, reg.locationHint);
    await regionStub.initializeRegion(reg);
    this.recordAudit("global", reg.regionId, "system", null, "region.registered", `Registered ${reg.regionId} (${reg.provider})`);

    const row = this.db.select().from(schema.regions).where(eq(schema.regions.regionId, reg.regionId)).get()!;
    return this.mapRegion(row);
  }

  /** Freeform chat / operator command directly into the GlobalAgent Pi Durable Harness. */
  listThreads(owner: string) {
    const { id, title, updatedAt } = schema.threads;
    return this.db.select({ id, title, updatedAt }).from(schema.threads)
      .where(eq(schema.threads.owner, owner)).orderBy(desc(updatedAt)).all();
  }

  private async ownedConversation(owner: string, id: string) {
    const row = this.db.select().from(schema.threads).where(eq(schema.threads.id, id)).get();
    if (!row || row.owner !== owner) return null;
    const { harness } = await this.getRuntime();
    harness.resume();
    return harness.conversation(row.conversation as ConversationId, BACKGROUND_CONTEXT);
  }

  async readThread(owner: string, id: string) {
    const conversation = await this.ownedConversation(owner, id);
    if (!conversation) return null;
    return threadStream(conversation);
  }

  async stopThread(owner: string, id: string) {
    const conversation = await this.ownedConversation(owner, id);
    if (!conversation) return false;
    await conversation.abort(BACKGROUND_CONTEXT);
    return true;
  }

  async promptThread(owner: string, id: string | undefined, prompt: string) {
    const { harness, modelRef } = await this.getRuntime();
    const conversation = id ? await this.ownedConversation(owner, id) :
      await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: modelRef } }, BACKGROUND_CONTEXT);
    if (!conversation) return null;
    if (id) await conversation.configure({ model: modelRef }, BACKGROUND_CONTEXT);
    const submission = await conversation.submit({ type: "input", content: prompt, whenBusy: "reject" }, BACKGROUND_CONTEXT);
    // Keep the initiating request alive while the browser attaches its separate stream.
    this.ctx.waitUntil(submission.wait(BACKGROUND_CONTEXT));
    const updatedAt = Date.now();
    if (id) {
      this.db.update(schema.threads).set({ updatedAt }).where(eq(schema.threads.id, id)).run();
    } else {
      id = crypto.randomUUID();
      const title = prompt.replace(/\s+/g, " ").slice(0, 72);
      this.db.insert(schema.threads).values({ id, owner, conversation: conversation.id, title, updatedAt }).run();
    }
    return { id };
  }

  /** Submits a deploy request straight to the GlobalAgent Pi Durable Harness (zero hardcoded wave logic). */
  async deployService(req: DeployRequest, actor = "operator"): Promise<GlobalRolloutRecord> {
    const intentVersion = this.nextIntentVersion();
    const rolloutId = `rollout-${intentVersion}-${crypto.randomUUID().slice(0, 6)}`;
    const runtime = await this.getRuntime();
    await runtime.submitAndWait(
      JSON.stringify({
        event: "global_deploy_requested",
        actor,
        intentVersion,
        rolloutId,
        request: req,
      }),
    );

    const row = this.db
      .select()
      .from(schema.globalRollouts)
      .where(eq(schema.globalRollouts.id, rolloutId))
      .get();
    if (!row) {
      throw new Error(`GlobalAgent did not persist rollout ${rolloutId}`);
    }
    return this.mapRollout(row);
  }

  /** Receives a regional rollout report via Workers RPC and hands it directly to the GlobalAgent Pi Durable Harness. */
  async reportRegionRollout(report: RegionalRolloutReport): Promise<{ ok: true; globalStatus: string }> {
    const runtime = await this.getRuntime();
    await runtime.submitFollowUpOrWait(
      JSON.stringify({
        event: "region_rollout_reported",
        report,
      }),
    );
    const row = this.db
      .select()
      .from(schema.globalRollouts)
      .where(eq(schema.globalRollouts.id, report.rolloutId))
      .get();
    return { ok: true, globalStatus: row?.status ?? "unknown" };
  }

  /** Receives regional heartbeat summaries via Workers RPC; delegates regional blackouts to the GlobalAgent Pi Durable Harness. */
  async reportRegionHeartbeat(input: {
    regionId: string;
    connectedNodes: number;
    activeVersion: string | null;
    status: "healthy" | "degraded" | "offline";
  }): Promise<{ ok: true }> {
    const now = Date.now();
    const existing = this.db
      .select()
      .from(schema.regions)
      .where(eq(schema.regions.regionId, input.regionId))
      .get();

    const wasHealthy = Boolean(existing && existing.status === "healthy" && existing.connectedNodes > 0);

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
      return { ok: true };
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

    if (wasHealthy && input.connectedNodes === 0) {
      const runtime = await this.getRuntime();
      await runtime.submitAndWait(
        JSON.stringify({
          event: "region_health_degraded",
          regionId: input.regionId,
          connectedNodes: 0,
          reason: "All worker nodes in region went offline",
        }),
      );
    }

    return { ok: true };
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

  async getSkill(scope: SkillScope, name: string): Promise<SkillDocument | null> {
    const skills = await this.listSkills();
    return skills.find((skill) => skill.scope === scope && skill.name === name) ?? null;
  }

  async listSkills(): Promise<SkillDocument[]> {
    return this.skills.list(this.env.SKILL_GIT);
  }

  async getRegionSnapshot(regionId: string): Promise<RegionalSnapshot> {
    const reg = this.db.select().from(schema.regions).where(eq(schema.regions.regionId, regionId)).get();
    return this.getRegionStub(regionId, reg?.locationHint).getSnapshot();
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
    const auditRows = this.db
      .select()
      .from(schema.auditLog)
      .orderBy(desc(schema.auditLog.createdAt))
      .limit(50)
      .all();
    const routeRows = this.db.select().from(schema.globalRoutes).all();

    let transcript: AgentTranscriptEntry[] = [];
    try {
      const runtime = await this.getRuntime();
      transcript = await runtime.getTranscript(30);
    } catch {
      transcript = [];
    }

    return {
      clusterId: meta?.clusterId ?? "default",
      intentVersion: meta?.intentVersion ?? 0,
      regions: regionRows.map((r) => this.mapRegion(r)),
      rollouts: rolloutRows.map((r) => this.mapRollout(r)),
      skills: await this.listSkills(),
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
      transcript,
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
}
