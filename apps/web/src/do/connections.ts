import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { begin, consume, exchange, ExchangeError, providers, type Grant, type Provider } from "../connections/oauth";
import { githubArchive, githubInventory, isOwner, syncFork } from "../connections/github";
import { githubRepo, inspectRepository } from "../apps/source";
import { workerActivity, type ActivityRequest } from "../connections/worker-activity";
import { apiGet, apiRead, type ApiRead } from "../connections/api-get";
import { inventory, workerInventory } from "../connections/inventory";

// One instance per Bouncer subject. No RPC returns a provider credential.
export class ConnectionsDO extends DurableObject<Env> {
  private get store() { return this.ctx.storage.kv; }

  #secret(provider: Provider) {
    if (provider === "github") return this.env.GH_APP_CLIENT_SECRET;
    if (provider === "google") return this.env.GOOGLE_CLIENT_SECRET;
  }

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
        const grant = await exchange(provider, this.#secret(provider), { code, verifier: attempt.verifier });
        if (provider === "github" && !await isOwner(grant.access)) return "account";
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

  async #grant(provider: Provider) {
    // Serialize refreshes so two chats cannot spend the same rotating refresh token.
    return this.ctx.blockConcurrencyWhile(async () => {
      const stored = this.store.get<Grant>(provider);
      if (!stored || stored.expires > Date.now() + 30_000) return stored;
      if (!stored.refresh) return;
      try {
        const updated = await exchange(provider, this.#secret(provider), { refresh: stored.refresh });
        this.store.put(provider, updated);
        return updated;
      } catch {
        return;
      }
    });
  }

  async getJSON(input: ApiRead) {
    const request = apiRead.parse(input);
    const grant = await this.#grant(request.provider);
    if (!grant) return { status: 401, error: "Reconnect " + request.provider + " in Connections." };
    return apiGet(grant.access, request);
  }

  async list(provider: Provider) {
    const grant = await this.#grant(provider);
    if (!grant) return { error: "Open Connections in the sidebar and reconnect " + provider + "." };
    try {
      if (provider === "github") return await githubInventory(grant.access);
      return await inventory(provider, grant.access);
    } catch {
      return { error: "Could not read " + provider + " inventory. Check the provider permissions." };
    }
  }

  async readWorkerActivity(origin: string, request: ActivityRequest) {
    const grant = await this.#grant("cloudflare");
    if (!grant) return { error: "Open Connections in the sidebar and reconnect Cloudflare." };
    try {
      return await workerActivity(grant.access, origin, request);
    } catch {
      return { error: "Could not read Cloudflare " + request.view + " for this site." };
    }
  }

  async listWorkers(search: Parameters<typeof workerInventory>[1]) {
    const grant = await this.#grant("cloudflare");
    if (!grant) return { error: "Open Connections in the sidebar and reconnect Cloudflare." };
    try {
      return await workerInventory(grant.access, search);
    } catch {
      return { error: "Could not read Cloudflare Worker metadata. Check the account and permissions." };
    }
  }

  async inspectSelected(repository: string) {
    const repo = githubRepo(repository);
    if (!repo?.owned) return;
    const grant = await this.#grant("github");
    if (!grant) return;
    try {
      const archive = await githubArchive(grant.access, repo.upstream);
      if (archive) return await inspectRepository(repository, archive);
    } catch {
      // Never propagate signed URLs or private API response bodies to a conversation.
      return;
    }
  }

  async syncRepository(repository: string) {
    const repo = githubRepo(repository);
    if (!repo) return { error: "Select a GitHub repository first." };
    const grant = await this.#grant("github");
    if (!grant) return { error: "Connect GitHub in the sidebar first." };
    try {
      return await syncFork(grant.access, repo.destination, repo.owned ? undefined : repo.upstream);
    } catch {
      return { error: "Could not verify sync. Check the selected fork on GitHub before retrying." };
    }
  }
}
