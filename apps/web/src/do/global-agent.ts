import { audited } from "../audit";
import { rolloutId as requireRolloutId } from "../agent/rollout";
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
import { AgentLog, messageInstructions } from "../agent/events";
import { webSearchTool } from "../agent/web-search";
import { codeEvalTool } from "../agent/code-eval";
import { delegateTool } from "../agent/delegate";
import { regionalAgent } from "../agent/regional";
import { threadStream } from "../agent/thread-stream";
import { applicationTools, appInstructions } from "../apps/tools";
import { deploymentPlan, nextCheck, type Application } from "../apps/model";
import { inspectSite } from "../apps/site";
import { defineTool, type ConversationId, type ToolRegistration } from "@earendil-works/pi-durable";
import { and, desc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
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
  private readonly events: AgentLog;
  private regional = new Map<string, Promise<AgentRuntime>>();
  private appTools: ToolRegistration[] = [];
  private runtimePromise: Promise<AgentRuntime> | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { schema });
    this.events = new AgentLog(this.db, () => ctx.waitUntil(this.scheduleWake(Date.now() + 100)));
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

  private regionRuntime(regionId: string) {
    const cached = this.regional.get(regionId);
    if (cached) return cached;
    const create = async () => {
      await this.getRuntime();
      const region = this.db.select().from(schema.regions).where(eq(schema.regions.regionId, regionId)).get();
      if (!region) throw new Error("Unknown region");
      const controller = () => this.getRegionStub(regionId, region.locationHint);
      const shared = this.appTools.filter((tool) => ["list_skills", "load_skill", "code_eval"].includes(tool.name));
      // Region tool names and model histories have their own namespaces in central SQLite.
      const prefix = "pi_r_" + Array.from(new TextEncoder().encode(regionId), (b) => b.toString(16).padStart(2, "0")).join("") + "_";
      return openPiAgentRuntime({
        ...regionalAgent(regionId, controller, this, this.env, [...shared, ...this.events.tools(regionId)]),
        prefix, storage: this.ctx.storage, scope: "regional", env: this.env,
        actor: () => ({ actor: "region-agent", regionId }),
        onWake: ({ at }) => {
          if (at === undefined) return;
          const wake = schema.regionWakes;
          this.db.insert(wake).values({ regionId, at })
            .onConflictDoUpdate({ target: wake.regionId, set: { at: sql`min(${wake.at}, ${at})` } }).run();
          this.ctx.waitUntil(this.scheduleWake(at));
        },
      });
    };
    const runtime = create().catch((error) => { this.regional.delete(regionId); throw error; });
    this.regional.set(regionId, runtime);
    return runtime;
  }

  async submitRegionMessage(regionId: string, message: string): Promise<{ reply: string; usedLlm: boolean }> {
    const runtime = await this.regionRuntime(regionId);
    return { reply: await runtime.submitAndWait(message), usedLlm: runtime.isRealLlm };
  }

  private async createRuntime(): Promise<AgentRuntime> {
    const systemPrompt = [
      messageInstructions,
      "You are the global control-plane agent for hallucin8s (h8s), coordinating multi-region, multi-cloud infrastructure.",
      "For questions about apps, services, or deployments, call list_apps and answer using the current data. Distinguish observed workloads from routes and historical rollouts. This inventory covers only h8s.",
      "For read-only questions, use only read tools. Never invent resources or infer workloads from skill examples. Answer concisely.",
      "Before making changes, load the appropriate Markdown skill via list_skills / load_skill. Only make changes when explicitly requested.",
      "Coordinate regions by messaging their central regional agents via `tell_region`.",
      "During a rollout persist progress via `save_rollout` and explain your actions via `record_audit`.",
    ].join("\n");

    const tools = [
      codeEvalTool(this.env.CODE_LOADER),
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
        execute: async (_, api) => {
          const thread = this.db.select().from(schema.threads).where(eq(schema.threads.conversation, api.conversationId)).get();
          const applications = thread ? this.listThreads(thread.owner)
            .filter((app) => app.name !== "New app")
            .map(({ name, site }) => ({ name, website: site?.origin })) : [];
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
          return jsonResult({ applications, regions: observations, routes, latestRollouts: [...latest.values()] });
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
        parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: true },
        execute: async (args) => {
          const a = args as Record<string, unknown>;
          const id = requireRolloutId(a.id);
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
        description: "Send a task or directive to the regional agent.",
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
          const reply = await this.submitRegionMessage(regionId, message);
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

    const messaging = this.events.tools();
    const setup: ToolRegistration[] = applicationTools(this.db, this.events, this.env.CONNECTIONS, (at) => this.scheduleWake(at),
      (request, actor) => this.deployService(request, actor));
    if (this.env.OPENAI_API_KEY) setup.push(webSearchTool(this.env));
    const readOnly = new Set(["code_eval", "list_apps", "list_regions", "list_skills", "load_skill", "get_region_snapshot"]);
    const shared = [...messaging, ...tools.filter((tool) => readOnly.has(tool.name))];
    const delegate = delegateTool(this.db, () => this.getRuntime(),
      [...shared, ...setup.filter((tool) => tool.name === "get_app")]);
    this.appTools = [...setup, ...shared, delegate];
    return openPiAgentRuntime({
      applicationTools: [...setup, delegate],
      onWake: ({ at }) => {
        if (at !== undefined) this.ctx.waitUntil(this.scheduleWake(at));
      },
      storage: this.ctx.storage,
      env: this.env,
      scope: "global",
      actor: conversation => {
        const { owner, parentId, id } = schema.threads;
        const row = this.db.select({ owner, parentId, id }).from(schema.threads)
          .where(eq(schema.threads.conversation, conversation)).get();
        return row ? { actor: row.owner, appId: row.parentId ?? row.id, agentId: row.id }
          : { actor: "global-agent" };
      },
      systemPrompt,
      tools: [...tools, ...messaging],
    });
  }

  // The harness and all opted-in sites share the object's single alarm.
  private async scheduleWake(at: number) {
    const scheduled = await this.ctx.storage.getAlarm();
    if (scheduled === null || scheduled > at) await this.ctx.storage.setAlarm(at);
  }

  private monitoredApps() {
    const { id, app } = schema.threads;
    return this.db.select({ id, app }).from(schema.threads)
      .where(sql`json_extract(${app}, '$.monitoring') = 1`).all()
      .flatMap((row) => {
        const at = row.app && nextCheck(row.app);
        return at && row.app?.site ? [{ id: row.id, site: row.app.site, at }] : [];
      }).sort((a, b) => a.at - b.at);
  }

  async alarm(): Promise<void> {
    return audited(this.env, { actor: "system", action: "global.alarm" }, () => this.runAlarm());
  }

  private async runAlarm(): Promise<void> {
    const runtime = await this.getRuntime();
    runtime.harness.resume();
    for (const wake of this.db.select().from(schema.regionWakes).all()) {
      if (wake.at > Date.now()) {
        await this.scheduleWake(wake.at);
        continue;
      }
      const agent = await this.regionRuntime(wake.regionId);
      this.db.delete(schema.regionWakes).where(eq(schema.regionWakes.regionId, wake.regionId)).run();
      agent.harness.resume();
    }
    await this.events.deliver(async (id) => {
      if (id === "global") return runtime.harness.root(BACKGROUND_CONTEXT);
      if (id.startsWith("region:")) return (await this.regionRuntime(id.slice(7))).harness.root(BACKGROUND_CONTEXT);
      const row = this.db.select().from(schema.threads).where(eq(schema.threads.id, id)).get();
      return row ? runtime.harness.conversation(row.conversation as ConversationId, BACKGROUND_CONTEXT) : null;
    });
    const due = this.monitoredApps().filter(({ at }) => at <= Date.now()).slice(0, 4);
    await Promise.all(due.map(async ({ id, site }) => {
      const checked = await audited(this.env, { actor: "system", action: "site.check", appId: id },
        () => inspectSite(site.origin));
      const { threads } = schema;
      const row = this.db.select().from(threads).where(eq(threads.id, id)).get();
      // A user can reconnect or archive the app while the network request is in flight.
      const app = row?.app;
      if (!row || !app?.monitoring || app.archived || app.site?.origin !== site.origin ||
          app.site.checkedAt !== site.checkedAt) return;
      if (checked.status !== site.status) {
        this.events.publish("site.status", `${site.origin} now returns ${checked.status ?? "no response"}`, id, row.owner);
      }
      if (!checked.status || checked.status >= 400) checked.icon = site.icon;
      this.db.update(threads).set({ app: { ...app, site: checked } }).where(eq(threads.id, id)).run();
    }));
    const next = this.monitoredApps()[0];
    if (next) await this.scheduleWake(Math.max(Date.now() + 1000, next.at));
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
    this.events.publish("region.status", "Registered " + reg.regionId);
    this.recordAudit("global", reg.regionId, "system", null, "region.registered", `Registered ${reg.regionId} (${reg.provider})`);

    const row = this.db.select().from(schema.regions).where(eq(schema.regions.regionId, reg.regionId)).get()!;
    return this.mapRegion(row);
  }

  // Shares grant read access only. Tools and all writes still use the original owner.
  private visibleThreads(subject: string, orgId?: string) {
    const { owner, sharedOrgId, app, parentId } = schema.threads;
    const own = eq(owner, subject);
    return and(isNull(parentId), isNotNull(app), orgId ? or(own, and(
      eq(sharedOrgId, orgId), sql`coalesce(json_extract(${app}, '$.archived'), 0) = 0`,
    )) : own);
  }

  listThreads(subject: string, orgId?: string): Application[] {
    const { id, title, updatedAt, app, owner, sharedOrgId } = schema.threads;
    const regions = this.db.select().from(schema.regions).all();
    const { agent, cursor } = schema.agentInboxes;
    return this.db.select({ id, title, updatedAt, app, owner, sharedOrgId, cursor }).from(schema.threads)
      .leftJoin(schema.agentInboxes, eq(agent, id))
      .where(this.visibleThreads(subject, orgId)).orderBy(desc(updatedAt)).all()
      .filter((row) => !row.app?.archived)
      .map((row) => ({
        id: row.id, name: row.title, revision: row.app?.source?.revision, cursor: row.cursor ?? 0, site: row.app?.site, updatedAt: row.updatedAt,
        readOnly: row.owner !== subject, shared: !!row.sharedOrgId,
        monitoring: row.app?.monitoring, blocker: row.app?.source || row.app?.command || row.app?.target ? deploymentPlan(row.app, regions).blockers[0] : undefined,
      }));
  }

  shareThread(owner: string, id: string, orgId: string | null) {
    const threads = schema.threads;
    const row = this.db.select().from(threads).where(eq(threads.id, id)).get();
    if (!row?.app || row.parentId || row.app.archived || row.owner !== owner) return false;
    if (orgId && row.sharedOrgId && row.sharedOrgId !== orgId) return false;
    this.db.update(threads).set({ sharedOrgId: orgId }).where(eq(threads.id, id)).run();
    return true;
  }

  archiveApp(owner: string, id: string) {
    const row = this.db.select().from(schema.threads).where(eq(schema.threads.id, id)).get();
    if (!row?.app || row.owner !== owner) return false;
    this.db.update(schema.threads).set({ sharedOrgId: null, app: { ...row.app, archived: true, monitoring: false } }).where(eq(schema.threads.id, id)).run();
    return true;
  }

  private async ownedConversation(owner: string, id: string) {
    const row = this.db.select().from(schema.threads).where(eq(schema.threads.id, id)).get();
    if (!row || row.owner !== owner) return null;
    return this.openConversation(row.conversation);
  }

  private async openConversation(conversation: number) {
    const { harness } = await this.getRuntime();
    harness.resume();
    return harness.conversation(conversation as ConversationId, BACKGROUND_CONTEXT);
  }

  async readThread(subject: string, id: string, orgId?: string) {
    const threads = schema.threads;
    const visible = () => this.db.select({ owner: threads.owner, conversation: threads.conversation })
      .from(threads).where(and(eq(threads.id, id), this.visibleThreads(subject, orgId))).get();
    const row = visible();
    if (!row) return null;
    const conversation = await this.openConversation(row.conversation);
    if (!conversation) return null;
    return threadStream(conversation, row.owner === subject ? undefined : () => !!visible());
  }

  async stopThread(owner: string, id: string) {
    const conversation = await this.ownedConversation(owner, id);
    if (!conversation) return false;
    await conversation.abort(BACKGROUND_CONTEXT);
    return true;
  }

  async promptThread(owner: string, id: string | undefined, prompt: string, canDeploy: boolean, sharedOrgId?: string) {
    const { harness, modelRef } = await this.getRuntime();
    const agent = {
      model: modelRef, instructions: appInstructions, maxTurns: 12,
      tools: this.appTools.filter((tool) => canDeploy || (tool.name !== "deploy_app" && tool.name !== "sync_repository")),
    };
    const conversation = id ? await this.ownedConversation(owner, id) :
      await harness.createConversation({ ownership: { kind: "ownerless" }, agent }, BACKGROUND_CONTEXT);
    if (!conversation) return null;
    const appId = id ?? crypto.randomUUID();
    if (id) {
      // Returning to an archived app via its link and messaging it restores the sidebar entry.
      const row = this.db.select().from(schema.threads).where(eq(schema.threads.id, id)).get();
      if (row?.parentId) return null;
      await conversation.configure(agent, BACKGROUND_CONTEXT);
      if (row?.app?.archived) {
        this.db.update(schema.threads).set({ app: { ...row.app, archived: false } }).where(eq(schema.threads.id, id)).run();
      }
    } else {
      // Tools resolve the app by conversation, including during the very first turn.
      this.db.insert(schema.threads).values({
        id: appId, owner, sharedOrgId, conversation: conversation.id, title: "New app", app: {}, updatedAt: Date.now(),
      }).run();
    }
    try {
      const submission = await conversation.submit({ type: "input", content: prompt, whenBusy: "reject" }, BACKGROUND_CONTEXT);
      this.ctx.waitUntil(submission.wait(BACKGROUND_CONTEXT));
    } catch (error) {
      if (!id) this.db.delete(schema.threads).where(eq(schema.threads.id, appId)).run();
      throw error;
    }
    if (id) this.db.update(schema.threads).set({ updatedAt: Date.now() }).where(eq(schema.threads.id, id)).run();
    return { id: appId };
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
    this.events.publish("rollout.status", `${report.service} ${report.candidateVersion} in ${report.regionId} — ${report.status}`);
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

    if (existing.status !== input.status || existing.connectedNodes !== input.connectedNodes) {
      this.events.publish("region.status", `${input.regionId} is ${input.status} with ${input.connectedNodes} workers`);
    }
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
