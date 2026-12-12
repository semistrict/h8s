import { Button } from "@base-ui/react/button";
import { Dialog } from "@base-ui/react/dialog";
import { useQuery } from "@tanstack/react-query";
import { Cloud, Plug, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { Provider } from "./oauth";

const labels = { github: "GitHub", google: "Google Cloud", cloudflare: "Cloudflare" };
const descriptions = { github: "Selected repositories and fork sync", google: "Project discovery", cloudflare: "Account and Worker metadata" };
const nouns = { github: "repository", google: "project", cloudflare: "account" };
const plurals = { github: "repositories", google: "projects", cloudflare: "accounts" };
const failures = new Map([
  ["account", "Sign in to GitHub with the semistrict account."],
  ["expired", "The sign-in window expired. Choose Connect to start again."],
  ["stale", "This sign-in link is no longer active. Use the latest tab or choose Connect again."],
  ["denied", "Access wasn’t granted. You can reconnect when you’re ready."],
  ["provider", "The provider couldn’t authorize this request. Check the account and app permissions."],
  ["client", "The provider rejected the h8s client configuration. The operator needs to check the OAuth client."],
  ["grant", "The provider rejected the authorization code. Choose Connect for a new code."],
  ["exchange", "h8s couldn’t complete the token exchange. Choose Connect to retry."],
]);
type Status = { provider: Provider; connected: boolean };
type Inventory = { items: { name: string; id: string }[]; truncated: boolean } | { error: string };

async function read<T>(path: string, method = "GET"): Promise<T> {
  const response = await fetch("/api/connections" + path, { method });
  if (!response.ok && response.status !== 502) throw new Error("Reload to check your connections.");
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
        <p className="text-xs text-neutral-400">{descriptions[provider]}</p>
      </div>
      <form method="post" action={"/api/connections" + path + (connected ? "/disconnect" : "/start")}>
        <button className="rounded-full bg-white/10 px-3 py-2 text-sm hover:bg-white/15">{connected ? "Disconnect" : "Connect"}</button>
      </form>
    </div>
    {provider === "github" && <a className="mt-2 inline-block text-xs text-orange-200 hover:underline" href="https://github.com/apps/h8s-semistrict/installations/new">
      {connected ? "Manage repositories on GitHub" : "Install on GitHub and select repositories first"}
    </a>}
    {connected && <div className="mt-3 text-sm text-neutral-300">
      {failed ? <p role="alert">{data && "error" in data ? data.error : "Couldn’t read inventory. Check permissions or reconnect."}</p>
        : !data || "error" in data ? "Checking access…"
        : <details>
          <summary className="cursor-pointer">{data.items.length}{data.truncated ? "+" : ""} {data.items.length === 1 ? nouns[provider] : plurals[provider]} visible</summary>
          <ul className="mt-2 max-h-40 overflow-auto text-xs">
            {data.items.map(item => <li key={item.id} className="break-all py-1">{item.name} <span className="text-neutral-400">{item.id}</span></li>)}
          </ul>
        </details>}
    </div>}
  </section>;
}

export function Connections() {
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<string>();
  useEffect(() => {
    const url = new URL(location.href);
    if (!url.searchParams.has("connection")) return;
    const name = url.searchParams.get("connection");
    const error = url.searchParams.get("connection_error");
    if (name === "failed") setFailure("Connection didn’t finish. Choose Connect to try again.");
    if ((name === "google" || name === "cloudflare" || name === "github") && error) {
      setFailure(labels[name] + " — " + (failures.get(error) ?? "Connection didn’t finish."));
    }
    setOpen(true);
    url.searchParams.delete("connection");
    url.searchParams.delete("connection_error");
    history.replaceState(history.state, "", url);
  }, []);
  const status = useQuery({
    queryKey: ["connections"], queryFn: () => read<Status[]>(""), enabled: open, retry: false,
  });
  return <Dialog.Root open={open} onOpenChange={value => { setOpen(value); setFailure(undefined); }}>
    <Dialog.Trigger className="row" aria-label="Connections"><Plug />Connections</Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Backdrop className="fixed inset-0 z-40 bg-black/60" />
      <Dialog.Popup className="fixed top-1/2 left-1/2 z-50 max-h-[90dvh] w-[min(28rem,92vw)] -translate-1/2 overflow-auto rounded-2xl border border-white/10 bg-[#202122] p-5 shadow-xl">
        <div className="flex items-center justify-between">
          <Dialog.Title className="text-lg font-semibold">Connections</Dialog.Title>
          <Dialog.Close render={<Button className="icon" aria-label="Close connections" />}><X /></Dialog.Close>
        </div>
        <Dialog.Description className="mt-1 mb-5 text-sm text-neutral-400">
          App chats can inspect selected repositories and list cloud targets. Connecting won’t sync or deploy an app.
        </Dialog.Description>
        {failure && <p role="alert" className="pb-3 text-sm text-orange-200">{failure}</p>}
        {status.data?.map(item => <Account key={item.provider} {...item} />)}
        {status.isPending && <p>Loading…</p>}
        {status.error && <p role="alert">{status.error.message}</p>}
        <p className="text-xs text-neutral-400">Disconnect removes credentials from h8s. You can also revoke access in your provider’s settings.</p>
      </Dialog.Popup>
    </Dialog.Portal>
  </Dialog.Root>;
}
