// Two-step verification (10 Dec 2026, docs/security.md; ported from Studioflare's CEO second factor, studioflare
// 3a88b6a, as in Postflare 4d9ec60): a TOTP authenticator (RFC 6238: HMAC-SHA1, 6 digits, 30 s steps, ±1 step of clock
// drift) plus 10 single-use recovery codes, per user. OFF until the user turns it on (Settings → Account → Two-step
// verification: setup → enable with a code). Then:
//   - password sign-in (web /auth/login and the iOS app's /auth/device) and sign-in links need a code (`otp`),
//   - every other web session and iOS device of the user is signed out when it is turned on.
// API keys (CLI, MCP, Adsflare), QR pairing codes made from a signed-in web session and "sign in with the app" keep
// working as before. The secret is encrypted with encryptJson (AES-GCM under SECRET_KEY). A code is accepted once
// (last_step, conditional UPDATE). Wrong codes are throttled per user (MFA_MAX_FAILURES per 15 minutes). Lost phone +
// recovery codes: an instance admin turns it off for the user (DELETE /api/v1/admin/users/:id/mfa).
import type { MfaStatus } from "../../shared/types";
import { audit } from "./audit";
import type { Ctx } from "./auth";
import { decryptJson, encryptJson } from "./crypto";
import type { Db } from "./db";
import { getSetting, setSetting } from "./settings";
import { now, parseJson, sha256Hex } from "./util";

export const MFA_STEP_SECONDS = 30;
export const MFA_DIGITS = 6;
export const MFA_MAX_FAILURES = 10;
export const MFA_FAILURE_WINDOW_MS = 15 * 60_000;
export const RECOVERY_CODES = 10;
const ISSUER = "Revflare";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Uint8Array {
  const clean = s.toUpperCase().replace(/[\s=-]/g, "");
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of clean) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error("Invalid base32");
    value = ((value << 5) | i) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** RFC 4226 HOTP value of one counter. */
export async function hotp(secret: Uint8Array, counter: number, digits = MFA_DIGITS): Promise<string> {
  const msg = new Uint8Array(8);
  let c = counter;
  for (let i = 7; i >= 0; i--) {
    msg[i] = c & 255;
    c = Math.floor(c / 256);
  }
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const h = new Uint8Array(await crypto.subtle.sign("HMAC", key, msg));
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 127) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, "0");
}

export const stepOf = (t = now()) => Math.floor(t / 1000 / MFA_STEP_SECONDS);

/** The matching step within ±1 of `t`, or null. */
export async function matchTotp(secret: Uint8Array, code: string, t = now()): Promise<number | null> {
  const s = stepOf(t);
  for (const step of [s, s - 1, s + 1]) if (timingSafeEqual(await hotp(secret, step), code)) return step;
  return null;
}

const encryptSecret = (env: Env, db: Db, secret: Uint8Array) => encryptJson(env, db, { s: base32Encode(secret) });
const decryptSecret = async (env: Env, db: Db, enc: string) => base32Decode((await decryptJson<{ s: string }>(env, db, enc)).s);

// --- state ------------------------------------------------------------------------------------------------------

interface MfaRow {
  user_id: string;
  secret_enc: string;
  status: "pending" | "active";
  last_step: number;
  next_secret_enc: string | null;
  created_at: number;
  enabled_at: number | null;
}

async function mfaRow(db: Db, userId: string): Promise<MfaRow | null> {
  return db.prepare("SELECT * FROM user_mfa WHERE user_id = ?").bind(userId).first<MfaRow>();
}

export async function mfaEnabled(db: Db, userId: string): Promise<boolean> {
  return (await mfaRow(db, userId))?.status === "active";
}


export async function mfaStatus(db: Db, userId: string): Promise<MfaStatus> {
  const row = await mfaRow(db, userId);
  const active = row?.status === "active";
  const left = active
    ? ((await db.prepare("SELECT COUNT(*) AS n FROM user_mfa_recovery WHERE user_id = ? AND used_at IS NULL").bind(userId).first<{ n: number }>())?.n ?? 0)
    : 0;
  return { enabled: active, pending: row?.status === "pending" || !!row?.next_secret_enc, enabledAt: row?.enabled_at ?? null, recoveryLeft: left };
}

