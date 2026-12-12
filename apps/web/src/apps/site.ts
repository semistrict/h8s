import { publicSite, type Site } from "./model";

// Read only the start of the home page. Page content never enters the model context.
async function findIcon(response: Response, page: URL) {
  let icon: string | undefined;
  let touchIcon: string | undefined;
  const html = new HTMLRewriter().on("link[rel][href]", {
    element(element) {
      const rel = element.getAttribute("rel")!.toLowerCase().split(/\s+/);
      if (!rel.includes("icon") && !rel.includes("apple-touch-icon")) return;
      try {
        const url = new URL(element.getAttribute("href")!, page);
        if (url.href.length > 2048) return;
        publicSite(url.href);
        if (rel.includes("icon")) icon ??= url.href;
        else touchIcon ??= url.href;
      } catch { /* Skip malformed links and inline data. */ }
    },
  }).transform(response);
  const reader = html.body?.getReader();
  if (!reader) return;
  try {
    let bytes = 0;
    while (!icon && bytes < 128 * 1024) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
    }
    return icon ?? touchIcon;
  } finally {
    await reader.cancel();
  }
}

export async function inspectSite(input: string): Promise<Site> {
  let page = publicSite(input);
  const site: Site = { origin: page.origin, icon: null, status: null, checkedAt: Date.now() };
  const signal = AbortSignal.timeout(7500);
  try {
    for (let redirects = 0; redirects <= 3; redirects++) {
      const response = await fetch(page, { redirect: "manual", signal });
      site.status = response.status;
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        const next = new URL(location, page);
        // An identity provider's sign-in page is not the app.
        if (publicSite(next.href).hostname.replace(/^www\./, "") !== page.hostname.replace(/^www\./, "")) break;
        page = next;
        continue;
      }
      if (response.ok && response.headers.get("content-type")?.includes("text/html")) {
        site.icon = await findIcon(response, page) ?? null;
      } else {
        await response.body?.cancel();
      }
      break;
    }
  } catch { /* Keep the configured origin even while DNS or TLS is pending. */ }
  site.icon ??= new URL("/favicon.ico", page).href;
  return site;
}
