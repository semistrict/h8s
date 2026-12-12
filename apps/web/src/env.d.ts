import type { AuditDO } from "./do/audit";
import type { ConnectionsDO } from "./do/connections";
import type { GlobalAgentDO } from "./do/global-agent";
import type { RegionAgentDO } from "./do/region-agent";

declare module "*.sql" {
  const sql: string;
  export default sql;
}

export interface Env {
  AI?: Ai;
  CODE_LOADER: WorkerLoader;
  AUDIT: DurableObjectNamespace<AuditDO>;
  SKILL_GIT?: Artifacts;
  CONNECTIONS: DurableObjectNamespace<ConnectionsDO>;
  GH_APP_CLIENT_SECRET?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GLOBAL_AGENT: DurableObjectNamespace<GlobalAgentDO>;
  REGION_AGENT: DurableObjectNamespace<RegionAgentDO>;
  H8S_LLM_PROVIDER?: string;
  H8S_LLM_MODEL?: string;
  BOUNCER_ISSUER?: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_API_KEY?: string;
  GEMINI_API_KEY?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  GCP_SERVICE_ACCOUNT_JSON?: string;
  REWIND_BRIDGE_URL?: string;
  BOUNCER_ORIGIN_KEY_SEED?: string;
}

declare global {
  namespace Cloudflare {
    interface Env {
      AI?: Ai;
      CODE_LOADER: WorkerLoader;
      AUDIT: DurableObjectNamespace<AuditDO>;
      SKILL_GIT?: Artifacts;
      CONNECTIONS: DurableObjectNamespace<ConnectionsDO>;
      GH_APP_CLIENT_SECRET?: string;
      GOOGLE_CLIENT_SECRET?: string;
      GLOBAL_AGENT: DurableObjectNamespace<GlobalAgentDO>;
      REGION_AGENT: DurableObjectNamespace<RegionAgentDO>;
      H8S_LLM_PROVIDER?: string;
      H8S_LLM_MODEL?: string;
      BOUNCER_ISSUER?: string;
      ANTHROPIC_API_KEY?: string;
      OPENAI_API_KEY?: string;
      GEMINI_API_KEY?: string;
      AWS_ACCESS_KEY_ID?: string;
      AWS_SECRET_ACCESS_KEY?: string;
      GCP_SERVICE_ACCOUNT_JSON?: string;
      REWIND_BRIDGE_URL?: string;
      BOUNCER_ORIGIN_KEY_SEED?: string;
    }
  }
}