/** Starts (or restarts) enrollment: a new pending secret. Replacing an active one needs a valid code (route). */
export async function startSetup(c: Ctx, userId: string, email: string): Promise<{ secret: string; otpauth: string }> {
  const db = c.var.db;
  const secret = crypto.getRandomValues(new Uint8Array(20));
  const enc = await encryptSecret(c.env, db, secret);
  const row = await mfaRow(db, userId);
  if (row?.status === "active") {
    // New phone: the new secret waits until confirmed; the old one keeps working.
    await db.prepare("UPDATE user_mfa SET next_secret_enc = ? WHERE user_id = ?").bind(enc, userId).run();
  } else {
    await db.prepare("INSERT OR REPLACE INTO user_mfa (user_id, secret_enc, status, created_at) VALUES (?, ?, 'pending', ?)").bind(userId, enc, now()).run();
  }
  const b32 = base32Encode(secret);
  const label = encodeURIComponent(`${ISSUER}:${email}`);
  return { secret: b32, otpauth: `otpauth://totp/${label}?secret=${b32}&issuer=${ISSUER}&algorithm=SHA1&digits=${MFA_DIGITS}&period=${MFA_STEP_SECONDS}` };
}

function newRecoveryCode(): string {
  const s = base32Encode(crypto.getRandomValues(new Uint8Array(8))).slice(0, 10).toLowerCase();
  return `${s.slice(0, 5)}-${s.slice(5)}`;
}

const normRecovery = (code: string) => code.toLowerCase().replace(/[^a-z2-7]/g, "");
const recoveryHash = (code: string) => sha256Hex(`recovery:${normRecovery(code)}`);

async function newRecoveryCodes(db: Db, userId: string): Promise<string[]> {
  const t = now();
  const codes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
  const hashes = await Promise.all(codes.map(recoveryHash));
  await db.batch([
    db.prepare("DELETE FROM user_mfa_recovery WHERE user_id = ?").bind(userId),
    ...hashes.map((h) => db.prepare("INSERT INTO user_mfa_recovery (user_id, hash, created_at) VALUES (?, ?, ?)").bind(userId, h, t)),
  ]);
  return codes;
}

export type MfaError = { error: string; status: 400 | 401 | 409 | 429 };

/**
 * Confirms enrollment with a code of the pending secret → active. A first enable returns new recovery codes (shown
 * once) and signs out the user's other sessions and devices (`keepSessionId` stays: it just proved the code).
 */
export async function enableMfa(c: Ctx, userId: string, code: string, keepSessionId: string | null): Promise<{ recoveryCodes: string[]; replaced: boolean } | MfaError> {
  const env = c.env;
  const db = c.var.db;
  const throttled = await throttledError(db, userId);
  if (throttled) return throttled;
  const cur = await mfaRow(db, userId);
  const replacing = cur?.status === "active";
  const pendingEnc = replacing ? cur!.next_secret_enc : cur?.status === "pending" ? cur.secret_enc : null;
  if (!cur || !pendingEnc) return { error: "Start the setup first", status: 409 };
  const step = await matchTotp(await decryptSecret(env, db, pendingEnc), code.replace(/\s/g, ""));
  if (step === null) {
    await recordFailure(db, userId);
    await audit(c, "mfa.fail", userId, { during: "enable" });
    return { error: "Wrong code. Check that your phone's clock is set automatically.", status: 400 };
  }
  const t = now();
  await db.batch([
    db.prepare("UPDATE user_mfa SET secret_enc = ?, next_secret_enc = NULL, status = 'active', last_step = ?, enabled_at = ? WHERE user_id = ?").bind(
      pendingEnc,
      step,
      t,
      userId,
    ),
    // Sessions and app devices signed in without the factor end (the caller's own session stays).
    ...(replacing
      ? []
      : [
          db.prepare("DELETE FROM devices WHERE user_id = ? AND (session_id IS NULL OR session_id IS NOT ?)").bind(userId, keepSessionId),
          db.prepare("DELETE FROM sessions WHERE user_id = ? AND id IS NOT ?").bind(userId, keepSessionId),
          db.prepare("DELETE FROM pairing_codes WHERE user_id = ?").bind(userId),
          db.prepare("DELETE FROM magic_links WHERE user_id = ?").bind(userId),
        ]),
  ]);
  const recoveryCodes = replacing ? [] : await newRecoveryCodes(db, userId);
  await audit(c, replacing ? "mfa.replace" : "mfa.enable", userId);
  return { recoveryCodes, replaced: replacing };
}

