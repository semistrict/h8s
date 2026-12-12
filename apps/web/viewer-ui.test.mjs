import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

test("viewers can browse a shared app without composer, agent controls or account management", async t => {
  const dir = await mkdtemp(join(import.meta.dirname, "node_modules/.viewer-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outfile = join(dir, "chat.mjs");
  await build({
    entryPoints: ["src/routes/index.tsx"], absWorkingDir: import.meta.dirname, outfile,
    bundle: true, packages: "external", format: "esm", platform: "node",
    plugins: [{
      name: "session-fixture",
      setup(build) {
        build.onLoad({ filter: /\/server\/cluster\.ts$/ }, () => ({ contents: "export function getSessionFn() {}" }));
      },
    }],
  });
  const { Route } = await import(outfile);
  function render(canWrite, apps) {
    const client = new QueryClient();
    const user = { sub: "colleague", name: "Colleague", canWrite, orgId: "org", orgName: "Example" };
    client.setQueryData(["session"], { user, bouncerEnabled: true });
    client.setQueryData(["apps", user.sub, user.orgId, canWrite], apps);
    return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(Route.options.component)));
  }
  const viewer = render(false, [{ id: "1", name: "Inventory", shared: true, readOnly: true }]);
  assert.match(viewer, /Inventory/);
  assert.match(viewer, /View only/);
  assert.match(viewer, /Search apps/);
  assert.match(viewer, /Loading conversation/);
  assert.doesNotMatch(viewer, /textarea|Message h8s|Send message|Stop response|Add app|Archive app|Connections|Make private/);
  assert.match(render(false, []), /No shared applications yet/);
  const owner = render(true, []);
  assert.match(owner, /Message h8s/);
  assert.match(owner, /Add app/);
});
