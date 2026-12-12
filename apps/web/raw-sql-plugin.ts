import type { Plugin } from "vite";

/** Imports drizzle-kit `.sql` migration files and `skills/**\/*.md` files cleanly as raw strings. */
export function rawSqlPlugin(): Plugin {
  return {
    name: "h8s-raw-sql",
    transform(code, id) {
      if (id.endsWith(".sql")) {
        return {
          code: `export default ${JSON.stringify(code)};`,
          map: null,
        };
      }
      return null;
    },
  };
}
