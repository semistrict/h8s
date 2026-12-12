import { BouncerClient, createBouncerClientCache, type BouncerUser } from "@bouncer/client";
import type { Env } from "../env";

const sharedCache = createBouncerClientCache();

export interface AuthUser {
  sub: string;
  name: string;
  role: string;
  canWrite: boolean;
  appAdmin?: boolean;
  orgId?: string;
  orgName?: string;
  provider: "bouncer" | "local-dev";
}

const localUser: AuthUser = {
  sub: "usr_local_dev", name: "local-operator", role: "admin", canWrite: true, provider: "local-dev",
};

export function authUser(user: BouncerUser): AuthUser {
  const roles = [user.role, ...user.roles];
  const viewer = roles.includes("viewer");
  const canWrite = !viewer && (roles.includes("admin") || roles.includes("operator") ||
    (!user.orgId && user.appRole === "admin"));
  // Only pass an organization to the storage layer when the policy grants shared reads.
  const orgId = user.permissions.includes("threads:read") ? user.orgId : undefined;
  return {
    sub: user.sub, name: user.name ?? user.username ?? user.sub,
    role: user.role, canWrite, appAdmin: user.appRole === "admin", provider: "bouncer",
    orgId, orgName: orgId ? user.orgName : undefined,
  };
}

export function createBouncerClient(request: Request, env: Env): BouncerClient | null {
  const url = new URL(request.url);
  const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";

  const seed = env.BOUNCER_ORIGIN_KEY_SEED?.trim();
  if (!seed) {
    if (isLocal) return null;
    throw new Error("Bouncer is required outside local development");
  }

  return new BouncerClient({
    issuer: env.BOUNCER_ISSUER || "https://bouncer.semistrict.com",
    origin: url.origin,
    privateApp: isLocal,
    waitlist: !isLocal,
    originKey: { seed },
    cache: sharedCache,
    name: "hallucin8s (h8s)",
    orgs: true,
    autoDomainOrgs: false,
    defaultRole: "viewer",
    roles: {
      viewer: ["threads:read"],
      admin: ["threads:read", "cluster:deploy", "regions:manage"],
      operator: ["threads:read", "cluster:deploy", "cluster:read"],
    },
    requestName: true,
    requestUsername: true,
    nativeClients: true,
    web: {
      basePath: "/auth",
      afterLoginPath: "/",
    },
  });
}

export async function withBouncer(request: Request, env: Env, next: (user: AuthUser) => Promise<Response>,
  identify?: (user: AuthUser) => void): Promise<Response> {
  const client = createBouncerClient(request, env);
  if (!client) {
    identify?.(localUser);
    return next(localUser);
  }

  const handled = await client.handleRequest(request);
  if (handled) return handled;

  const session = await client.getSession(request);
  let response: Response;
  if (session.user && !session.user.waitlisted) {
    const user = authUser(session.user);
    identify?.(user);
    const path = new URL(request.url).pathname;
    const readable = request.method === "GET" &&
      (path === "/api/threads" || (!path.startsWith("/api/") && !path.startsWith("/ws/")));
    response = user.canWrite || readable ? await next(user) : new Response(null, { status: 403 });
  } else {
    const url = new URL(request.url);
    const page = request.method === "GET" && (url.pathname === "/" || url.pathname === "/skills");
    if (page && !url.searchParams.has("bouncer_error")) {
      const login = new URL("/auth/login", url);
      login.searchParams.set("return_to", url.pathname + url.search);
      response = new Response(null, { status: 302, headers: { Location: login.href } });
    } else {
      response = new Response("Sign in with Bouncer to continue.", { status: 401 });
    }
  }
  for (const cookie of session.setCookie) response.headers.append("Set-Cookie", cookie);
  return response;
}

export async function getAuthUser(request: Request, env: Env): Promise<{
  user: AuthUser | null;
  bouncerEnabled: boolean;
  setCookie?: string[];
}> {
  const client = createBouncerClient(request, env);
  if (!client) return { bouncerEnabled: false, user: localUser };
  const session = await client.getSession(request, { refresh: false });
  return {
    bouncerEnabled: true,
    setCookie: session.setCookie,
    user: session.user && !session.user.waitlisted ? authUser(session.user) : null,
  };
}
