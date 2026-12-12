import type { Source } from "./source";
import { z } from "zod";

export const appName = z.string().trim().min(1).max(80);

export const appSettings = z.strictObject({
  name: appName.optional(),
  description: z.string().trim().max(600).optional(),
  service: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}$/).optional(),
  repository: z.string().max(512).refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  }, "Provide a plain HTTPS repository URL without credentials, query or fragment.").optional(),
  version: z.string().trim().min(1).max(128).optional(),
  command: z.string().trim().min(1).max(512).optional(),
  args: z.array(z.string().max(512)).max(64).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  target: z.enum(["cloudflare", "cluster"]).optional(),
  targetRegions: z.array(z.string().min(1).max(128)).max(64).optional(),
  strategy: z.enum(["canary", "rolling", "direct"]).optional(),
});

// Some providers fill omitted optional arguments with empty strings or nulls.
// Treat those as omissions so an incremental edit cannot erase unrelated settings.
export function settingPatch(args: unknown) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  return Object.fromEntries(Object.entries(args).filter(([, value]) =>
    value != null && !(typeof value === "string" && !value.trim())));
}

export type AppSettings = z.infer<typeof appSettings>;
export type Site = { origin: string; icon: string | null; status: number | null; checkedAt: number };
export type AppConfig = AppSettings & { site?: Site; source?: Source; archived?: boolean; monitoring?: boolean };
export type Application = { id: string; readOnly: boolean; shared: boolean; cursor?: number; revision?: string; name: string; site?: Site; monitoring?: boolean; blocker?: string; updatedAt: number };

export const monitorInterval = 5 * 60 * 1000;

export function nextCheck(app: AppConfig) {
  if (app.archived || !app.monitoring || !app.site) return;
  return app.site.checkedAt + monitorInterval;
}

export function publicSite(value: string): URL {
  const url = new URL(value.includes("://") ? value : "https://" + value);
  if (url.protocol !== "https:" || url.port || url.username || url.password ||
    !/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/.test(url.hostname) ||
    /\.(localhost|internal|local|lan|home|test|invalid|arpa)$/.test(url.hostname)) {
    throw new Error("Use a public HTTPS website without credentials or a custom port.");
  }
  return new URL(url.origin);
}

export function deploymentPlan(config: AppConfig, regions: { regionId: string; connectedNodes: number; status: string }[]) {
  if (config.target === "cloudflare" || (config.target !== "cluster" && config.source?.workers.length)) {
    return { provider: "cloudflare", ready: false, targets: [],
      blockers: ["Cloudflare Workers. This connection supports discovery only."] };
  }
  const missing = (["service", "command", "port", "version"] as const).filter((key) => !config[key]);
  const available = regions.filter((r) => r.connectedNodes > 0 && r.status === "healthy").map((r) => r.regionId);
  const targets = config.targetRegions?.length ? [...new Set(config.targetRegions)] : available;
  const unavailable = targets.filter((region) => !available.includes(region));
  const blockers: string[] = [];
  if (!available.length) blockers.push("No healthy workers connected. Connect a worker in h8s before deploying.");
  else if (unavailable.length) blockers.push("No healthy workers in " + unavailable.join(", "));
  if (missing.length) blockers.push("Missing settings — " + missing.join(", "));
  return { blockers, targets, ready: !blockers.length };
}
