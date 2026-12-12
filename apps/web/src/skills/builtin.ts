import type { SkillDocument, SkillScope } from "@h8s/protocol";
import globalFailoverMd from "../../../../skills/global/multi-cloud-failover/SKILL.md?raw";
import globalRolloutMd from "../../../../skills/global/multi-region-rollout/SKILL.md?raw";
import regionalCanaryMd from "../../../../skills/regional/canary-rollout/SKILL.md?raw";
import regionalCrashloopMd from "../../../../skills/regional/crashloop-triage/SKILL.md?raw";

export function parseSkillMarkdown(raw: string, fallbackScope: SkillScope): SkillDocument {
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  let name = "unnamed";
  let scope: SkillScope = fallbackScope;
  let description = "";
  const triggers: string[] = [];

  if (fmMatch) {
    const lines = fmMatch[1].split(/\r?\n/);
    let inTriggers = false;
    for (const line of lines) {
      if (inTriggers) {
        const item = line.match(/^\s*-\s+(.+)$/);
        if (item) {
          triggers.push(item[1].trim());
          continue;
        }
        inTriggers = false;
      }
      const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      if (!kv) continue;
      const [, key, value] = kv;
      if (key === "name" && value.trim()) name = value.trim();
      else if (key === "scope" && (value.trim() === "global" || value.trim() === "regional")) {
        scope = value.trim() as SkillScope;
      } else if (key === "description") {
        description = value.trim();
      } else if (key === "triggers") {
        inTriggers = true;
      }
    }
  }

  return {
    name,
    scope,
    description,
    triggers,
    markdown: raw,
    updatedAt: Date.now(),
  };
}

export function getBuiltinSkills(): SkillDocument[] {
  return [
    parseSkillMarkdown(globalRolloutMd, "global"),
    parseSkillMarkdown(globalFailoverMd, "global"),
    parseSkillMarkdown(regionalCanaryMd, "regional"),
    parseSkillMarkdown(regionalCrashloopMd, "regional"),
  ];
}
