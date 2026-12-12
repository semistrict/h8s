import { resolve } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import babel from "@rolldown/plugin-babel";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact, { reactCompilerPreset } from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { rawSqlPlugin } from "./raw-sql-plugin";

export default defineConfig({
  resolve: {
    alias: {
      "@": resolve(import.meta.dirname, "src"),
    },
  },
  plugins: [
    rawSqlPlugin(),
    cloudflare({
      viteEnvironment: { name: "ssr" },
      ...(process.env.H8S_DEV_STATE ? { persistState: { path: process.env.H8S_DEV_STATE } } : {}),
    }),
    tailwindcss(),
    tanstackStart(),
    babel({
      presets: [reactCompilerPreset()],
    }),
    viteReact(),
  ],
});
