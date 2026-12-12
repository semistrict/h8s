import { defineConfig } from "drizzle-kit";

export default defineConfig({
  out: "./drizzle/region",
  schema: "./src/db/region/schema.ts",
  dialect: "sqlite",
  driver: "durable-sqlite",
});