export async function disableMfa(c: Ctx, userId: string, by?: string): Promise<void> {
  const db = c.var.db;
  await db.batch([
    db.prepare("DELETE FROM user_mfa WHERE user_id = ?").bind(userId),
    db.prepare("DELETE FROM user_mfa_recovery WHERE user_id = ?").bind(userId),
  ]);
  await audit(c, "mfa.disable", userId, by ? { by } : undefined);
}

export async function regenerateRecovery(c: Ctx, userId: string): Promise<string[]> {
  const codes = await newRecoveryCodes(c.var.db, userId);
  await audit(c, "mfa.recovery", userId);
  return codes;
}

// --- verification -----------------------------------------------------------------------------------------------

type Failures = { n: number; until: number };
const failKey = (userId: string) => `mfa_fail:${userId}`;

async function recordFailure(db: Db, userId: string) {
  const f = parseJson<Failures>(await getSetting(db, failKey(userId)), { n: 0, until: 0 });
  const n = (f.until > Date.now() ? f.n : 0) + 1;
  await setSetting(db, failKey(userId), JSON.stringify({ n, until: Date.now() + MFA_FAILURE_WINDOW_MS }));
}

async function throttledError(db: Db, userId: string): Promise<MfaError | null> {
  const f = parseJson<Failures>(await getSetting(db, failKey(userId)), { n: 0, until: 0 });
  return f.n >= MFA_MAX_FAILURES && f.until > Date.now()
    ? { error: `Too many wrong codes. Try again in ${MFA_FAILURE_WINDOW_MS / 60_000} minutes.`, status: 429 }
    : null;
}

export type OtpResult = { ok: true; via: "none" | "totp" | "recovery" } | ({ ok: false } & MfaError);

/**
 * Checks a code against the user's active factor: a TOTP code (accepted once per step) or an unused recovery code
 * (spent). Wrong codes count towards the per-user throttle and are logged once (login.mfa_fail during sign-in, else mfa.fail). `{ok: true, via: "none"}` when the factor is off.
 */
export async function verifyOtp(c: Ctx, userId: string, code: unknown, during?: "login" | "email_link"): Promise<OtpResult> {
  const env = c.env;
  const db = c.var.db;
  const row = await mfaRow(db, userId);
  if (!row || row.status !== "active") return { ok: true, via: "none" };
  const throttled = await throttledError(db, userId);
  if (throttled) return { ok: false, ...throttled };
  const raw = typeof code === "string" ? code.trim().slice(0, 40) : "";
  if (!raw) return { ok: false, error: "Enter the 6-digit code from your authenticator app", status: 401 };
  const digits = raw.replace(/\s/g, "");
  if (/^\d{6}$/.test(digits)) {
    const step = await matchTotp(await decryptSecret(env, db, row.secret_enc), digits);
    if (step !== null) {
      const r = await db.prepare("UPDATE user_mfa SET last_step = ? WHERE user_id = ? AND status = 'active' AND last_step < ?").bind(step, userId, step).run();
      if (r.meta.changes) return { ok: true, via: "totp" };
      await recordFailure(db, userId);
      return { ok: false, error: "This code was just used. Wait for the next one.", status: 401 };
    }
  } else if (normRecovery(raw).length === 10) {
    const r = await db.prepare("UPDATE user_mfa_recovery SET used_at = ? WHERE user_id = ? AND hash = ? AND used_at IS NULL")
      .bind(now(), userId, await recoveryHash(raw))
      .run();
    if (r.meta.changes) {
      await audit(c, "mfa.recovery_used", userId);
      return { ok: true, via: "recovery" };
    }
  }
  await recordFailure(db, userId);
  // One log row per wrong code: sign-ins log login.mfa_fail, the rest mfa.fail.
  await audit(c, during ? "login.mfa_fail" : "mfa.fail", userId, during === "email_link" ? { via: "email_link" } : undefined);
  return { ok: false, error: "Wrong two-step verification code", status: 401 };
}

/** The JSON error of a failed code check (the sign-in form then shows the code field). */
export const mfaRequiredBody = (r: MfaError) => ({ error: r.error, code: "mfa_required", mfaRequired: true });
