import type { SkillDocument } from "@h8s/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Save } from "lucide-react";
import { useState } from "react";
import { getClusterOverviewFn, upsertSkillFn } from "@/server/cluster";

export const Route = createFileRoute("/skills")({
  component: SkillsEditorPage,
});

function SkillsEditorPage() {
  const queryClient = useQueryClient();
  const overviewQuery = useQuery({
    queryKey: ["cluster-overview"],
    queryFn: () => getClusterOverviewFn(),
  });

  const skills = overviewQuery.data?.skills ?? [];
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const activeSkill: SkillDocument | undefined =
    skills.find((s) => `${s.scope}:${s.name}` === selectedKey) ?? skills[0];

  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const activeKey = activeSkill ? `${activeSkill.scope}:${activeSkill.name}` : "";
  const editorValue = activeKey ? (drafts[activeKey] ?? activeSkill?.markdown ?? "") : "";

  const saveMutation = useMutation({
    mutationFn: () => {
      if (!activeSkill) throw new Error("No skill selected");
      return upsertSkillFn({
        data: {
          scope: activeSkill.scope,
          name: activeSkill.name,
          markdown: editorValue,
        },
      });
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["cluster-overview"] });
    },
  });

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-white">Markdown Operator Skills</h1>
        <p className="mt-1 text-sm text-slate-400">
          Every advanced control-plane behavior in hallucin8s is a live Markdown skill stored in GlobalAgentDO SQLite.
        </p>
      </div>

      <div className="grid gap-6 lg:grid-cols-12">
        <aside className="space-y-2 lg:col-span-4">
          {skills.map((skill) => {
            const key = `${skill.scope}:${skill.name}`;
            const isSelected = key === activeKey;
            return (
              <button
                key={key}
                type="button"
                onClick={() => setSelectedKey(key)}
                className={`w-full rounded-xl border p-3.5 text-left transition ${
                  isSelected
                    ? "border-amber-400/60 bg-slate-900"
                    : "border-slate-800 bg-slate-900/40 hover:border-slate-700"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span className="font-mono text-sm font-semibold text-white">{skill.name}</span>
                  <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-amber-300">
                    {skill.scope}
                  </span>
                </div>
                <p className="mt-1.5 text-xs text-slate-400">{skill.description}</p>
              </button>
            );
          })}
        </aside>

        <section className="space-y-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4 lg:col-span-8">
          {activeSkill ? (
            <>
              <div className="flex items-center justify-between">
                <div className="font-mono text-sm text-slate-200">
                  skills/{activeSkill.scope}/{activeSkill.name}/SKILL.md
                </div>
                <button
                  type="button"
                  disabled={saveMutation.isPending}
                  onClick={() => saveMutation.mutate()}
                  className="flex items-center gap-1.5 rounded-md bg-amber-400 px-3 py-1.5 text-xs font-semibold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5" />
                  {saveMutation.isPending ? "Saving..." : "Save via Workers RPC"}
                </button>
              </div>
              <textarea
                rows={26}
                value={editorValue}
                onChange={(e) => setDrafts((prev) => ({ ...prev, [activeKey]: e.target.value }))}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 p-3.5 font-mono text-xs leading-relaxed text-slate-100"
              />
            </>
          ) : (
            <p className="text-sm text-slate-500">Loading skills...</p>
          )}
        </section>
      </div>
    </div>
  );
}
