import { defineConfig } from "drizzle-kit";

export default defineConfig({
  out: "./drizzle/global",
  schema: "./src/db/global/schema.ts",
  dialect: "sqlite",
  driver: "durable-sqlite",
});
