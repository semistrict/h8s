import { useState } from "react";
import type { Application } from "./model";

export function AppIcon({ app }: { app: Application }) {
  const [failed, setFailed] = useState<string[]>([]);
  const src = app.site && [app.site.icon, app.site.origin + "/favicon.ico"]
    .find((url) => url && !failed.includes(url));
  return src ? <img alt="" referrerPolicy="no-referrer" src={src}
    onError={() => setFailed((prev) => [...prev, src])} className="size-5 shrink-0 rounded object-contain" /> :
    <span aria-hidden className="grid size-5 shrink-0 place-items-center rounded-md bg-white/10 text-xs font-semibold text-neutral-300">
      {app.name.slice(0, 1).toUpperCase()}
    </span>;
}
