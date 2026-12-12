import { z } from "zod";
import { selected } from "./github.ts";
import { providers, type Provider } from "./oauth.ts";

export const apiRead = z.strictObject({
  provider: z.enum(providers),
  path: z.string().min(1).max(4096),
});
export type ApiRead = z.infer<typeof apiRead>;
export const maxApiBytes = 512 * 1024;

const bases = {
  cloudflare: "https://api.cloudflare.com/client/v4",
  github: "https://api.github.com",
  google: "https://cloudresourcemanager.googleapis.com",
} satisfies Record<Provider, string>;

function apiURL({ provider, path }: ApiRead) {
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#\u0000-\u001f\u007f]/.test(path)) return;
  const pathname = path.split("?")[0];
  try {
    for (const segment of pathname.split("/")) {
      const decoded = decodeURIComponent(segment);
      if (decoded === "." || decoded === ".." || /[\\/%?#\u0000-\u001f\u007f]/.test(decoded)) return;
    }
  } catch {
    return;
  }
  const url = new URL(bases[provider] + path);
  for (const key of url.searchParams.keys()) {
    if (/^(?:access_token|oauth_token|token|key|api_key|authorization|_method|callback)$/i.test(key)) return;
  }
  return url;
}

async function readJSON(response: Response, access: string) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing response");
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxApiBytes) return;
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  // Never forward download grants or credential-bearing fields from nested
  // provider objects. No response headers, redirects or error bodies cross RPC.
  return JSON.parse(body + decoder.decode(), (key, value) => {
    if (key.includes(access)) return undefined;
    if (/^(?:authorization|cookies?|setcookie|accesstoken|refreshtoken|token|secret|clientsecret|password|apikey|privatekey|downloadurl)$/i
      .test(key.replace(/[-_]/g, ""))) return null;
    if (typeof value === "string" && (value.includes(access) ||
      /[?&](?:token|access_token|signature|x-amz-signature|x-goog-signature)=/i.test(value))) return null;
    return value;
  }) as unknown;
}

export async function apiGet(access: string, request: ApiRead) {
  const parsed = apiRead.safeParse(request);
  const url = parsed.success && apiURL(parsed.data);
  if (!url) return { status: 400, error: "Use a provider-relative API path starting with /." };
  const { provider } = request;
  try {
    if (provider === "github") {
      const repo = /^\/repos\/([\w.-]+\/[\w.-]+)(?:\/|$)/.exec(url.pathname)?.[1];
      if (!repo || !await selected(access, repo)) {
        return { status: 403, error: "Use /repos/owner/repo for a repository selected in the GitHub App." };
      }
    }
    const response = await fetch(url, {
      method: "GET", redirect: "manual", signal: AbortSignal.timeout(12000),
      headers: { Authorization: "Bearer " + access, "User-Agent": "h8s-semistrict",
        Accept: provider === "github" ? "application/vnd.github+json" : "application/json" },
    });
    const { status } = response;
    if (status === 204) return { status, data: null };
    if (!response.ok || !/^(?:application\/(?:[\w.+-]+\+)?json)(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel();
      return { status, error: !response.ok ? provider + " returned HTTP " + status : "Expected a JSON response." };
    }
    const data = await readJSON(response, access);
    if (data === undefined || new TextEncoder().encode(JSON.stringify(data)).length > maxApiBytes) {
      return { status: 413, error: "Response exceeds 512 KiB. Request a smaller page or fewer fields." };
    }
    return { status, data };
  } catch {
    return { error: "Could not read JSON from " + provider + "." };
  }
}
