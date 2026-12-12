import { bindings, defineConfig, defineWorker, exports } from "@cloudflare/config";

const worker = (live: boolean) => defineWorker({
  name: "hallucin8s",
  domains: ["h8s.semistrict.com"],
  entrypoint: "./src/server.ts",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: ["nodejs_compat"],
  exports: {
    ConnectionsDO: exports.durableObject({ storage: "sqlite" }),
    GlobalAgentDO: exports.durableObject({ storage: "sqlite" }),
    RegionAgentDO: exports.durableObject({ storage: "sqlite" }),
  },
  env: {
    ...(live ? {
      AI: bindings.ai({ dev: { remote: true } }),
      SKILL_GIT: bindings.artifacts({ namespace: "h8s", dev: { remote: true } }),
    } : {}),
    CONNECTIONS: bindings.durableObject({ worker: "hallucin8s", exportName: "ConnectionsDO" }),
    GH_APP_CLIENT_SECRET: bindings.secret(),
    GOOGLE_CLIENT_SECRET: bindings.secret(),
    GLOBAL_AGENT: bindings.durableObject({
      worker: "hallucin8s",
      exportName: "GlobalAgentDO",
    }),
    REGION_AGENT: bindings.durableObject({
      worker: "hallucin8s",
      exportName: "RegionAgentDO",
    }),
    H8S_LLM_PROVIDER: bindings.text(live ? "workers-ai" : "auto"),
    BOUNCER_ISSUER: bindings.text("https://bouncer.semistrict.com"),
    REWIND_BRIDGE_URL: bindings.text(""),
    BOUNCER_ORIGIN_KEY_SEED: bindings.secret(),
  },
});

export default defineConfig(({ mode }) => ({
  worker: worker(mode === "production" || process.env.H8S_LIVE_AI === "1"),
}));
