import { Button } from "@base-ui/react/button";
import { Dialog } from "@base-ui/react/dialog";
import { Input } from "@base-ui/react/input";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Layers3, LogOut, Menu, PanelLeft, Search, SquarePen, X } from "lucide-react";
import { useEffect, useState } from "react";
import { listThreads } from "@/chat/api";
import { Conversation } from "@/chat/conversation";
import { getSessionFn } from "@/server/cluster";

export const Route = createFileRoute("/")({ component: Chat });

function Chat() {
  const [id, setId] = useState<string>();
  const [draft, setDraft] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const { data: session } = useQuery({ queryKey: ["session"], queryFn: () => getSessionFn() });
  const threads = useQuery({ queryKey: ["threads"], queryFn: listThreads, enabled: typeof window !== "undefined" });
  useEffect(() => {
    const sync = () => setId(location.hash.slice(1) || undefined);
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  function select(next?: string) {
    setOpen(false);
    setFilter("");
    if (!next) setDraft((n) => n + 1);
    if (next !== id) {
      history.pushState(null, "", next ? "#" + next : "/");
      setId(next);
    }
  }

  const matches = threads.data?.filter((thread) => thread.title.toLowerCase().includes(filter.trim().toLowerCase()));
  const sidebar = (
    <div className="flex h-full w-68 flex-col bg-[#151617] p-3">
      <div className="mb-5 flex h-10 items-center gap-2 px-2">
        <Layers3 className="size-6 text-orange-400" strokeWidth={2.4} />
        <span className="text-lg font-semibold tracking-tight">h8s</span>
        <Button aria-label="Close sidebar" className="icon ml-auto" onClick={() => open ? setOpen(false) : setCollapsed(true)}>
          {open ? <X /> : <PanelLeft />}
        </Button>
      </div>
      <Button className="row bg-white/[.07] font-medium" onClick={() => select()}><SquarePen />New chat</Button>
      <label className="row mt-1">
        <Search />
        <Input aria-label="Search chats" placeholder="Search chats" className="min-w-0 flex-1 outline-none placeholder:text-neutral-400" value={filter} onValueChange={setFilter} />
      </label>
      <h2 className="mt-7 mb-2 px-3 text-xs font-medium text-neutral-500">{filter ? "Results" : "Recent chats"}</h2>
      <nav aria-label="Chat history" className="min-h-0 flex-1 overflow-auto">
        {matches?.map((thread) => (
          <Button key={thread.id} aria-current={id === thread.id ? "page" : undefined}
            className="row w-full text-left aria-current:bg-white/10" onClick={() => select(thread.id)}>
            <span className="truncate">{thread.title}</span>
          </Button>
        ))}
        {!matches?.length && <p className="px-3 py-2 text-sm text-neutral-500">
          {threads.error ? threads.error.message : threads.isPending ? "Loading…" : filter ? "No matching chats" : "No conversations yet"}
        </p>}
      </nav>
      {session?.user && <div className="mt-2 flex items-center gap-3 border-t border-white/8 px-2 pt-4 pb-1 text-sm">
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-orange-200 text-sm font-semibold text-orange-950">
          {session.user.name.slice(0, 1).toUpperCase()}
        </span>
        <span className="truncate">{session.user.name}</span>
        {session.bouncerEnabled && <a className="icon ml-auto" aria-label="Sign out" href="/auth/logout"><LogOut /></a>}
      </div>}
    </div>
  );

  return (
    <div className="flex h-dvh overflow-hidden">
      {!collapsed && <aside className="hidden md:block">{sidebar}</aside>}
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-20 bg-black/60" />
          <Dialog.Popup className="fixed inset-y-0 left-0 z-30 transition-transform data-starting-style:-translate-x-full data-ending-style:-translate-x-full">
            <Dialog.Title className="sr-only">Chats</Dialog.Title>{sidebar}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 shrink-0 items-center gap-2 px-4 sm:px-6">
          <Button className="icon md:hidden" aria-label="Open chats" onClick={() => setOpen(true)}><Menu /></Button>
          {collapsed && <Button className="icon hidden md:grid" aria-label="Open sidebar" onClick={() => setCollapsed(false)}><PanelLeft /></Button>}
          <span className="font-medium tracking-tight">h8s <span className="font-normal text-neutral-400">Operator</span></span>
          {session?.simulated && <span className="ml-1 rounded-md bg-orange-300/10 px-2 py-1 text-xs text-orange-200">Simulator</span>}
          <Button className="icon ml-auto" aria-label="Start a new chat" onClick={() => select()}><SquarePen /></Button>
        </header>
        <Conversation key={id ?? draft} id={id} onCreated={select} />
      </main>
    </div>
  );
}
