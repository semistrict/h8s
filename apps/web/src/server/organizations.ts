import { z } from "zod";
import type { Env } from "../env";
import { createBouncerClient, type AuthUser } from "../lib/bouncer";

const organization = z.strictObject({ name: z.string().trim().min(1).max(80) });

// Bootstrap an organization as the signed-in app admin. Domain enrollment belongs to Bouncer.
export async function createOrganization(request: Request, env: Env, user: AuthUser) {
  if (request.method !== "POST") return new Response(null, { status: 405 });
  if (!user.appAdmin || !user.canWrite || request.headers.get("origin") !== new URL(request.url).origin ||
    !request.headers.get("content-type")?.startsWith("application/json")) return new Response(null, { status: 403 });
  const client = createBouncerClient(request, env);
  if (!client) return new Response(null, { status: 403 });
  const input = organization.safeParse(await request.json().catch(() => null));
  if (!input.success) return new Response(null, { status: 400 });
  const actor = { actSub: user.sub };
  const existing = (await client.listOrgs(actor)).find(({ organization }) =>
    organization.name.toLowerCase() === input.data.name.toLowerCase());
  const org = existing?.organization ?? await client.createOrg(input.data, actor);
  return Response.json({ id: org.id }, { headers: { "Cache-Control": "no-store" } });
}
