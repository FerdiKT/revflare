// Security log (10 Dec 2026, docs/security.md): sign-ins and their failures, password changes, the second factor, API
// keys and pairing codes. Users read their own events (GET /api/v1/me/security-log); instance admins read all
// (GET /api/v1/admin/audit-log). Kept 180 days (nightly cleanup in worker/lib/cron.ts). Writing never fails the request.
import type { AuditEntry } from "../../shared/types";
import type { Ctx } from "./auth";
import type { Db } from "./db";
import { newId, now } from "./util";

export type AuditAction =
  | "login.success"
  | "login.fail"
  | "login.mfa_fail"
  | "password.change"
  | "password.fail"
  | "mfa.setup"
  | "mfa.enable"
  | "mfa.replace"
  | "mfa.disable"
  | "mfa.recovery"
  | "mfa.recovery_used"
  | "mfa.fail"
  | "apikey.create"
  | "apikey.delete"
  | "pairing.create"
  | "device.pair";

export const AUDIT_RETENTION_MS = 180 * 86_400_000;

/** Who did it: "session", "device", "api_key:<id>", or "anonymous" for sign-in attempts. */
function actorOf(c: Ctx): string {
  const auth = c.get("auth");
  if (auth === "api_key") return `api_key:${c.get("apiKeyId")}`;
  return auth ?? "anonymous";
}

export async function audit(c: Ctx, action: AuditAction, userId: string | null, data?: Record<string, unknown>): Promise<void> {
  try {
    await c.var.db
      .prepare("INSERT INTO audit_log (id, at, user_id, actor, action, ip, user_agent, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(
        newId("aud_"),
        now(),
        userId,
        actorOf(c),
        action,
        c.req.header("cf-connecting-ip") ?? null,
        (c.req.header("user-agent") ?? "").slice(0, 200) || null,
        data ? JSON.stringify(data) : null,
      )
      .run();
  } catch (err) {
    console.error("audit log write failed", err);
  }
}

interface AuditRow {
  id: string;
  at: number;
  user_id: string | null;
  actor: string | null;
  action: string;
  ip: string | null;
  user_agent: string | null;
  data: string | null;
}

function toAuditEntry(r: AuditRow): AuditEntry {
  let data: Record<string, unknown> | null = null;
  try {
    data = r.data ? JSON.parse(r.data) : null;
  } catch {
    data = null;
  }
  return { id: r.id, at: r.at, userId: r.user_id, actor: r.actor, action: r.action, ip: r.ip, userAgent: r.user_agent, data };
}

export async function listAudit(db: Db, opts: { userId?: string; before?: number; limit?: number }): Promise<AuditEntry[]> {
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 50) || 50, 1), 200);
  const where = ["at < ?"];
  const binds: unknown[] = [opts.before && opts.before > 0 ? opts.before : Number.MAX_SAFE_INTEGER];
  if (opts.userId) {
    where.push("user_id = ?");
    binds.push(opts.userId);
  }
  const { results } = await db
    .prepare(`SELECT * FROM audit_log WHERE ${where.join(" AND ")} ORDER BY at DESC LIMIT ?`)
    .bind(...binds, limit)
    .all<AuditRow>();
  return results.map(toAuditEntry);
}
