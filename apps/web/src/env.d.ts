import type { GlobalAgentDO } from "./do/global-agent";
import type { RegionAgentDO } from "./do/region-agent";

declare module "*.sql" {
  const sql: string;
  export default sql;
}

export interface Env {
  GLOBAL_AGENT: DurableObjectNamespace<GlobalAgentDO>;
  REGION_AGENT: DurableObjectNamespace<RegionAgentDO>;
  H8S_LLM_PROVIDER?: string;
  H8S_LLM_MODEL?: string;
  BOUNCER_ISSUER?: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
  BOUNCER_ORIGIN_KEY_SEED?: string;
}

declare global {
  namespace Cloudflare {
    interface Env {
      GLOBAL_AGENT: DurableObjectNamespace<GlobalAgentDO>;
      REGION_AGENT: DurableObjectNamespace<RegionAgentDO>;
      H8S_LLM_PROVIDER?: string;
      H8S_LLM_MODEL?: string;
      BOUNCER_ISSUER?: string;
      ANTHROPIC_API_KEY?: string;
      OPENAI_API_KEY?: string;
      GEMINI_API_KEY?: string;
      BOUNCER_ORIGIN_KEY_SEED?: string;
    }
  }
}
