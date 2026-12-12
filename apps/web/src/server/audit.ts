import { audit, type AuditEvent } from "../audit";
import type { Env } from "../env";
import type { AuthUser } from "../lib/bouncer";

export type RequestAudit = Pick<AuditEvent, "action" | "appId" | "orgId" | "provider" | "actor">;

// Use fixed route labels. OAuth query strings, messages, URLs and request
// bodies may all contain sensitive material.
function describe(request: Request): RequestAudit {
  const { pathname, searchParams } = new URL(request.url);
  const event: RequestAudit = { action: "page", actor: "anonymous" };
  if (pathname === "/api/threads") {
    const id = searchParams.get("id");
    event.action = request.method === "GET" ? (id ? "thread.read" : "thread.list") : "thread.update";
    if (id && /^[a-f0-9-]{36}$/i.test(id)) event.appId = id;
  } else if (pathname.startsWith("/api/connections")) {
    const match = /^\/api\/connections\/(github|google|cloudflare)\/(start|callback|disconnect|list)$/.exec(pathname);
    event.provider = match?.[1];
    event.action = "connection." + (match?.[2] ?? "status");
  } else if (pathname.startsWith("/auth/")) {
    event.action = "auth." + (/^\/auth\/(login|logout|callback|session|switch-org)$/.exec(pathname)?.[1] ?? "request");
    event.actor = "bouncer";
  } else if (pathname.startsWith("/api/bridge/")) {
    event.action = "bridge." + (/\/(overview|deploy|regions|events|offline|commands|evaluate|snapshot)$/.exec(pathname)?.[1] ?? "request");
  } else if (pathname.startsWith("/ws/")) event.action = "node.connect";
  else if (pathname === "/api/organizations") event.action = "organization.create";
  else if (pathname === "/api/audit") event.action = "audit.read";
  else if (pathname.startsWith("/_serverFn/")) event.action = "session.read";
  return event;
}

export async function auditRequest(request: Request, env: Env,
  run: (record: RequestAudit, identify: (user: AuthUser) => void) => Promise<Response>) {
  const record = describe(request);
  const start = Date.now();
  let response: Response | undefined;
  try {
    response = await run(record, user => {
      record.actor = user.sub;
      record.orgId = user.orgId;
    });
    return response;
  } finally {
    const status = response?.status ?? 500;
    const failed = status >= 400 || /[?&](connection_error|bouncer_error)=/.test(response?.headers.get("Location") ?? "");
    await audit(env, {
      ...record, durationMs: Date.now() - start, status,
      outcome: status === 401 || status === 403 ? "denied" : failed ? "failed" : "ok",
    });
  }
}

export async function readAudit(request: Request, env: Env, user: AuthUser) {
  if (request.method !== "GET" || !user.appAdmin || !user.canWrite) return new Response(null, { status: 403 });
  const before = Number(new URL(request.url).searchParams.get("before") ?? Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(before) || before < 1) return new Response(null, { status: 400 });
  return Response.json(await env.AUDIT.getByName("default").recent(before), { headers: { "Cache-Control": "no-store" } });
}
