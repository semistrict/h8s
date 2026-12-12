import { bindings, defineConfig, defineWorker, exports } from "@cloudflare/config";

const worker = defineWorker({
  name: "hallucin8s",
  entrypoint: "./src/server.ts",
  compatibilityDate: "2026-12-01",
  compatibilityFlags: ["nodejs_compat"],
  exports: {
    GlobalAgentDO: exports.durableObject({ storage: "sqlite" }),
    RegionAgentDO: exports.durableObject({ storage: "sqlite" }),
  },
  env: {
    GLOBAL_AGENT: bindings.durableObject({
      worker: "hallucin8s",
      exportName: "GlobalAgentDO",
    }),
    REGION_AGENT: bindings.durableObject({
      worker: "hallucin8s",
      exportName: "RegionAgentDO",
    }),
    H8S_LLM_PROVIDER: bindings.text("auto"),
    H8S_LLM_MODEL: bindings.text("claude-sonnet-4-5"),
    BOUNCER_ISSUER: bindings.text("https://bouncer.semistrict.com"),
    ANTHROPIC_API_KEY: bindings.secret(),
    OPENAI_API_KEY: bindings.secret(),
    GEMINI_API_KEY: bindings.secret(),
    BOUNCER_ORIGIN_KEY_SEED: bindings.secret(),
  },
});

export default defineConfig({ worker });
