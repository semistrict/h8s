import type { QueryClient } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import {
  HeadContent,
  Link,
  Outlet,
  Scripts,
  createRootRouteWithContext,
} from "@tanstack/react-router";
import { BookOpenText, Globe2, LogIn, ShieldCheck } from "lucide-react";
import { getSessionFn } from "@/server/cluster";
import appCss from "@/styles.css?url";

export const Route = createRootRouteWithContext<{
  queryClient: QueryClient;
}>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "hallucin8s (h8s) — Multi-Cloud Markdown Control Plane" },
    ],
    links: [{ rel: "stylesheet", href: appCss }],
  }),
  component: RootDocument,
});

function RootDocument() {
  const sessionQuery = useQuery({
    queryKey: ["session"],
    queryFn: () => getSessionFn(),
  });

  const auth = sessionQuery.data;

  return (
    <html lang="en" className="dark">
      <head>
        <HeadContent />
      </head>
      <body className="min-h-screen bg-[#090b10] text-slate-100 antialiased">
        <header className="sticky top-0 z-20 border-b border-slate-800/80 bg-[#090b10]/90 backdrop-blur">
          <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-3.5">
            <div className="flex items-center gap-6">
              <Link to="/" className="flex items-center gap-2.5 font-mono text-sm font-bold tracking-tight">
                <span className="rounded bg-amber-400/15 px-2 py-0.5 text-amber-300 ring-1 ring-amber-400/30">
                  h8s
                </span>
                <span className="text-slate-100">hallucin8s</span>
              </Link>
              <nav className="flex items-center gap-1 text-sm">
                <Link
                  to="/"
                  className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-slate-300 hover:bg-slate-800/70 hover:text-white"
                  activeProps={{ className: "bg-slate-800/90 text-white" }}
                >
                  <Globe2 className="h-4 w-4 text-sky-400" />
                  Cluster
                </Link>
                <Link
                  to="/skills"
                  className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-slate-300 hover:bg-slate-800/70 hover:text-white"
                  activeProps={{ className: "bg-slate-800/90 text-white" }}
                >
                  <BookOpenText className="h-4 w-4 text-amber-400" />
                  Markdown Skills
                </Link>
              </nav>
            </div>

            <div className="flex items-center gap-3 text-xs">
              {auth?.user ? (
                <div className="flex items-center gap-2 rounded-full border border-slate-800 bg-slate-900/90 px-3 py-1">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                  <span className="font-mono text-slate-200">{auth.user.name}</span>
                  <span className="text-slate-500">({auth.user.provider})</span>
                  {auth.bouncerEnabled ? (
                    <a href="/auth/logout" className="ml-1 text-slate-400 hover:text-white">
                      Sign out
                    </a>
                  ) : null}
                </div>
              ) : auth?.bouncerEnabled ? (
                <a
                  href="/auth/login"
                  className="flex items-center gap-1.5 rounded-md bg-sky-500 px-3 py-1.5 font-medium text-slate-950 hover:bg-sky-400"
                >
                  <LogIn className="h-3.5 w-3.5" />
                  Sign in with Bouncer
                </a>
              ) : null}
            </div>
          </div>
        </header>

        <main className="mx-auto max-w-7xl px-6 py-8">
          <Outlet />
        </main>
        <Scripts />
      </body>
    </html>
  );
}
