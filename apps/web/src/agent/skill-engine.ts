import type { SkillDocument } from "@h8s/protocol";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { DurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import type { Env } from "../env";

export interface LogAnalysisResult {
  healthy: boolean;
  baselineRequests: number;
  baselineErrors: number;
  candidateRequests: number;
  candidateErrors: number;
  anomalies: string[];
  diagnosis: string;
  usedLlm: boolean;
}

export interface CanaryStagesFromSkill {
  stages: Array<{ phase: string; baselineWeight: number; candidateWeight: number; soakSeconds: number }>;
  errorThresholdPct: number;
}

/**
 * Ensures Pi Durable's crash-safe SQLite session tables (`pi_*`) are initialized alongside
 * Drizzle's `h8s_*` tables in the same SQLite Durable Object.
 */
export async function ensurePiDurableStorage(storage: DurableObjectStorage) {
  return openDurableObjectSqliteStorage(storage as unknown as DurableObjectSqliteStorage, {
    prefix: "pi_",
  });
}

/**
 * Parses stage weights & soak intervals directly from the Markdown skill so editing
 * `skills/regional/canary-rollout/SKILL.md` immediately changes rollout behavior even in
 * deterministic / zero-token local simulation mode.
 */
export function parseCanarySkillParameters(skill: SkillDocument): CanaryStagesFromSkill {
  const stages: CanaryStagesFromSkill["stages"] = [];
  const lineRegex = /-\s+\*\*Stage\s+\d+\s+\(`([^`]+)`\)\*\*:\s+`(\d+)%`\s+baseline,\s+`(\d+)%`\s+candidate(?:\s+—\s+soak\s+`(\d+)s`)?/g;
  for (const match of skill.markdown.matchAll(lineRegex)) {
    stages.push({
      phase: match[1],
      baselineWeight: Number(match[2]),
      candidateWeight: Number(match[3]),
      soakSeconds: match[4] ? Number(match[4]) : 0,
    });
  }

  const thresholdMatch = skill.markdown.match(/>\s*(\d+(?:\.\d+)?)%/);
  const errorThresholdPct = thresholdMatch ? Number(thresholdMatch[1]) : 2;

  if (stages.length === 0) {
    return {
      stages: [
        { phase: "canary-10", baselineWeight: 90, candidateWeight: 10, soakSeconds: 20 },
        { phase: "canary-50", baselineWeight: 50, candidateWeight: 50, soakSeconds: 20 },
        { phase: "promoted", baselineWeight: 0, candidateWeight: 100, soakSeconds: 0 },
      ],
      errorThresholdPct,
    };
  }

  return { stages, errorThresholdPct };
}

const ANOMALY_PATTERN = /\b(ERROR|FATAL|PANIC|DEADLOCK|OOM|ECONNREFUSED|50[0-9]|exception|traceback)\b/i;

function summarizeLogStats(lines: string[]) {
  let requests = 0;
  let errors = 0;
  const anomalies: string[] = [];

  for (const line of lines) {
    if (/\bHTTP\b|\bstatus=\d{3}\b|\bGET\b|\bPOST\b/i.test(line)) {
      requests += 1;
    }
    if (/\bstatus=5\d\d\b|\s5\d\d\s/.test(line) || ANOMALY_PATTERN.test(line)) {
      errors += 1;
      if (anomalies.length < 8) {
        anomalies.push(line.trim());
      }
    }
  }

  return { requests, errors, anomalies };
}

/**
 * Evaluates baseline vs. candidate logs according to the regional canary Markdown skill.
 * When an LLM API key is configured (Anthropic / OpenAI / Gemini), delegates semantic log
 * judgment to the LLM with the full `SKILL.md` as its operator instructions; otherwise runs
 * deterministic rule evaluation derived from the Markdown skill for offline Rewind testing.
 */
export async function evaluateCanaryLogsWithSkill(params: {
  env: Env;
  skill: SkillDocument;
  service: string;
  baselineVersion: string | null;
  candidateVersion: string;
  phase: string;
  baselineLogs: string[];
  candidateLogs: string[];
}): Promise<LogAnalysisResult> {
  const baseline = summarizeLogStats(params.baselineLogs);
  const candidate = summarizeLogStats(params.candidateLogs);
  const { errorThresholdPct } = parseCanarySkillParameters(params.skill);

  const llmDecision = await tryLlmLogJudgment(params);
  if (llmDecision) {
    return {
      healthy: llmDecision.healthy,
      baselineRequests: baseline.requests,
      baselineErrors: baseline.errors,
      candidateRequests: candidate.requests,
      candidateErrors: candidate.errors,
      anomalies: llmDecision.evidence.length > 0 ? llmDecision.evidence : candidate.anomalies,
      diagnosis: llmDecision.diagnosis,
      usedLlm: true,
    };
  }

  const candidateErrorRate =
    candidate.requests > 0 ? (candidate.errors / candidate.requests) * 100 : candidate.errors > 0 ? 100 : 0;
  const baselineErrorRate =
    baseline.requests > 0 ? (baseline.errors / baseline.requests) * 100 : 0;

  const hasSevereLogLine = candidate.anomalies.some((l) =>
    /\b(PANIC|FATAL|DEADLOCK|OOM|ERROR)\b/i.test(l),
  );
  const exceededErrorRate =
    candidate.errors > 0 &&
    (candidateErrorRate > errorThresholdPct ||
      (baselineErrorRate > 0 && candidateErrorRate > baselineErrorRate * 2));

  if (hasSevereLogLine || exceededErrorRate) {
    const sample = candidate.anomalies.slice(0, 3).join(" | ");
    return {
      healthy: false,
      baselineRequests: baseline.requests,
      baselineErrors: baseline.errors,
      candidateRequests: candidate.requests,
      candidateErrors: candidate.errors,
      anomalies: candidate.anomalies,
      diagnosis: `Canary ${params.service}@${params.candidateVersion} failed ${params.phase} soak (${candidate.errors}/${candidate.requests} errors, ${candidateErrorRate.toFixed(1)}% > ${errorThresholdPct}% threshold). Evidence: ${sample}`,
      usedLlm: false,
    };
  }

  return {
    healthy: true,
    baselineRequests: baseline.requests,
    baselineErrors: baseline.errors,
    candidateRequests: candidate.requests,
    candidateErrors: candidate.errors,
    anomalies: [],
    diagnosis: `Canary ${params.service}@${params.candidateVersion} passed ${params.phase} soak (${candidate.errors}/${candidate.requests} errors vs baseline ${baseline.errors}/${baseline.requests}).`,
    usedLlm: false,
  };
}

async function tryLlmLogJudgment(params: {
  env: Env;
  skill: SkillDocument;
  service: string;
  baselineVersion: string | null;
  candidateVersion: string;
  phase: string;
  baselineLogs: string[];
  candidateLogs: string[];
}): Promise<{ healthy: boolean; diagnosis: string; evidence: string[] } | null> {
  const apiKey = params.env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) return null;

  const prompt = [
    `You are executing the following Markdown operator skill:\n\n${params.skill.markdown}`,
    `\nEvaluate canary stage "${params.phase}" for service "${params.service}".`,
    `Baseline version: ${params.baselineVersion ?? "none"}`,
    `Candidate version: ${params.candidateVersion}`,
    `\nBaseline logs (tail):\n${params.baselineLogs.slice(-40).join("\n") || "(empty)"}`,
    `\nCandidate logs (tail):\n${params.candidateLogs.slice(-40).join("\n") || "(empty)"}`,
    `\nRespond ONLY with JSON: {"healthy": boolean, "diagnosis": string, "evidence": string[]}`,
  ].join("\n");

  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: params.env.H8S_LLM_MODEL || "claude-sonnet-4-5",
        max_tokens: 512,
        messages: [{ role: "user", content: prompt }],
      }),
    });

    if (!res.ok) return null;
    const data = (await res.json()) as {
      content?: Array<{ type: string; text?: string }>;
    };
    const text = data.content?.find((c) => c.type === "text")?.text ?? "";
    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]) as {
      healthy?: unknown;
      diagnosis?: unknown;
      evidence?: unknown;
    };
    if (typeof parsed.healthy !== "boolean" || typeof parsed.diagnosis !== "string") {
      return null;
    }
    return {
      healthy: parsed.healthy,
      diagnosis: parsed.diagnosis,
      evidence: Array.isArray(parsed.evidence)
        ? parsed.evidence.filter((v): v is string => typeof v === "string")
        : [],
    };
  } catch {
    return null;
  }
}
