import { env } from "cloudflare:workers";
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { getAuthUser } from "../lib/bouncer";

export const getSessionFn = createServerFn({ method: "GET" }).handler(async () => {
  const { user, bouncerEnabled } = await getAuthUser(getRequest(), env);
  const provider = env.H8S_LLM_PROVIDER || "auto";
  const simulated = provider !== "workers-ai" && ![
    ["anthropic", env.ANTHROPIC_API_KEY],
    ["openai", env.OPENAI_API_KEY],
    ["google", env.GEMINI_API_KEY],
  ].some(([name, key]) => (provider === "auto" || provider === name) && key?.trim());
  return { user, bouncerEnabled, simulated };
});
