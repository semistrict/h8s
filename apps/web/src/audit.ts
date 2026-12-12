import type { Env } from "./env";

// Only operational metadata belongs here. Never pass a request, tool arguments,
// generated code, a provider response, or an exception to the audit object.
export type AuditContext = {
  actor: string;
  orgId?: string;
  appId?: string;
  agentId?: string;
  regionId?: string;
};

export type AuditEvent = AuditContext & {
  action: string;
  outcome: "started" | "ok" | "failed" | "denied" | "aborted";
  correlation?: string;
  parent?: string;
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  codeHash?: string;
  pathHash?: string;
  status?: number;
  durationMs?: number;
};

export function audit(env: Env, event: AuditEvent) {
  return env.AUDIT.getByName("default").append(event);
}

export async function audited<T>(env: Env, event: AuditContext & { action: string }, run: () => Promise<T>) {
  const start = Date.now();
  const correlation = crypto.randomUUID();
  await audit(env, { ...event, correlation, outcome: "started" });
  let ok = false;
  try {
    const value = await run();
    ok = true;
    return value;
  } finally {
    await audit(env, { ...event, correlation, outcome: ok ? "ok" : "failed", durationMs: Date.now() - start });
  }
}
