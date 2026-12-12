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
  const seed = env.BOUNCER_ORIGIN_KEY_SEED?.trim();
  if (!seed) return null;

  const url = new URL(request.url);
  const isLocal = url.hostname === "localhost" || url.hostname === "127.0.0.1";

  return new BouncerClient({
    issuer: env.BOUNCER_ISSUER || "https://bouncer.semistrict.com",
    origin: url.origin,
    privateApp: isLocal,
    originKey: { seed },
    cache: sharedCache,
    name: "hallucin8s (h8s)",
    defaultRole: "operator",
    roles: {
      admin: ["cluster:deploy", "skills:write", "regions:manage"],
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

export async function handleBouncerRequest(request: Request, env: Env): Promise<Response | null> {
  const client = createBouncerClient(request, env);
  if (!client) return null;
  return client.handleRequest(request);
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
