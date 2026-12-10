import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { base32Decode, base32Encode, hotp, matchTotp, stepOf } from "../../worker/lib/mfa";
import { call, ownerClient, sessionCookie, type Client } from "./helpers";

// Security hardening (10 Dec 2026, docs/security.md): two-step verification (TOTP + recovery codes, off by default),
// password changes only from a web session (throttled, other sessions end), audit log, HSTS. API keys keep working.
// Uses a user of its own (invited), so the shared owner of the other test files is untouched.

const db = env.DATABASE.get(env.DATABASE.idFromName("main"));
const exec = async (sql: string, ...params: (string | number)[]) => {
  const [r] = (await db.exec([{ sql, params, mode: "all" }], false)) as { results: any[] }[];
  return r.results;
};

const EMAIL = "mfa@rf.test";
const PW = "password123";
let n = 0;
const ip = () => ({ "cf-connecting-ip": `10.70.${Math.floor(++n / 250)}.${n % 250}` });
const login = (body: Record<string, unknown> = {}) => call(null, "/api/v1/auth/login", { body: { email: EMAIL, password: PW, ...body }, headers: ip() });
const deviceLogin = (body: Record<string, unknown> = {}) =>
  call(null, "/api/v1/auth/device", { body: { email: EMAIL, password: PW, deviceName: "iPhone", ...body }, headers: ip() });

let user: Client;
let ws: string;
let key: string;
let userId: string;
let secret: Uint8Array;

/** A code of the secret `offset` steps from now; resets the replay guard so tests can reuse steps. */
async function code(offset = 0) {
  await exec("UPDATE user_mfa SET last_step = 0");
  return hotp(secret, stepOf() + offset);
}

beforeAll(async () => {
  const owner = await ownerClient();
  const created = await call(owner, "/api/v1/workspaces", { body: { name: "MFA", currency: "USD" } });
  ws = created.json.id;
  const inv = await call({ ...owner, ws }, "/api/v1/invitations", { body: { role: "admin" } });
  const token = inv.json.url.split("/invite/")[1];
  const acc = await call(null, "/api/v1/auth/invitations/accept", { body: { token, name: "Mfa", email: EMAIL, password: PW } });
  expect(acc.status, acc.text).toBe(200);
  user = { cookie: sessionCookie(acc.headers), ws };
  userId = (await call(user, "/api/v1/me")).json.user.id;
  const k = await call(user, "/api/v1/api-keys", { body: { name: "agent" } });
  expect(k.status).toBe(200);
  key = k.json.token;
});

describe("TOTP", () => {
  it("matches the RFC 6238 test vector (SHA-1, 8 digits)", async () => {
    const s = new TextEncoder().encode("12345678901234567890");
    expect(await hotp(s, Math.floor(59 / 30), 8)).toBe("94287082");
    expect(await hotp(s, Math.floor(1111111109 / 30), 8)).toBe("07081804");
    expect(base32Decode(base32Encode(s))).toEqual(s);
  });

  it("accepts ±1 step of clock drift, not more", async () => {
    const s = crypto.getRandomValues(new Uint8Array(20));
    const t = Date.now();
    expect(await matchTotp(s, await hotp(s, stepOf(t) - 1), t)).toBe(stepOf(t) - 1);
    expect(await matchTotp(s, await hotp(s, stepOf(t) + 2), t)).toBeNull();
  });
});

