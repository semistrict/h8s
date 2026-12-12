import { auditRequest, readAudit, type RequestAudit } from "./server/audit";
export { AuditDO } from "./do/audit";
import { createOrganization } from "./server/organizations";
import { handleConnections } from "./server/connections";
export { ConnectionsDO } from "./do/connections";
import { handleThreads } from "./server/threads";
import type { DeployRequest, NodeEvent, RegionRegistration } from "@h8s/protocol";
import { NodeEventSchema } from "@h8s/protocol";
import handler from "@tanstack/react-start/server-entry";
import type { Env } from "./env";
import { withBouncer, type AuthUser } from "./lib/bouncer";

export { GlobalAgentDO, RegionAgentDO } from "./do";

/**
 * External HTTP/WebSocket edge router for hallucin8s (`h8s`).
 * All internal Worker -> DO and DO <-> DO communication uses typed Workers RPC exclusively.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return auditRequest(request, env, (record, identify) =>
      withBouncer(request, env, user => routeRequest(request, env, user, record), identify));
  },
};

async function routeRequest(request: Request, env: Env, user: AuthUser, record: RequestAudit): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/api/audit") return readAudit(request, env, user);
  if (url.pathname === "/api/connections" || url.pathname.startsWith("/api/connections/")) return handleConnections(request, env, user);
  if (url.pathname === "/api/organizations") return createOrganization(request, env, user);
  if (url.pathname === "/api/threads") return handleThreads(request, env, user, record);

  // Outbound WebSocket upgrade from `h8s-node` daemons across AWS/GCP/bare-metal.
  const wsMatch = url.pathname.match(/^\/ws\/regions\/([^/]+)\/nodes\/([^/]+)$/);
  if (wsMatch) {
    const regionId = decodeURIComponent(wsMatch[1]);
    const nodeId = decodeURIComponent(wsMatch[2]);
    const stub = env.REGION_AGENT.getByName(regionId);
    const forwardUrl = new URL(request.url);
    forwardUrl.searchParams.set("nodeId", nodeId);
    return stub.fetch(new Request(forwardUrl, request));
  }

  // Rewind deterministic bridge & CLI HTTP boundary -> translates straight to Workers RPC.
  if (url.pathname.startsWith("/api/bridge/")) {
    return handleBridgeApi(request, url, env);
  }

  // Everything else -> TanStack Start + React Compiler UI.
  return handler.fetch(request);
}

async function handleBridgeApi(request: Request, url: URL, env: Env): Promise<Response> {
  try {
    const globalStub = env.GLOBAL_AGENT.getByName("default");

    if (request.method === "GET" && url.pathname === "/api/bridge/overview") {
      return Response.json(await globalStub.getClusterOverview());
    }

    if (request.method === "POST" && url.pathname === "/api/bridge/regions") {
      const body = (await request.json()) as RegionRegistration;
      return Response.json(await globalStub.registerRegion(body));
    }

    if (request.method === "POST" && url.pathname === "/api/bridge/deploy") {
      const body = (await request.json()) as DeployRequest;
      return Response.json(await globalStub.deployService(body, "bridge"));
    }

    const regionEventMatch = url.pathname.match(/^\/api\/bridge\/regions\/([^/]+)\/events$/);
    if (request.method === "POST" && regionEventMatch) {
      const regionId = decodeURIComponent(regionEventMatch[1]);
      const event: NodeEvent = NodeEventSchema.parse(await request.json());
      const stub = env.REGION_AGENT.getByName(regionId);
      return Response.json(await stub.handleNodeEvent(event));
    }

    const regionOfflineMatch = url.pathname.match(/^\/api\/bridge\/regions\/([^/]+)\/nodes\/([^/]+)\/offline$/);
    if (request.method === "POST" && regionOfflineMatch) {
      const regionId = decodeURIComponent(regionOfflineMatch[1]);
      const nodeId = decodeURIComponent(regionOfflineMatch[2]);
      const body = (await request.json().catch(() => ({}))) as { reason?: string };
      const stub = env.REGION_AGENT.getByName(regionId);
      await stub.markNodeOffline(nodeId, body.reason ?? "crashed");
      return Response.json({ ok: true });
    }

    const pollMatch = url.pathname.match(/^\/api\/bridge\/regions\/([^/]+)\/nodes\/([^/]+)\/commands$/);
    if (request.method === "GET" && pollMatch) {
      const regionId = decodeURIComponent(pollMatch[1]);
      const nodeId = decodeURIComponent(pollMatch[2]);
      const stub = env.REGION_AGENT.getByName(regionId);
      return Response.json({ commands: await stub.pollPendingCommands(nodeId) });
    }

    const evalMatch = url.pathname.match(/^\/api\/bridge\/regions\/([^/]+)\/rollouts\/([^/]+)\/evaluate$/);
    if (request.method === "POST" && evalMatch) {
      const regionId = decodeURIComponent(evalMatch[1]);
      const rolloutId = decodeURIComponent(evalMatch[2]);
      const body = (await request.json().catch(() => ({}))) as {
        baselineLogs?: string[];
        candidateLogs?: string[];
      };
      const stub = env.REGION_AGENT.getByName(regionId);
      const supplied =
        body.baselineLogs || body.candidateLogs
          ? { baselineLogs: body.baselineLogs ?? [], candidateLogs: body.candidateLogs ?? [] }
          : undefined;
      return Response.json(await stub.evaluateCanarySoak(rolloutId, supplied));
    }

    const snapMatch = url.pathname.match(/^\/api\/bridge\/regions\/([^/]+)\/snapshot$/);
    if (request.method === "GET" && snapMatch) {
      const regionId = decodeURIComponent(snapMatch[1]);
      return Response.json(await globalStub.getRegionSnapshot(regionId));
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  } catch (err) {
    return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
  }
}
