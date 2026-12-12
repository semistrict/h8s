import { BouncerClient, createBouncerClientCache, type BouncerUser } from "@bouncer/client";
import type { Env } from "../env";

const sharedCache = createBouncerClientCache();

export interface AuthUser {
  sub: string;
  name: string;
  role: string;
  provider: "bouncer" | "local-dev";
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
    defaultRole: "operator",
    roles: {
      admin: ["cluster:deploy", "regions:manage"],
      operator: ["cluster:deploy", "cluster:read"],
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

export async function withBouncer(request: Request, env: Env, next: () => Promise<Response>): Promise<Response> {
  const client = createBouncerClient(request, env);
  if (!client) return next();

  const handled = await client.handleRequest(request);
  if (handled) return handled;

  const session = await client.getSession(request);
  let response: Response;
  if (session.user && !session.user.waitlisted) {
    response = await next();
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
  if (!client) {
    return {
      bouncerEnabled: false,
      user: {
        sub: "usr_local_dev",
        name: "local-operator",
        role: "admin",
        provider: "local-dev",
      },
    };
  }

  const session = await client.getSession(request, { refresh: false });
  if (!session.user) {
    return { bouncerEnabled: true, user: null, setCookie: session.setCookie };
  }

  const u: BouncerUser = session.user;
  return {
    bouncerEnabled: true,
    setCookie: session.setCookie,
    user: {
      sub: u.sub,
      name: u.name ?? u.username ?? u.sub,
      role: u.role ?? u.appRole ?? "operator",
      provider: "bouncer",
    },
  };
}
