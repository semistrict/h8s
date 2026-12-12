import { z } from "zod";

export const providers = ["google", "cloudflare", "github"] as const;
export type Provider = typeof providers[number];
const settings = {
  github: {
    client: "Iv23ligroLs4CpOuFFYo",
    authorize: "https://github.com/login/oauth/authorize",
    token: "https://github.com/login/oauth/access_token",
    scope: "",
  },
  google: {
    client: "1009040482268-v0aak7ea6fegj7ns7e9boan82cqrk8s5.apps.googleusercontent.com",
    authorize: "https://accounts.google.com/o/oauth2/v2/auth",
    token: "https://oauth2.googleapis.com/token",
    scope: "https://www.googleapis.com/auth/cloudplatformprojects.readonly",
  },
  cloudflare: {
    client: "b79ef5cd2e75385f657e98af17d3903b",
    authorize: "https://dash.cloudflare.com/oauth2/auth",
    token: "https://dash.cloudflare.com/oauth2/token",
    scope: "account-settings.read workers-scripts.metadata_read offline_access",
  },
};

const callback = (provider: Provider) => "https://h8s.semistrict.com/api/connections/" + provider + "/callback";
function encode(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export type Pending = { state: string; verifier: string; expires: number };
export type Grant = { access: string; refresh?: string; expires: number };

// Allow time for account selection, MFA and switching between provider tabs.
// This applies only to a pending consent flow, never to the provider's grants.
const consentWindow = 60 * 60 * 1000;

export async function begin(provider: Provider) {
  const { client, scope, authorize } = settings[provider];
  const verifier = encode(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const pending = { verifier, state: crypto.randomUUID(), expires: Date.now() + consentWindow };
  const url = new URL(authorize);
  url.search = new URLSearchParams({
    client_id: client, redirect_uri: callback(provider), ...(provider === "github" ? { login: "semistrict" } : { response_type: "code", scope }),
    state: pending.state, code_challenge_method: "S256", code_challenge: encode(new Uint8Array(digest)),
    ...(provider === "google" ? { access_type: "offline", prompt: "consent" } : {}),
  }).toString();
  return { url: url.href, pending };
}

export function consume(kv: SyncKvStorage, provider: Provider, state: string):
  { verifier: string } | { error: "stale" | "expired" } {
  const key = provider + ":pending";
  const pending = kv.get<Pending>(key);
  if (!pending || pending.state !== state) return { error: "stale" };
  kv.delete(key);
  if (pending.expires <= Date.now()) return { error: "expired" };
  return { verifier: pending.verifier };
}

// Keep provider response bodies, codes and credentials out of redirects and logs.
export class ExchangeError extends Error {
  readonly reason: "client" | "grant" | "exchange";

  constructor(reason: "client" | "grant" | "exchange") {
    super("Authorization failed");
    this.reason = reason;
  }
}

const tokens = z.object({
  access_token: z.string().min(1), expires_in: z.coerce.number().positive(),
  refresh_token: z.string().min(1).optional(),
});

export async function exchange(provider: Provider, secret: string | undefined,
  proof: { code: string; verifier: string } | { refresh: string }): Promise<Grant> {
  const { client, token } = settings[provider];
  if (provider !== "cloudflare" && !secret) throw new ExchangeError("client");
  const body = new URLSearchParams({ client_id: client });
  if (provider !== "cloudflare" && secret) body.set("client_secret", secret);
  if ("code" in proof) {
    if (provider !== "github") body.set("grant_type", "authorization_code");
    body.set("redirect_uri", callback(provider));
    body.set("code", proof.code);
    body.set("code_verifier", proof.verifier);
  } else {
    body.set("grant_type", "refresh_token");
    body.set("refresh_token", proof.refresh);
  }
  // The deployed Workers compatibility date supports manual redirects. Never forward a grant.
  const response = await fetch(token, {
    method: "POST", body, headers: { Accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(10000),
  });
  const payload = await response.json().catch(() => null);
  const error = z.object({ error: z.string() }).safeParse(payload).data?.error;
  if (!response.ok || error) {
    if (error === "invalid_client" || error === "incorrect_client_credentials") throw new ExchangeError("client");
    if (error === "invalid_grant" || error === "bad_verification_code") throw new ExchangeError("grant");
    throw new ExchangeError("exchange");
  }
  const data = tokens.safeParse(payload);
  if (!data.success) throw new Error("Invalid authorization response");
  return {
    access: data.data.access_token, expires: Date.now() + data.data.expires_in * 1000,
    refresh: data.data.refresh_token ?? ("refresh" in proof ? proof.refresh : undefined),
  };
}
