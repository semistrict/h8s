import {
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  type AssistantMessage,
  type FauxContentBlock,
  type FauxResponseFactory,
  type Message,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";

function toolTurn(calls: FauxContentBlock[]): AssistantMessage {
  return fauxAssistantMessage(calls, { stopReason: "toolUse" });
}

function textOfMessage(msg: Message): string {
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .map((block) => {
      if (block.type === "text") return block.text;
      if (block.type === "toolCall") return `[toolCall:${block.name}]`;
      return "";
    })
    .join("\n");
}

function lastUserTurnMessages(messages: readonly Message[]): {
  userText: string;
  toolResults: Array<{ name: string; text: string }>;
} {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }
  const userText = lastUserIdx >= 0 ? textOfMessage(messages[lastUserIdx]) : "";
  const toolResults: Array<{ name: string; text: string }> = [];
  for (let i = lastUserIdx + 1; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === "toolResult") {
      const tr = m as ToolResultMessage;
      toolResults.push({ name: tr.toolName, text: textOfMessage(tr) });
    }
  }
  return { userText, toolResults };
}

function parseJsonSafe<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

/**
 * Deterministic Pi AI `faux` response factory used ONLY when no real LLM API key is configured.
 * Emits genuine multi-turn Pi Durable `toolCall` sequences so the exact same `Harness`, `defineTool`,
 * Workers RPC, and SQLite checkpointing stack executes in zero-token Rewind HVF tests.
 */
export function createDeterministicFauxResponder(scope: "global" | "regional"): FauxResponseFactory {
  return (ctx): AssistantMessage => {
    const { userText, toolResults } = lastUserTurnMessages(ctx.messages);
    const called = new Set(toolResults.map((r) => r.name));
    const resultByName = (name: string) =>
      [...toolResults].reverse().find((r) => r.name === name)?.text ?? "";

    const eventJson = parseJsonSafe<Record<string, unknown>>(userText);
    const eventType = typeof eventJson?.event === "string" ? eventJson.event : "prompt";

    if (scope === "global") {
      return handleGlobalTurn(eventType, eventJson, userText, called, resultByName);
    }
    return handleRegionalTurn(eventType, eventJson, userText, called, resultByName);
  };
}

