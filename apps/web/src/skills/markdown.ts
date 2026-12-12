import type { SkillDocument, SkillScope } from "@h8s/protocol";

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
      const v = value.trim();
      if (key === "name" && v) name = v;
      else if (key === "scope" && (v === "global" || v === "regional" || v === "cloud")) {
        scope = v;
      } else if (key === "description") {
        description = v;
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
