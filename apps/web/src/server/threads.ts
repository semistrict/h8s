import type { RequestAudit } from "./audit";
import { z } from "zod";
import type { Env } from "../env";
import type { AuthUser } from "../lib/bouncer";

const action = z.discriminatedUnion("type", [
  z.object({ type: z.literal("send"), id: z.uuid().optional(), shareWith: z.string().min(1).optional(), prompt: z.string().trim().min(1).max(16000) }),
  z.object({ type: z.literal("share"), id: z.uuid(), shareWith: z.string().min(1).nullable() }),
  z.object({ type: z.literal("archive"), id: z.uuid() }),
  z.object({ type: z.literal("stop"), id: z.uuid() }),
]);

export async function handleThreads(request: Request, env: Env, user: AuthUser, record: RequestAudit) {
  if (!user.canWrite && request.method !== "GET") return new Response(null, { status: 403 });
  const stub = env.GLOBAL_AGENT.getByName("default");
  const missing = () => new Response(null, { status: 404 });
  const headers = { "Cache-Control": "private, no-store" };
  if (request.method === "GET") {
    const id = new URL(request.url).searchParams.get("id");
    if (!id) return Response.json(await stub.listThreads(user.sub, user.orgId), { headers });
    const body = await stub.readThread(user.sub, id, user.orgId);
    return body ? new Response(body, { headers: { ...headers, "Content-Type": "application/x-ndjson" } }) : missing();
  }
  if (request.method !== "POST") return new Response(null, { status: 405 });
  if (request.headers.get("origin") !== new URL(request.url).origin ||
      !request.headers.get("content-type")?.startsWith("application/json")) return new Response(null, { status: 403 });
  const parsed = action.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const input = parsed.data;
  record.action = input.type === "share" && !input.shareWith ? "thread.unshare" : "thread." + input.type;
  record.appId = input.id;
  // Reject stale tabs if the active organization changed after rendering the share control.
  if ("shareWith" in input && input.shareWith && input.shareWith !== user.orgId) {
    return new Response(null, { status: 403 });
  }
  if (input.type === "share") {
    return await stub.shareThread(user.sub, input.id, input.shareWith)
      ? Response.json({ id: input.id }) : missing();
  }
  if (input.type === "archive") {
    return await stub.archiveApp(user.sub, input.id) ? Response.json({ id: input.id }) : missing();
  }
  if (input.type === "stop") {
    return await stub.stopThread(user.sub, input.id) ? Response.json({ id: input.id }) : missing();
  }
  const result = await stub.promptThread(user.sub, input.id, input.prompt, user.canWrite, input.shareWith);
  if (result) record.appId = result.id;
  return result ? Response.json(result) : missing();
}
