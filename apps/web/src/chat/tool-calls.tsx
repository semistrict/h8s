import { Collapsible } from "@base-ui/react/collapsible";
import { Check, ChevronRight, CircleAlert, LoaderCircle, Terminal } from "lucide-react";
import type { ToolSummary } from "../agent/tool-status";

export function ToolCalls({ calls }: { calls: ToolSummary[] }) {
  const running = calls.some(call => call.status === "running");
  const failed = calls.filter(call => call.status === "failed" || call.status === "interrupted").length;
  return <Collapsible.Root className="text-sm text-neutral-400">
    <Collapsible.Trigger className="group/tools flex max-w-full items-center gap-2 rounded-md py-1 hover:text-neutral-200">
      <Terminal className="size-4" />
      {calls.length} tool {calls.length === 1 ? "call" : "calls"}
      {running && <LoaderCircle aria-label="Running" className="size-3.5 animate-spin" />}
      {failed > 0 && <span className="text-amber-300">{failed} unsuccessful</span>}
      <ChevronRight className="size-3.5 transition-transform group-aria-expanded/tools:rotate-90" />
    </Collapsible.Trigger>
    <Collapsible.Panel className="mt-1 h-(--collapsible-panel-height) overflow-hidden transition-[height] duration-150 data-ending-style:h-0 data-starting-style:h-0 motion-reduce:transition-none">
      <ol className="space-y-1 border-l border-white/15 pl-4">
        {calls.map(({ name, status, provider, durationMs, nested }, index) => {
          const Icon = status === "done" ? Check : status === "running" ? LoaderCircle : CircleAlert;
          return <li key={index} className={`flex items-center gap-2 py-1 ${nested ? "pl-5" : ""}`}>
            <Icon aria-label={status} className={`size-3.5 shrink-0 ${status === "running" ? "animate-spin" : status !== "done" ? "text-amber-300" : ""}`} />
            <code className="min-w-0 text-xs text-neutral-300">{name}</code>
            {provider && <span className="text-xs">{provider === "google" ? "Google Cloud" : provider === "github" ? "GitHub" : "Cloudflare"}</span>}
            {status !== "done" && <span className="text-xs">{status}</span>}
            {durationMs != null && <span className="ml-auto shrink-0 text-xs tabular-nums">
              {durationMs < 1000 ? Math.round(durationMs) + " ms" : (durationMs / 1000).toFixed(1) + " s"}
            </span>}
          </li>;
        })}
      </ol>
    </Collapsible.Panel>
  </Collapsible.Root>;
}
