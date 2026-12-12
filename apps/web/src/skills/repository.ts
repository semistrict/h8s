import type { SkillDocument } from "@h8s/protocol";
import { parseSkillMarkdown } from "./markdown";

const scopes = ["global", "regional", "cloud"] as const;
type Scope = (typeof scopes)[number];

function parse(scope: Scope, name: string, markdown: string, updatedAt: number) {
  const skill = parseSkillMarkdown(markdown, scope);
  if (skill.name !== name || skill.scope !== scope) {
    throw new Error(`Skill metadata does not match ${scope}/${name}/SKILL.md`);
  }
  return { ...skill, updatedAt };
}

export class SkillRepository {
  private snapshot?: { hash: string; skills: SkillDocument[] };

  async list(git: Artifacts | undefined): Promise<SkillDocument[]> {
    if (import.meta.env?.DEV && !git) {
      const files = import.meta.glob<string>("../../../../skills/*/*/SKILL.md", {
        eager: true, query: "?raw", import: "default",
      });
      return Object.entries(files).map(([path, text]) => {
        const [scope, name] = path.split("/").slice(-3);
        return parse(scope as Scope, name, text, 0);
      });
    }

    if (!git) throw new Error("Missing Artifacts binding");
    using repo = await git.get("skills");
    const [head] = await repo.log({ ref: "main", limit: 1 });
    if (!head) throw new Error("No main branch in the h8s skills repository");
    if (this.snapshot?.hash === head.hash) return this.snapshot.skills;

    // Resolve everything from one immutable tree, even if main moves during the read.
    const root = await repo.readTree(head.treeHash);
    if (!root) throw new Error("Cannot read the skills tree");
    const groups = await Promise.all(scopes.map(async (scope) => {
      const tree = root.find((entry) => entry.type === "tree" && entry.name === scope);
      if (!tree) return [];
      const entries = await repo.readTree(tree.hash);
      if (!entries) throw new Error(`Cannot read ${scope} skills`);
      return Promise.all(entries.filter((entry) => entry.type === "tree").map(async ({ name }) => {
        const path = `${scope}/${name}/SKILL.md`;
        const file = await repo.readFile({ ref: head.hash, path });
        if (!file) throw new Error(`Missing ${path}`);
        return parse(scope, name, await file.text(), head.committedAt * 1000);
      }));
    }));
    const skills = groups.flat();
    this.snapshot = { hash: head.hash, skills };
    return skills;
  }
}
