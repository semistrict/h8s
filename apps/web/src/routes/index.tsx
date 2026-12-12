import { Connections } from "@/connections/dialog";
import { Button } from "@base-ui/react/button";
import { Dialog } from "@base-ui/react/dialog";
import { Input } from "@base-ui/react/input";
import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { Archive, Eye, Layers3, Lock, LogOut, Menu, PanelLeft, Plus, Search, Users, X } from "lucide-react";
import { useEffect, useState } from "react";
import { AppIcon } from "@/apps/icon";
import { listApps, post } from "@/chat/api";
import { OrganizationSetup } from "@/chat/organization";
import { Conversation } from "@/chat/conversation";
import { getSessionFn } from "@/server/cluster";

export const Route = createFileRoute("/")({ component: Chat });

function Chat() {
  const [selected, setSelected] = useState<string>();
  const [draft, setDraft] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [privateDraft, setPrivateDraft] = useState(false);
  const { data: session, error } = useQuery({
    queryKey: ["session"], queryFn: () => getSessionFn(), refetchInterval: 60_000,
  });
  const user = session?.user;
  const canWrite = !!user?.canWrite;
  const org = user?.orgName || user?.orgId;
  const apps = useQuery({
    queryKey: ["apps", user?.sub, user?.orgId, canWrite], queryFn: listApps, enabled: !!user,
    refetchInterval: user?.orgId ? 5_000 : 15_000,
  });
  useEffect(() => {
    const sync = () => setSelected(location.hash.slice(1) || undefined);
    sync();
    window.addEventListener("hashchange", sync);
    return () => window.removeEventListener("hashchange", sync);
  }, []);

  const id = canWrite ? selected : apps.data?.find((app) => app.id === selected)?.id ?? apps.data?.[0]?.id;

  function select(next?: string) {
    setOpen(false);
    setFilter("");
    if (!next) {
      setDraft((n) => n + 1);
      setPrivateDraft(false);
    }
    if (next !== id) {
      history.pushState(null, "", next ? "#" + next : "/");
      setSelected(next);
    }
  }

  const archive = useMutation({
    mutationFn: (appId: string) => post({ type: "archive", id: appId }),
    onSuccess: ({ id: archived }) => {
      if (id === archived) select();
      void apps.refetch();
    },
  });
  const share = useMutation({
    mutationFn: (action: { id: string; shareWith: string | null }) => post({ type: "share", ...action }),
    onSuccess: () => apps.refetch(),
  });
  const current = apps.data?.find((app) => app.id === id);
  const readOnly = !canWrite || !!current?.readOnly;
  const shareWith = !id && !privateDraft ? user?.orgId : undefined;
  const shared = current?.shared ?? !!shareWith;
  function toggleSharing() {
    if (!id) return setPrivateDraft(!privateDraft);
    if (shared) return share.mutate({ id, shareWith: null });
    if (user?.orgId && window.confirm(`Share the full history and future messages of this app with everyone in ${org}? They will have view-only access.`)) {
      share.mutate({ id, shareWith: user.orgId });
    }
  }
  const matches = apps.data?.filter((app) => app.name.toLowerCase().includes(filter.trim().toLowerCase()));
  const sidebar = (
    <div className="flex h-full w-68 flex-col bg-[#151617] p-3">
      <div className="mb-5 flex h-10 items-center gap-2 px-2">
        <Layers3 className="size-6 text-orange-400" strokeWidth={2.4} />
        <span className="text-lg font-semibold tracking-tight">h8s</span>
        <Button aria-label="Close sidebar" className="icon ml-auto" onClick={() => open ? setOpen(false) : setCollapsed(true)}>
          {open ? <X /> : <PanelLeft />}
        </Button>
      </div>
      {canWrite && <Button className="row bg-white/[.07] font-medium" onClick={() => select()}><Plus />Add app</Button>}
      <label className="row mt-1">
        <Search />
        <Input aria-label="Search apps" placeholder="Search apps" className="min-w-0 flex-1 outline-none placeholder:text-neutral-400" value={filter} onValueChange={setFilter} />
      </label>
      <h2 className="mt-7 mb-2 px-3 text-xs font-medium text-neutral-500">{filter ? "Results" : "Applications"}</h2>
      <nav aria-label="Applications" className="min-h-0 flex-1 overflow-auto">
        {matches?.map((app) => (
          <Button key={app.id} aria-current={id === app.id ? "page" : undefined}
            className="row w-full text-left aria-current:bg-white/10" onClick={() => select(app.id)}>
            <AppIcon app={app} /><span className="truncate">{app.name}</span>
            {app.readOnly && <Eye aria-label="View only" className="text-neutral-500" />}
            {app.monitoring && app.site && <span
              className={`ml-auto size-2 shrink-0 rounded-full ${app.site.status && app.site.status < 400 ? "bg-emerald-400" : "bg-orange-400"}`}
              title={`${app.site.status ? "HTTP " + app.site.status : "Unreachable"} · Checked ${new Date(app.site.checkedAt).toLocaleTimeString()}`}
              role="img" aria-label={app.site.status ? "HTTP " + app.site.status : "Unreachable"} />}
          </Button>
        ))}
        {!matches?.length && <p className="px-3 py-2 text-sm text-neutral-500">
          {apps.error ? apps.error.message : apps.isPending ? "Loading…" : filter ? "No matching apps" : "No apps yet"}
        </p>}
      </nav>
      {canWrite && user?.appAdmin && !user.orgId && <OrganizationSetup />}
      {canWrite && session?.bouncerEnabled && <Connections />}
      {session?.user && <div className="mt-2 flex items-center gap-3 border-t border-white/8 px-2 pt-4 pb-1 text-sm">
        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-orange-200 text-sm font-semibold text-orange-950">
          {session.user.name.slice(0, 1).toUpperCase()}
        </span>
        <div className="min-w-0">
          <div className="truncate">{session.user.name}</div>
          {org && <div className="truncate text-xs text-neutral-400">{org}</div>}
        </div>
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
            <Dialog.Title className="sr-only">Applications</Dialog.Title>{sidebar}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 shrink-0 items-center gap-2 px-4 sm:px-6">
          <Button className="icon md:hidden" aria-label="Open apps" onClick={() => setOpen(true)}><Menu /></Button>
          {collapsed && <Button className="icon hidden md:grid" aria-label="Open sidebar" onClick={() => setCollapsed(false)}><PanelLeft /></Button>}
          {current ? <>
            <AppIcon key={current.id} app={current} />
            <span className="truncate font-medium tracking-tight">{current.name}</span>
            {current.revision && <code title={current.revision} className="hidden text-xs text-neutral-400 sm:block">{current.revision.slice(0, 7)}</code>}
            {current.blocker && <span className="truncate text-xs text-neutral-400" title={current.blocker}>
              {current.blocker.split(". ")[0]}
            </span>}
          </> : <span className="font-medium tracking-tight">{id || !canWrite ? "h8s" : "New app"}</span>}
          {session?.simulated && <span className="ml-1 rounded-md bg-orange-300/10 px-2 py-1 text-xs text-orange-200">Simulator</span>}
          <div className="ml-auto flex shrink-0 items-center">
            {readOnly && user && <span className="flex items-center gap-2 text-sm text-neutral-400"><Eye className="size-4" />View only</span>}
            {share.isError && <span role="alert" className="text-sm text-orange-200">{share.error.message}</span>}
            {!readOnly && (current || !id) && (org || shared) && <Button className="row" onClick={toggleSharing}
              aria-pressed={shared} disabled={share.isPending}
              title={shared ? "Make private" : `Share with ${org}`}>
              {shared ? <Users /> : <Lock />}
              <span className="max-w-36 truncate">{shared ? (id ? "Shared" : org) : "Private"}</span>
            </Button>}
            {archive.isError && <span role="alert" className="text-sm text-orange-200">{archive.error.message}</span>}
            {current && !readOnly && <Button className="icon" aria-label="Archive app" title="Archive app without stopping workloads"
              disabled={archive.isPending} onClick={() => archive.mutate(current.id)}><Archive /></Button>}
            {canWrite && <Button className={collapsed ? "icon" : "icon md:hidden"} aria-label="Add app" onClick={() => select()}><Plus /></Button>}
          </div>
        </header>
        {!user || (id && apps.isPending) || (!canWrite && !current) ?
          <div className="m-auto px-6 text-center text-neutral-400">
            {error?.message ?? apps.error?.message ?? (apps.isPending ? "Loading…" : "No shared applications yet")}
          </div> :
          <Conversation key={JSON.stringify([user.sub, user.orgId, id ?? draft, readOnly])} id={id}
            cursor={current && `${current.cursor}/${current.updatedAt}`} appName={current?.name}
            readOnly={readOnly} shareWith={shareWith} orgName={org} onCreated={select} />}
      </main>
    </div>
  );
}
