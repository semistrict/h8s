import { DurableObject } from "cloudflare:workers";
import type { AuditEvent } from "../audit";

export class AuditDO extends DurableObject {
  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL
    )`);
  }

  append(event: AuditEvent) {
    this.ctx.storage.sql.exec("INSERT INTO events (at, event) VALUES (?, ?)", Date.now(), JSON.stringify(event));
  }

  recent(before = Number.MAX_SAFE_INTEGER) {
    const rows = this.ctx.storage.sql.exec<{ seq: number; at: number; event: string }>(
      "SELECT seq, at, event FROM events WHERE seq < ? ORDER BY seq DESC LIMIT 100", before,
    );
    return rows.toArray().map(({ seq, at, event }) => ({ seq, at, ...JSON.parse(event) as AuditEvent }));
  }
}