describe("HSTS", () => {
  it("is sent on Worker responses off localhost", async () => {
    expect((await call(null, "/api/v1/auth/status")).headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
  });
});

describe("password changes", () => {
  it("need a web session: API keys and device tokens get 403", async () => {
    const pw = await call({ token: key }, "/api/v1/me/password", { body: { current: PW, password: "hijacked-pw" } });
    expect(pw.status).toBe(403);
    expect(pw.json.code).toBe("session_required");
    const device = (await deviceLogin()).json.token;
    expect((await call({ token: device }, "/api/v1/me/password", { body: { current: PW, password: "hijacked-pw" } })).status).toBe(403);
    expect((await login()).status).toBe(200);
  });

  it("throttle the current password check: 5 wrong tries lock it", async () => {
    for (let i = 0; i < 5; i++) expect((await call(user, "/api/v1/me/password", { body: { current: `wrong-${i}`, password: "password456" } })).status).toBe(400);
    expect((await call(user, "/api/v1/me/password", { body: { current: PW, password: "password456" } })).status).toBe(429);
    await exec("DELETE FROM settings WHERE key LIKE 'pw_fail:%'");
  });

  it("sign out other sessions and devices; the caller and API keys keep working", async () => {
    const other = { cookie: sessionCookie((await login()).headers), ws };
    const device = (await deviceLogin()).json.token;
    expect((await call(user, "/api/v1/me/password", { body: { current: PW, password: "password456" } })).status).toBe(200);
    expect((await call(user, "/api/v1/me")).status).toBe(200);
    expect((await call(other, "/api/v1/me")).status).toBe(401);
    expect((await call({ token: device }, "/api/v1/me")).status).toBe(401);
    expect((await call({ token: key }, "/api/v1/apps")).status).toBe(200);
    expect((await call(user, "/api/v1/me/password", { body: { current: "password456", password: PW } })).status).toBe(200);
  });
});

describe("two-step verification", () => {
  it("is off by default and only managed from a web session", async () => {
    expect((await call(user, "/api/v1/me/mfa")).json).toEqual({ enabled: false, pending: false, enabledAt: null, recoveryLeft: 0 });
    expect((await call({ token: key }, "/api/v1/me/mfa/setup", { body: {} })).status).toBe(403);
    expect((await call({ token: key }, "/api/v1/me/mfa")).status).toBe(403);
  });

  let recovery: string[];

  it("setup → enable with a code: other sessions and app devices sign out, API keys keep working", async () => {
    const other = { cookie: sessionCookie((await login()).headers), ws };
    const device = (await deviceLogin()).json.token;
    const setup = await call(user, "/api/v1/me/mfa/setup", { body: {} });
    expect(setup.status, setup.text).toBe(200);
    expect(setup.json.otpauth).toMatch(/^otpauth:\/\/totp\/Revflare%3Amfa%40rf\.test\?secret=[A-Z2-7]+&issuer=Revflare/);
    secret = base32Decode(setup.json.secret);
    const [row] = await exec("SELECT secret_enc FROM user_mfa WHERE user_id = ?", userId);
    expect(row.secret_enc).not.toContain(setup.json.secret);
    // Pending: sign-in does not ask for a code yet.
    expect((await login()).status).toBe(200);
    expect((await call(user, "/api/v1/me/mfa/enable", { body: { code: "000000" } })).status).toBe(400);
    const en = await call(user, "/api/v1/me/mfa/enable", { body: { code: await code() } });
    expect(en.status, en.text).toBe(200);
    recovery = en.json.recoveryCodes;
    expect(recovery).toHaveLength(10);
    expect((await call(user, "/api/v1/me/mfa")).json).toMatchObject({ enabled: true, recoveryLeft: 10 });
    expect((await call(user, "/api/v1/me")).status).toBe(200);
    expect((await call(other, "/api/v1/me")).status).toBe(401);
    expect((await call({ token: device }, "/api/v1/me")).status).toBe(401);
    expect((await call({ token: key }, "/api/v1/apps")).status).toBe(200);
  });

  it("password sign-in (web and app) needs the code; a code works once", async () => {
    const bare = await login();
    expect(bare.status).toBe(401);
    expect(bare.json).toMatchObject({ code: "mfa_required", mfaRequired: true });
    expect((await deviceLogin()).json.code).toBe("mfa_required");
    const before = (await exec("SELECT COUNT(*) AS n FROM audit_log WHERE user_id = ? AND action IN ('login.mfa_fail', 'mfa.fail')", userId))[0].n;
    expect((await login({ otp: "123456" })).status).toBe(401);
    // One log row per wrong code.
    expect((await exec("SELECT action FROM audit_log WHERE user_id = ? AND action IN ('login.mfa_fail', 'mfa.fail') ORDER BY at DESC", userId)).length).toBe(before + 1);
    // Wrong password: still the plain error (no hint that a code exists).
    expect((await login({ password: "nope-nope", otp: "123456" })).json.code).toBeUndefined();
    const c = await code();
    expect((await login({ otp: c })).status).toBe(200);
    expect((await login({ otp: c })).status).toBe(401);
    const app = await deviceLogin({ otp: await code() });
    expect(app.status).toBe(200);
    expect(app.json.token).toMatch(/^rfd_/);
  });

  it("recovery codes sign in once", async () => {
    expect((await login({ otp: recovery[0] })).status).toBe(200);
    expect((await login({ otp: recovery[0] })).status).toBe(401);
    expect((await call(user, "/api/v1/me/mfa")).json.recoveryLeft).toBe(9);
  });

  it("10 wrong codes lock code checks for 15 minutes", async () => {
    await exec("DELETE FROM settings WHERE key LIKE 'mfa_fail:%'");
    for (let i = 0; i < 10; i++) await login({ otp: "000000" });
    expect((await login({ otp: await code() })).status).toBe(429);
    await exec("DELETE FROM settings WHERE key LIKE 'mfa_fail:%'");
  });

  it("an instance admin can turn it off for the user, not for themselves", async () => {
    const owner = await ownerClient();
    const ownerId = (await call(owner, "/api/v1/me")).json.user.id;
    expect((await call(owner, `/api/v1/admin/users/${ownerId}/mfa`, { method: "DELETE" })).status).toBe(403);
    const list = await call(owner, "/api/v1/admin/users");
    expect(list.json.items.find((u: any) => u.id === userId).mfa).toBe(true);
    const off = await call(owner, `/api/v1/admin/users/${userId}/mfa`, { method: "DELETE" });
    expect(off.status, off.text).toBe(200);
    expect(off.json.mfa).toBe(false);
    expect((await call(user, "/api/v1/me")).status).toBe(401);
    const back = await login();
    expect(back.status).toBe(200);
    user = { cookie: sessionCookie(back.headers), ws };
  });

  it("turning it off needs a code", async () => {
    await call(user, "/api/v1/me/mfa/setup", { body: {} }).then((r) => (secret = base32Decode(r.json.secret)));
    expect((await call(user, "/api/v1/me/mfa/enable", { body: { code: await code() } })).status).toBe(200);
    expect((await call(user, "/api/v1/me/mfa/disable", { body: {} })).status).toBe(401);
    expect((await call(user, "/api/v1/me/mfa/disable", { body: { otp: await code() } })).status).toBe(200);
    expect((await call(user, "/api/v1/me/mfa")).json.enabled).toBe(false);
    expect((await login()).status).toBe(200);
  });
});

describe("audit log", () => {
  it("records sign-ins, failures, 2FA and API keys; users see their own, admins all", async () => {
    const mine = await call(user, "/api/v1/me/security-log?limit=200");
    const actions = new Set(mine.json.items.map((e: any) => e.action));
    for (const a of ["login.success", "login.mfa_fail", "password.change", "password.fail", "mfa.setup", "mfa.enable", "mfa.disable", "mfa.recovery_used", "apikey.create"]) {
      expect(actions, a).toContain(a);
    }
    expect(mine.json.items.every((e: any) => e.userId === userId)).toBe(true);
    expect((await call({ token: key }, "/api/v1/me/security-log")).status).toBe(403);
    expect((await call(user, "/api/v1/admin/audit-log")).status).toBe(403);
    const owner = await ownerClient();
    const all = await call(owner, `/api/v1/admin/audit-log?userId=${userId}&limit=5`);
    expect(all.status).toBe(200);
    expect(all.json.items).toHaveLength(5);
  });
});
