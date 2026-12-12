import { env } from "cloudflare:workers";
import type {
  ClusterOverview,
  DeployRequest,
  GlobalRolloutRecord,
  RegionalSnapshot,
  RegionRegistration,
  RegionSummary,
  SkillDocument,
  SkillScope,
} from "@h8s/protocol";
import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { getAuthUser, type AuthUser } from "../lib/bouncer";

export const getSessionFn = createServerFn({ method: "GET" }).handler(
  async (): Promise<{ user: AuthUser | null; bouncerEnabled: boolean }> => {
    const request = getRequest();
    const res = await getAuthUser(request, env);
    return { user: res.user, bouncerEnabled: res.bouncerEnabled };
  },
);

export const getClusterOverviewFn = createServerFn({ method: "GET" }).handler(
  async (): Promise<ClusterOverview> => {
    const globalStub = env.GLOBAL_AGENT.getByName("default");
    return globalStub.getClusterOverview();
  },
);

export const getRegionSnapshotFn = createServerFn({ method: "GET" })
  .validator((regionId: string) => regionId)
  .handler(async ({ data: regionId }): Promise<RegionalSnapshot> => {
    const globalStub = env.GLOBAL_AGENT.getByName("default");
    return globalStub.getRegionSnapshot(regionId);
  });

export const registerRegionFn = createServerFn({ method: "POST" })
  .validator((input: RegionRegistration) => input)
  .handler(async ({ data }): Promise<RegionSummary> => {
    const globalStub = env.GLOBAL_AGENT.getByName("default");
    return globalStub.registerRegion(data);
  });

export const deployServiceFn = createServerFn({ method: "POST" })
  .validator((input: DeployRequest) => input)
  .handler(async ({ data }): Promise<GlobalRolloutRecord> => {
    const request = getRequest();
    const auth = await getAuthUser(request, env);
    const globalStub = env.GLOBAL_AGENT.getByName("default");
    return globalStub.deployService(data, auth.user?.name ?? "operator");
  });

export const sendOperatorPromptFn = createServerFn({ method: "POST" })
  .validator((prompt: string) => prompt)
  .handler(async ({ data: prompt }): Promise<{ reply: string; usedLlm: boolean }> => {
    const request = getRequest();
    const auth = await getAuthUser(request, env);
    const globalStub = env.GLOBAL_AGENT.getByName("default");
    return globalStub.sendOperatorPrompt(prompt, auth.user?.name ?? "operator");
  });

export const upsertSkillFn = createServerFn({ method: "POST" })
  .validator((input: { scope: SkillScope; name: string; markdown: string }) => input)
  .handler(async ({ data }): Promise<SkillDocument> => {
    const request = getRequest();
    const auth = await getAuthUser(request, env);
    const globalStub = env.GLOBAL_AGENT.getByName("default");
    return globalStub.upsertSkill(data.scope, data.name, data.markdown, auth.user?.name ?? "operator");
  });