function handleGlobalTurn(
  eventType: string,
  payload: Record<string, unknown> | null,
  rawPrompt: string,
  called: Set<string>,
  resultByName: (name: string) => string,
): AssistantMessage {
  if (eventType === "global_deploy_requested" && payload) {
    if (!called.has("load_skill")) {
      return toolTurn([
        fauxToolCall("load_skill", { scope: "global", name: "multi-region-rollout" }),
        fauxToolCall("list_regions", {}),
      ]);
    }
    const regions = parseJsonSafe<Array<{ regionId: string; status: string; activeVersion: string | null }>>(
      resultByName("list_regions"),
    ) ?? [];
    const req = (payload.request ?? {}) as Record<string, unknown>;
    const intentVersion = Number(payload.intentVersion ?? 1);
    const rolloutId = String(payload.rolloutId ?? `rollout-${intentVersion}`);
    const requestedTargets = Array.isArray(req.targetRegions) ? (req.targetRegions as string[]) : [];
    const targetRegions =
      requestedTargets.length > 0
        ? requestedTargets
        : regions.filter((r) => r.status !== "offline").map((r) => r.regionId);
    const canaryRegion =
      typeof req.canaryRegion === "string" && targetRegions.includes(req.canaryRegion)
        ? req.canaryRegion
        : targetRegions[0];
    const strategy = String(req.strategy ?? "canary");
    const baselineVersion = regions.find((r) => r.activeVersion)?.activeVersion ?? null;

    if (!called.has("save_rollout")) {
      const regionStatuses: Record<string, { status: string; phase: string; diagnosis: string }> = {};
      for (const r of targetRegions) {
        regionStatuses[r] = {
          status: r === canaryRegion || strategy === "direct" ? "dispatched" : "pending_wave",
          phase: r === canaryRegion ? "wave-0" : "queued",
          diagnosis: "",
        };
      }
      const waveRegions = strategy === "canary" ? [canaryRegion] : targetRegions;
      const calls = [
        fauxToolCall("save_rollout", {
          id: rolloutId,
          intentVersion,
          service: String(req.service ?? "api"),
          baselineVersion,
          candidateVersion: String(req.version ?? "v1"),
          command: String(req.command ?? "/app/demo-app"),
          args: Array.isArray(req.args) ? req.args : [],
          env: (req.env as Record<string, string>) ?? {},
          port: Number(req.port ?? 8081),
          strategy,
          phase: strategy === "canary" ? "wave-0" : "wave-all",
          status: "in_progress",
          canaryRegion,
          targetRegions,
          regionStatuses,
          diagnosis: `Dispatched ${req.service}@${req.version} (${strategy}) to ${waveRegions.join(", ")}`,
          prompt: typeof req.prompt === "string" ? req.prompt : null,
        }),
        fauxToolCall("record_audit", {
          regionId: canaryRegion,
          skillName: "multi-region-rollout",
          action: "rollout.started",
          detail: `Intent v${intentVersion}: ${req.service}@${req.version} (${strategy}) -> ${waveRegions.join(", ")}`,
        }),
        ...waveRegions.map((regionId) =>
          fauxToolCall("tell_region", {
            regionId,
            message: JSON.stringify({
              event: "regional_rollout_requested",
              directive: {
                intentVersion,
                rolloutId,
                service: String(req.service ?? "api"),
                baselineVersion,
                candidateVersion: String(req.version ?? "v1"),
                command: String(req.command ?? "/app/demo-app"),
                args: Array.isArray(req.args) ? req.args : [],
                env: (req.env as Record<string, string>) ?? {},
                port: Number(req.port ?? 8081),
                strategy,
                soakSeconds: 20,
                prompt: typeof req.prompt === "string" ? req.prompt : undefined,
              },
            }),
          }),
        ),
      ];
      return toolTurn(calls);
    }

    return fauxAssistantMessage(
      fauxText(`Dispatched rollout ${rolloutId} (${strategy}) starting in ${canaryRegion}.`),
    );
  }

  if (eventType === "region_rollout_reported" && payload) {
    if (!called.has("get_rollout")) {
      const report = (payload.report ?? {}) as Record<string, unknown>;
      return toolTurn([
        fauxToolCall("load_skill", { scope: "global", name: "multi-region-rollout" }),
        fauxToolCall("get_rollout", { rolloutId: String(report.rolloutId ?? "") }),
      ]);
    }
    const rollout = parseJsonSafe<Record<string, unknown>>(resultByName("get_rollout"));
    const report = (payload.report ?? {}) as Record<string, unknown>;
    if (!rollout || Number(rollout.intentVersion) !== Number(report.intentVersion)) {
      return fauxAssistantMessage(fauxText("Ignored stale regional rollout report."));
    }

    if (!called.has("save_rollout")) {
      const regionId = String(report.regionId);
      const repStatus = String(report.status);
      const repPhase = String(report.phase);
      const repDiag = String(report.diagnosis ?? "");
      const targetRegions = (rollout.targetRegions as string[]) ?? [];
      const statuses = {
        ...((rollout.regionStatuses as Record<string, { status: string; phase: string; diagnosis: string }>) ?? {}),
      };
      statuses[regionId] = { status: repStatus, phase: repPhase, diagnosis: repDiag };

      if (repStatus === "rolled_back" || repStatus === "failed") {
        for (const r of targetRegions) {
          if (statuses[r]?.status === "pending_wave") {
            statuses[r] = {
              status: "halted_untouched",
              phase: "halted",
              diagnosis: `Spared because ${regionId} rolled back ${report.service}@${report.candidateVersion}`,
            };
          }
        }
        const diagnosis = `Global rollout HALTED: ${regionId} ${repStatus}. ${repDiag}`;
        return toolTurn([
          fauxToolCall("save_rollout", {
            id: String(rollout.id),
            status: "halted",
            phase: "halted",
            regionStatuses: statuses,
            diagnosis,
          }),
          fauxToolCall("record_audit", {
            regionId,
            skillName: "multi-region-rollout",
            action: "rollout.halted",
            detail: diagnosis,
          }),
        ]);
      }

      if (repStatus === "promoted") {
        const pending = targetRegions.filter((r) => statuses[r]?.status === "pending_wave");
        if (pending.length > 0 && rollout.phase === "wave-0") {
          for (const r of pending) {
            statuses[r] = { status: "dispatched", phase: "wave-1", diagnosis: "Dispatched after Wave 0 passed" };
          }
          return toolTurn([
            fauxToolCall("set_region_active_version", {
              regionId,
              version: String(report.candidateVersion),
            }),
            fauxToolCall("save_rollout", {
              id: String(rollout.id),
              status: "in_progress",
              phase: "wave-1",
              regionStatuses: statuses,
              diagnosis: `Wave 0 (${regionId}) promoted; dispatching Wave 1 (${pending.join(", ")})`,
            }),
            fauxToolCall("record_audit", {
              regionId,
              skillName: "multi-region-rollout",
              action: "rollout.wave1",
              detail: `Wave 0 (${regionId}) promoted -> dispatching Wave 1 (${pending.join(", ")})`,
            }),
            ...pending.map((nextRegion) =>
              fauxToolCall("tell_region", {
                regionId: nextRegion,
                message: JSON.stringify({
                  event: "regional_rollout_requested",
                  directive: {
                    intentVersion: Number(rollout.intentVersion),
                    rolloutId: String(rollout.id),
                    service: String(rollout.service),
                    baselineVersion: rollout.baselineVersion ?? null,
                    candidateVersion: String(rollout.candidateVersion),
                    command: String(rollout.command),
                    args: rollout.args ?? [],
                    env: rollout.env ?? {},
                    port: Number(rollout.port),
                    strategy: String(rollout.strategy),
                    soakSeconds: 20,
                  },
                }),
              }),
            ),
          ]);
        }

        const allPromoted = targetRegions.every((r) => statuses[r]?.status === "promoted");
        return toolTurn([
          fauxToolCall("set_region_active_version", {
            regionId,
            version: String(report.candidateVersion),
          }),
          fauxToolCall("save_rollout", {
            id: String(rollout.id),
            status: allPromoted ? "completed" : "in_progress",
            phase: allPromoted ? "completed" : String(rollout.phase),
            regionStatuses: statuses,
            diagnosis: allPromoted
              ? `All ${targetRegions.length} regions promoted to ${rollout.service}@${rollout.candidateVersion}`
              : String(rollout.diagnosis ?? ""),
          }),
        ]);
      }

      return toolTurn([
        fauxToolCall("save_rollout", {
          id: String(rollout.id),
          regionStatuses: statuses,
        }),
      ]);
    }

    return fauxAssistantMessage(fauxText("Processed regional rollout report."));
  }

  if (eventType === "region_health_degraded" && payload) {
    if (!called.has("list_regions")) {
      return toolTurn([
        fauxToolCall("load_skill", { scope: "global", name: "multi-cloud-failover" }),
        fauxToolCall("list_regions", {}),
      ]);
    }
    const impaired = String(payload.regionId ?? "");
    const regions = parseJsonSafe<Array<{ regionId: string; status: string; connectedNodes: number }>>(
      resultByName("list_regions"),
    ) ?? [];
    const survivors = regions.filter(
      (r) => r.regionId !== impaired && r.connectedNodes > 0 && r.status === "healthy",
    );

    if (survivors.length > 0 && !called.has("set_region_weights")) {
      const perSurvivor = Math.floor(100 / survivors.length);
      const weights: Record<string, number> = { [impaired]: 0 };
      for (const s of survivors) weights[s.regionId] = perSurvivor;
      return toolTurn([
        fauxToolCall("set_region_weights", { weights, clearRoutesForRegion: impaired }),
        fauxToolCall("record_audit", {
          regionId: impaired,
          skillName: "multi-cloud-failover",
          action: "failover.shifted",
          detail: `Region ${impaired} dropped to 0 healthy nodes; shifted 100% traffic to ${survivors.map((s) => s.regionId).join(", ")}`,
        }),
      ]);
    }

    return fauxAssistantMessage(fauxText(`Evaluated regional failover for ${impaired}.`));
  }

  if (/\b(skill[s]?|canary|failover|rollout|crashloop)\b/i.test(rawPrompt)) {
    if (!called.has("list_skills")) return toolTurn([fauxToolCall("list_skills", {})]);
    const skills = parseJsonSafe<Array<{ scope: string; name: string; description: string }>>(resultByName("list_skills"));
    if (!Array.isArray(skills)) return fauxAssistantMessage(fauxText("I couldn't read the skills repository."));
    const query = rawPrompt.toLowerCase().replace(/\s+/g, "-");
    const match = skills.find((s) => query.includes(s.name)) ??
      skills.find((s) => s.name.split("-").some((word) => word.length >= 5 && query.includes(word)));
    if (match) {
      if (!called.has("load_skill")) return toolTurn([fauxToolCall("load_skill", { scope: match.scope, name: match.name })]);
      const skill = parseJsonSafe<{ markdown: string }>(resultByName("load_skill"));
      return fauxAssistantMessage(fauxText(skill?.markdown?.replace(/^---[\s\S]+?\n---\s*/, "") || "I couldn't load that skill."));
    }
    return fauxAssistantMessage(fauxText(`There are **${skills.length} operator skills** in Git.\n\n` +
      skills.map((s) => `- **${s.name}** — ${s.description}`).join("\n")));
  }
  if (/\b(region[s]?|cluster|nodes?|health|status|traffic)\b/i.test(rawPrompt)) {
    if (!called.has("list_regions")) return toolTurn([fauxToolCall("list_regions", {})]);
    const regions = parseJsonSafe<Array<{ regionId: string; status: string; connectedNodes: number }>>(resultByName("list_regions"));
    if (!Array.isArray(regions)) return fauxAssistantMessage(fauxText("I couldn't read the region list."));
    return fauxAssistantMessage(fauxText(regions.length ?
      regions.map((r) => `- **${r.regionId}** — ${r.status}, ${r.connectedNodes} connected nodes`).join("\n") :
      "No regions are registered yet. The simulator can still show you the rollout and failover skills."));
  }
  return fauxAssistantMessage(fauxText("I'm running in simulation mode. I can list regions, show available skills, or walk you through a canary rollout. A live model is required for open-ended requests."));
}

