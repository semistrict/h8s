import { Button } from "@base-ui/react/button";
import { Dialog } from "@base-ui/react/dialog";
import { useQuery } from "@tanstack/react-query";
import { Cloud, Plug, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { Provider } from "./oauth";

const labels = { google: "Google Cloud", cloudflare: "Cloudflare" };
type Status = { provider: Provider; connected: boolean };
type Inventory = { items: { name: string; id: string }[]; truncated: boolean } | { error: string };

async function read<T>(path: string, method = "GET"): Promise<T> {
  const response = await fetch("/api/connections" + path, { method });
  if (!response.ok) throw new Error("Reload to check your connections.");
  return response.json();
}

function Account({ provider, connected }: Status) {
  const path = "/" + provider;
  const { data, isError } = useQuery({
    queryKey: ["connections", provider], queryFn: () => read<Inventory>(path + "/list", "POST"),
    enabled: connected, retry: false, gcTime: 0,
  });
  const failed = isError || (data && "error" in data);
  return <section className="border-t border-white/10 py-4">
    <div className="flex items-center gap-3">
      <Cloud className="size-5 text-neutral-400" />
      <div className="flex-1">
        <h3 className="font-medium">{labels[provider]}</h3>
        <p className="text-xs text-neutral-400">{provider === "google" ? "Project discovery" : "Account and Worker metadata"}</p>
      </div>
      <form method="post" action={"/api/connections" + path + (connected ? "/disconnect" : "/start")}>
        <button className="rounded-full bg-white/10 px-3 py-2 text-sm hover:bg-white/15">{connected ? "Disconnect" : "Connect"}</button>
      </form>
    </div>
    {connected && <div className="mt-3 text-sm text-neutral-300">
      {failed ? <p role="alert">Couldn’t read inventory. Check permissions or reconnect.</p>
        : !data || "error" in data ? "Checking access…"
        : <details>
          <summary className="cursor-pointer">{data.items.length}{data.truncated ? "+" : ""} {provider === "google" ? "projects" : "accounts"} visible</summary>
          <ul className="mt-2 max-h-40 overflow-auto text-xs">
            {data.items.map(item => <li key={item.id} className="break-all py-1">{item.name} <span className="text-neutral-400">{item.id}</span></li>)}
          </ul>
        </details>}
    </div>}
  </section>;
}

export function Connections() {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const url = new URL(location.href);
    if (!url.searchParams.has("connection")) return;
    setFailed(url.searchParams.get("connection") === "failed");
    setOpen(true);
    url.searchParams.delete("connection");
    history.replaceState(history.state, "", url);
  }, []);
  const status = useQuery({
    queryKey: ["connections"], queryFn: () => read<Status[]>(""), enabled: open, retry: false,
  });
  return <Dialog.Root open={open} onOpenChange={value => { setOpen(value); setFailed(false); }}>
    <Dialog.Trigger className="row" aria-label="Connections"><Plug />Connections</Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/60" />
      <Dialog.Popup className="fixed top-1/2 left-1/2 z-50 max-h-[90dvh] w-[min(28rem,92vw)] -translate-1/2 overflow-auto rounded-2xl border border-white/10 bg-[#202122] p-5 shadow-xl">
        <div className="flex items-center justify-between">
          <Dialog.Title className="text-lg font-semibold">Connections</Dialog.Title>
          <Dialog.Close render={<Button className="icon" aria-label="Close connections" />}><X /></Dialog.Close>
        </div>
        <Dialog.Description className="mt-1 mb-5 text-sm text-neutral-400">
          App chats can list your cloud targets. Connecting won’t deploy an app.
        </Dialog.Description>
        {failed && <p role="alert" className="pb-3 text-sm text-orange-200">Connection didn’t finish. Try again.</p>}
        {status.data?.map(item => <Account key={item.provider} {...item} />)}
        {status.isPending && <p>Loading…</p>}
        {status.error && <p role="alert">{status.error.message}</p>}
        <p className="text-xs text-neutral-400">Disconnect removes credentials from h8s. You can also revoke access in your provider’s settings.</p>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
