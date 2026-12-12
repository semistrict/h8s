import type { Env } from "../env";
import type { AuthUser } from "../lib/bouncer";
import { providers } from "../connections/oauth";

export async function handleConnections(request: Request, env: Env, user: AuthUser) {
  const url = new URL(request.url);
  const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };
  const fail = (status: number) => new Response(null, { status, headers });
  const redirect = (location: string) => new Response(null, { status: 303, headers: { ...headers, Location: location } });
  if (!user.canWrite || user.provider !== "bouncer" || url.origin !== "https://h8s.semistrict.com") return fail(403);
  const connections = env.CONNECTIONS.getByName(user.sub);
  if (url.pathname === "/api/connections" && request.method === "GET") {
    return Response.json(await connections.status(), { headers });
  }
  const match = /^\/api\/connections\/([^/]+)\/(start|callback|disconnect|list)$/.exec(url.pathname);
  const provider = providers.find(p => p === match?.[1]);
  if (!match || !provider) return fail(404);
  if (match[2] === "callback") {
    if (request.method !== "GET") return fail(405);
    const params = url.searchParams;
    const failure = await connections.complete(provider, params.get("state") ?? "", params.get("code") ?? "", params.get("error") ?? "");
    const result = new URLSearchParams({ connection: provider });
    if (failure) result.set("connection_error", failure);
    return redirect("/?" + result);
  }
  if (request.method !== "POST") return fail(405);
  if (request.headers.get("origin") !== url.origin) return fail(403);
  if (match[2] === "start") return redirect(await connections.start(provider));
  if (match[2] === "list") {
    const result = await connections.list(provider);
    return Response.json(result, { headers, status: "error" in result ? 502 : 200 });
  }
  await connections.disconnect(provider);
  return redirect("/?connection=removed");
}
