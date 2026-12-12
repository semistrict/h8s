import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { begin, consume, exchange, ExchangeError, providers, type Grant, type Provider } from "../connections/oauth";
import { inventory } from "../connections/inventory";

// One instance per Bouncer subject. No RPC returns a provider credential.
export class ConnectionsDO extends DurableObject<Env> {
  private get store() { return this.ctx.storage.kv; }

  async status() {
    return providers.map(provider => {
      const grant = this.store.get<Grant>(provider);
      return { provider, connected: !!grant && (!!grant.refresh || grant.expires > Date.now()) };
    });
  }

  async start(provider: Provider) {
    const { pending, url } = await begin(provider);
    this.store.put(provider + ":pending", pending);
    return url;
  }

  async complete(provider: Provider, state: string, code: string, providerError: string) {
    const attempt = consume(this.store, provider, state);
    if ("error" in attempt) return attempt.error;
    if (providerError === "access_denied") return "denied";
    if (providerError || !code) return "provider";
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        const grant = await exchange(provider, this.env.GOOGLE_CLIENT_SECRET, { code, verifier: attempt.verifier });
        this.store.put(provider, grant);
        return null;
      } catch (error) {
        return error instanceof ExchangeError ? error.reason : "exchange";
      }
    });
  }

  async disconnect(provider: Provider) {
    this.store.delete(provider + ":pending");
    this.store.delete(provider);
  }

  async list(provider: Provider) {
    // Serialize refreshes so two chats cannot spend the same rotating refresh token.
    const grant = await this.ctx.blockConcurrencyWhile(async () => {
      const stored = this.store.get<Grant>(provider);
      if (!stored || stored.expires > Date.now() + 30_000) return stored;
      if (!stored.refresh) return;
      try {
        const updated = await exchange(provider, this.env.GOOGLE_CLIENT_SECRET, { refresh: stored.refresh });
        this.store.put(provider, updated);
        return updated;
      } catch {
        return;
      }
    });
    if (!grant) return { error: "Open Connections in the sidebar and reconnect " + provider + "." };
    try {
      return await inventory(provider, grant.access);
    } catch {
      return { error: "Could not read " + provider + " inventory. Check the provider permissions." };
    }
  }
}