function handleRegionalTurn(
  eventType: string,
  payload: Record<string, unknown> | null,
  rawPrompt: string,
  called: Set<string>,
  resultByName: (name: string) => string,
): AssistantMessage {
  if (eventType === "regional_rollout_requested" && payload) {
    if (!called.has("list_nodes")) {
      return toolTurn([
        fauxToolCall("load_skill", { scope: "regional", name: "canary-rollout" }),
        fauxToolCall("list_nodes", {}),
      ]);
    }

    const d = (payload.directive ?? {}) as Record<string, unknown>;
    const nodes = parseJsonSafe<
      Array<{
        nodeId: string;
        regionId: string;
        ip: string;
        role: string;
        status: string;
        workloads: Array<{ id: string; service: string; version: string; port: number; status: string }>;
      }>
    >(resultByName("list_nodes")) ?? [];

    const workers = nodes.filter((n) => n.role === "worker" && n.status === "online");
    const service = String(d.service ?? "api");
    const candidateVersion = String(d.candidateVersion ?? "v1");
    const strategy = String(d.strategy ?? "canary");
    const port = Number(d.port ?? 8081);
    const rolloutId = String(d.rolloutId);
    const intentVersion = Number(d.intentVersion ?? 1);

    if (workers.length === 0) {
      if (!called.has("report_to_global")) {
        return toolTurn([
          fauxToolCall("report_to_global", {
            intentVersion,
            rolloutId,
            service,
            candidateVersion,
            status: "failed",
            phase: "failed",
            diagnosis: "No healthy worker nodes online in region.",
            evidence: [],
          }),
        ]);
      }
      return fauxAssistantMessage(fauxText("Failed rollout: no healthy worker nodes."));
    }

    let baselineNode: (typeof workers)[number] | undefined;
    let baselineWorkload: (typeof workers)[number]["workloads"][number] | undefined;
    for (const w of workers) {
      const found = w.workloads.find(
        (wl) => wl.service === service && wl.status === "running" && wl.version !== candidateVersion,
      );
      if (found) {
        baselineNode = w;
        baselineWorkload = found;
        break;
      }
    }

    const candidateNode = workers.find((n) => n.nodeId !== baselineNode?.nodeId) ?? workers[0];
    const candidatePort =
      baselineNode && candidateNode.nodeId === baselineNode.nodeId && baselineWorkload?.port === port
        ? port + 1
        : port;
    const isDirect = strategy === "direct" || !baselineNode || !baselineWorkload;
    const regionId = candidateNode.regionId;

    if (!called.has("send_node_command")) {
      const targets = [];
      if (!isDirect && baselineNode && baselineWorkload) {
        targets.push({
          id: `${regionId}:${service}:${baselineWorkload.version}`,
          service,
          version: baselineWorkload.version,
          regionId,
          nodeId: baselineNode.nodeId,
          address: `http://${baselineNode.ip}:${baselineWorkload.port}`,
          weight: 90,
        });
      }
      targets.push({
        id: `${regionId}:${service}:${candidateVersion}`,
        service,
        version: candidateVersion,
        regionId,
        nodeId: candidateNode.nodeId,
        address: `http://${candidateNode.ip}:${candidatePort}`,
        weight: isDirect ? 100 : 10,
      });

      const phase = isDirect ? "promoted" : "canary-10";
      const status = isDirect ? "promoted" : "soaking";
      const calls = [
        fauxToolCall("send_node_command", {
          nodeId: candidateNode.nodeId,
          command: {
            type: "start_workload",
            requestId: `start-${rolloutId}-${candidateVersion}`,
            spec: {
              id: `${service}@${candidateVersion}`,
              service,
              version: candidateVersion,
              command: String(d.command ?? "/app/demo-app"),
              args: Array.isArray(d.args) ? d.args : [],
              env: {
                ...((d.env as Record<string, string>) ?? {}),
                PORT: String(candidatePort),
                APP_VERSION: candidateVersion,
              },
              port: candidatePort,
            },
          },
        }),
        fauxToolCall("set_routes", { service, targets }),
        fauxToolCall("save_rollout", {
          id: rolloutId,
          intentVersion,
          service,
          baselineVersion: baselineWorkload?.version ?? null,
          candidateVersion,
          command: String(d.command ?? "/app/demo-app"),
          args: Array.isArray(d.args) ? d.args : [],
          env: (d.env as Record<string, string>) ?? {},
          port,
          strategy,
          phase,
          status,
          candidateNode: candidateNode.nodeId,
          candidatePort,
          soakSeconds: Number(d.soakSeconds ?? 20),
          diagnosis: isDirect
            ? `Direct deploy of ${service}@${candidateVersion} on ${candidateNode.nodeId}:${candidatePort}`
            : `Started ${phase} (90%/10%) on ${candidateNode.nodeId}:${candidatePort}`,
        }),
        fauxToolCall("record_audit", {
          skillName: "canary-rollout",
          action: `rollout.${phase}`,
          detail: `Scheduled ${service}@${candidateVersion} on ${candidateNode.nodeId}:${candidatePort}`,
        }),
        fauxToolCall("report_to_global", {
          intentVersion,
          rolloutId,
          service,
          candidateVersion,
          status,
          phase,
          diagnosis: isDirect
            ? `Deployed ${service}@${candidateVersion} directly`
            : `Soaking ${phase} on ${candidateNode.nodeId}:${candidatePort}`,
          evidence: [],
        }),
      ];

      if (!isDirect) {
        calls.push(
          fauxToolCall("schedule_wakeup", {
            reason: "alarm:canary_soak",
            delaySec: Number(d.soakSeconds ?? 20),
            payload: { rolloutId },
          }),
        );
      }

      return toolTurn(calls);
    }

    return fauxAssistantMessage(fauxText(`Regional rollout ${rolloutId} initialized.`));
  }

  if (eventType === "alarm:canary_soak" && payload) {
    const rolloutId = String(payload.rolloutId ?? "");
    if (!called.has("get_rollout")) {
      return toolTurn([
        fauxToolCall("load_skill", { scope: "regional", name: "canary-rollout" }),
        fauxToolCall("get_rollout", { rolloutId }),
        fauxToolCall("list_nodes", {}),
      ]);
    }

    const rollout = parseJsonSafe<Record<string, unknown>>(resultByName("get_rollout"));
    if (!rollout || rollout.status === "promoted" || rollout.status === "rolled_back") {
      return fauxAssistantMessage(fauxText("Canary rollout already terminal."));
    }

    const nodes = parseJsonSafe<
      Array<{
        nodeId: string;
        regionId: string;
        ip: string;
        role: string;
        status: string;
        workloads: Array<{ id: string; service: string; version: string; port: number; status: string }>;
      }>
    >(resultByName("list_nodes")) ?? [];

    const service = String(rollout.service);
    const baselineVersion = rollout.baselineVersion ? String(rollout.baselineVersion) : null;
    const candidateVersion = String(rollout.candidateVersion);
    const baselineLogs = Array.isArray(payload.baselineLogs) ? (payload.baselineLogs as string[]) : [];
    const candidateLogs = Array.isArray(payload.candidateLogs) ? (payload.candidateLogs as string[]) : [];

    const badLines = candidateLogs.filter((l) => /\b(ERROR|FATAL|PANIC|DEADLOCK|OOM|status=5\d\d)\b/i.test(l));
    const unhealthy = badLines.length > 0;

    const baselineNode = nodes.find((n) =>
      n.workloads.some((w) => w.service === service && w.version === baselineVersion),
    );
    const baselineWl = baselineNode?.workloads.find(
      (w) => w.service === service && w.version === baselineVersion,
    );
    const candidateNode = nodes.find((n) => n.nodeId === String(rollout.candidateNode));

    if (!called.has("report_to_global")) {
      if (unhealthy) {
        const diagnosis = `Canary ${service}@${candidateVersion} failed ${rollout.phase} soak (${badLines.length} errors). Evidence: ${badLines.slice(0, 2).join(" | ")}`;
        const calls = [];
        if (baselineNode && baselineWl) {
          calls.push(
            fauxToolCall("set_routes", {
              service,
              targets: [
                {
                  id: `${baselineNode.regionId}:${service}:${baselineWl.version}`,
                  service,
                  version: baselineWl.version,
                  regionId: baselineNode.regionId,
                  nodeId: baselineNode.nodeId,
                  address: `http://${baselineNode.ip}:${baselineWl.port}`,
                  weight: 100,
                },
              ],
            }),
          );
        }
        if (rollout.candidateNode) {
          calls.push(
            fauxToolCall("send_node_command", {
              nodeId: String(rollout.candidateNode),
              command: {
                type: "stop_workload",
                requestId: `stop-${rolloutId}-${candidateVersion}`,
                workloadId: `${service}@${candidateVersion}`,
              },
            }),
          );
        }
        calls.push(
          fauxToolCall("save_rollout", {
            id: rolloutId,
            phase: "rolled_back",
            status: "rolled_back",
            diagnosis,
          }),
          fauxToolCall("record_audit", {
            skillName: "canary-rollout",
            action: "rollout.rolled_back",
            detail: diagnosis,
          }),
          fauxToolCall("report_to_global", {
            intentVersion: Number(rollout.intentVersion),
            rolloutId,
            service,
            candidateVersion,
            status: "rolled_back",
            phase: "rolled_back",
            diagnosis,
            evidence: badLines.slice(0, 5),
          }),
        );
        return toolTurn(calls);
      }

      // Healthy -> advance canary-10 -> canary-50 -> promoted.
      const nextPhase = rollout.phase === "canary-10" ? "canary-50" : "promoted";
      const promoted = nextPhase === "promoted";
      const nextTargets = [];
      if (!promoted && baselineNode && baselineWl) {
        nextTargets.push({
          id: `${baselineNode.regionId}:${service}:${baselineWl.version}`,
          service,
          version: baselineWl.version,
          regionId: baselineNode.regionId,
          nodeId: baselineNode.nodeId,
          address: `http://${baselineNode.ip}:${baselineWl.port}`,
          weight: 50,
        });
      }
      if (candidateNode) {
        nextTargets.push({
          id: `${candidateNode.regionId}:${service}:${candidateVersion}`,
          service,
          version: candidateVersion,
          regionId: candidateNode.regionId,
          nodeId: candidateNode.nodeId,
          address: `http://${candidateNode.ip}:${Number(rollout.candidatePort ?? 8081)}`,
          weight: promoted ? 100 : 50,
        });
      }

      const diagnosis = `Canary ${service}@${candidateVersion} healthy (${candidateLogs.length} candidate / ${baselineLogs.length} baseline log lines); advancing to ${nextPhase}.`;
      const calls = [
        fauxToolCall("set_routes", { service, targets: nextTargets }),
        fauxToolCall("save_rollout", {
          id: rolloutId,
          phase: nextPhase,
          status: promoted ? "promoted" : "soaking",
          diagnosis,
        }),
        fauxToolCall("record_audit", {
          skillName: "canary-rollout",
          action: `rollout.${nextPhase}`,
          detail: diagnosis,
        }),
        fauxToolCall("report_to_global", {
          intentVersion: Number(rollout.intentVersion),
          rolloutId,
          service,
          candidateVersion,
          status: promoted ? "promoted" : "soaking",
          phase: nextPhase,
          diagnosis,
          evidence: [],
        }),
      ];
      if (promoted && baselineNode && baselineWl) {
        calls.push(
          fauxToolCall("send_node_command", {
            nodeId: baselineNode.nodeId,
            command: {
              type: "stop_workload",
              requestId: `stop-${rolloutId}-${baselineWl.version}`,
              workloadId: baselineWl.id,
            },
          }),
        );
      }
      return toolTurn(calls);
    }

    return fauxAssistantMessage(fauxText(`Completed canary soak evaluation for ${rolloutId}.`));
  }

  return fauxAssistantMessage(fauxText(`RegionAgent acknowledged: ${rawPrompt.slice(0, 120)}`));
}
