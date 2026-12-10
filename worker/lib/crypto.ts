import type { Db } from "./db";
import { getSetting, setSetting } from "./settings";
import { base64url, fromBase64url, parseJson, randomToken } from "./util";

// Credentials (store API keys, Meta access tokens, Polar webhook secrets) are encrypted with AES-GCM. The key comes from
// the SECRET_KEY secret, else from a random secret generated on first use and kept in the database (settings
// `encryption_key`). When SECRET_KEY is set later, ciphertexts made with the database secret still decrypt until the
// cron moves them to SECRET_KEY (migrateSecretKey, once, after a backup to R2); after the move the fallback is off.
let keyPromise: Promise<CryptoKey> | null = null;
let legacyPromise: Promise<CryptoKey | null> | null = null;
let migrationDone = false;

const LEGACY_SETTING = "encryption_key";
/** settings row: state of the move to SECRET_KEY ({ done, at, moved, kept, failed, backup }). */
export const SECRET_KEY_MIGRATION = "secret_key_migration";

async function rootSecret(env: Env, db: Db): Promise<string> {
  if (env.SECRET_KEY) return env.SECRET_KEY;
  let stored = await getSetting(db, LEGACY_SETTING);
  if (!stored) {
    await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('encryption_key', ?)").bind(randomToken(32)).run();
    stored = (await getSetting(db, LEGACY_SETTING))!;
  }
  return stored;
}

async function deriveKey(secret: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("revflare"), info: new TextEncoder().encode("aes") },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

function encryptionKey(env: Env, db: Db): Promise<CryptoKey> {
  if (!keyPromise) {
    keyPromise = (async () => deriveKey(await rootSecret(env, db)))();
    keyPromise.catch(() => (keyPromise = null));
  }
  return keyPromise;
}

/**
 * The database secret's key while SECRET_KEY is set, the database secret exists and the move to SECRET_KEY has not run
 * yet (between setting SECRET_KEY and the next cron tick), else null: after the move nothing opens with it any more.
 */
function legacyKey(env: Env, db: Db): Promise<CryptoKey | null> {
  if (!env.SECRET_KEY) return Promise.resolve(null);
  if (!legacyPromise) {
    legacyPromise = (async () => {
      const state = parseJson<Partial<SecretKeyMigration>>(await getSetting(db, SECRET_KEY_MIGRATION), {});
      if (state.done) return null;
      const stored = await getSetting(db, LEGACY_SETTING);
      return stored && stored !== env.SECRET_KEY ? deriveKey(stored) : null;
    })();
    legacyPromise.catch(() => (legacyPromise = null));
  }
  return legacyPromise;
}

/** Test hook: forget the derived keys (another SECRET_KEY / database). */
export function resetEncryptionKeys() {
  keyPromise = null;
  legacyPromise = null;
  migrationDone = false;
}

export async function encryptJson(env: Env, db: Db, value: unknown): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = new TextEncoder().encode(JSON.stringify(value));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await encryptionKey(env, db), data);
  return `v1.${base64url(iv)}.${base64url(ct)}`;
}

/** Plaintext and the key that opened it ("primary", or "legacy": the database secret while SECRET_KEY is set). */
async function open(env: Env, db: Db, blob: string): Promise<{ text: string; key: "primary" | "legacy" }> {
  const [version, iv, ct] = blob.split(".");
  if (version !== "v1" || !iv || !ct) throw new Error("Unsupported ciphertext");
  const params = { name: "AES-GCM", iv: fromBase64url(iv) as BufferSource };
  try {
    const pt = await crypto.subtle.decrypt(params, await encryptionKey(env, db), fromBase64url(ct) as BufferSource);
    return { text: new TextDecoder().decode(pt), key: "primary" };
  } catch (err) {
    const legacy = await legacyKey(env, db);
    if (!legacy) throw err;
    const pt = await crypto.subtle.decrypt(params, legacy, fromBase64url(ct) as BufferSource);
    console.warn(JSON.stringify({ event: "decrypt_legacy_key" }));
    return { text: new TextDecoder().decode(pt), key: "legacy" };
  }
}

export async function decryptJson<T>(env: Env, db: Db, blob: string): Promise<T> {
  return JSON.parse((await open(env, db, blob)).text) as T;
}

/** Columns holding encryptJson blobs: table, key column, blob column. */
const ENCRYPTED_COLUMNS = [
  { table: "credentials", id: "id", column: "secret" },
  { table: "meta_integrations", id: "app_id", column: "token" },
  { table: "apps", id: "id", column: "polar_secret" },
  { table: "user_mfa", id: "user_id", column: "secret_enc" },
  { table: "user_mfa", id: "user_id", column: "next_secret_enc" },
] as const;

export interface SecretKeyMigration {
  done: boolean;
  at: number;
  /** Re-encrypted with SECRET_KEY. */
  moved: number;
  /** Already under SECRET_KEY. */
  kept: number;
  /** Opened by neither key (left as they were; not retried). */
  failed: number;
  /** R2 key (RAW bucket) of the ciphertexts as they were before the move. */
  backup?: string;
}

/**
 * Moves every stored ciphertext made with the database secret to SECRET_KEY, once (cron; a few dozen rows). The old
 * ciphertexts go to R2 first (`backups/secret-key-migration-<time>.json`), so the move can be undone by writing them
 * back (the database secret is kept). Each new ciphertext is checked to open with SECRET_KEY before it is written.
 */
export async function migrateSecretKey(env: Env, db: Db, at: number): Promise<SecretKeyMigration | null> {
  if (!env.SECRET_KEY || migrationDone) return null;
  const state = await getSetting(db, SECRET_KEY_MIGRATION);
  if (state && (JSON.parse(state) as SecretKeyMigration).done) {
    migrationDone = true;
    return null;
  }
  if (!(await legacyKey(env, db))) {
    const result: SecretKeyMigration = { done: true, at, moved: 0, kept: 0, failed: 0 };
    await setSetting(db, SECRET_KEY_MIGRATION, JSON.stringify(result));
    return result;
  }
  const rows: { table: string; id: string; column: string; key: string; blob: string }[] = [];
  for (const c of ENCRYPTED_COLUMNS) {
    const { results } = await db
      .prepare(`SELECT ${c.id} AS key, ${c.column} AS blob FROM ${c.table} WHERE ${c.column} IS NOT NULL AND ${c.column} != ''`)
      .all<{ key: string; blob: string }>();
    for (const r of results) rows.push({ table: c.table, id: c.id, column: c.column, key: r.key, blob: r.blob });
  }
  let backup: string | undefined;
  const legacyRows: (typeof rows[number] & { text: string })[] = [];
  let kept = 0;
  let failed = 0;
  for (const r of rows) {
    try {
      const { text, key } = await open(env, db, r.blob);
      if (key === "primary") kept++;
      else legacyRows.push({ ...r, text });
    } catch {
      failed++;
    }
  }
  if (legacyRows.length) {
    backup = `backups/secret-key-migration-${new Date(at).toISOString().replace(/[:.]/g, "-")}.json`;
    const body = JSON.stringify({ at, note: "Ciphertexts under the database secret (settings encryption_key) before the move to SECRET_KEY", rows: legacyRows.map(({ text: _t, ...r }) => r) });
    await env.RAW.put(backup, body, { httpMetadata: { contentType: "application/json" } });
    for (const r of legacyRows) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await encryptionKey(env, db), new TextEncoder().encode(r.text));
      const blob = `v1.${base64url(iv)}.${base64url(ct)}`;
      if ((await open(env, db, blob)).key !== "primary") throw new Error("Re-encrypted secret does not open with SECRET_KEY");
      await db.prepare(`UPDATE ${r.table} SET ${r.column} = ? WHERE ${r.id} = ? AND ${r.column} = ?`).bind(blob, r.key, r.blob).run();
    }
  }
  const result: SecretKeyMigration = { done: true, at, moved: legacyRows.length, kept, failed, ...(backup ? { backup } : {}) };
  await setSetting(db, SECRET_KEY_MIGRATION, JSON.stringify(result));
  legacyPromise = null;
  migrationDone = true;
  return result;
}

// 20k PBKDF2 iterations (~4-5 ms CPU) fit the Workers Free plan; brute force is limited by the login throttle.
const PBKDF2_ITERATIONS = 20_000;

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const bits = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${base64url(salt)}$${base64url(bits)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, iter, salt, hash] = stored.split("$");
  if (scheme !== "pbkdf2" || !salt || !hash) return false;
  const bits = base64url(await pbkdf2(password, fromBase64url(salt), Number(iter)));
  return timingSafeEqual(bits, hash);
}

export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<ArrayBuffer> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations }, key, 256);
}

/** PEM (or bare base64) PKCS#8 private key → bytes. */
export function pemToBytes(pem: string): Uint8Array {
  return fromBase64url(pem.replace(/-----[^-]+-----/g, "").replace(/\s/g, "").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
}

const signingKeys = new Map<string, Promise<CryptoKey>>();

/** The P-256 signing key of a .p8 (PKCS#8 PEM), imported once per isolate. */
export function ecdsaSigningKey(pem: string): Promise<CryptoKey> {
  let key = signingKeys.get(pem);
  if (!key) {
    key = crypto.subtle.importKey("pkcs8", pemToBytes(pem) as BufferSource, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    key.catch(() => signingKeys.delete(pem));
    signingKeys.set(pem, key);
  }
  return key;
}

/** ES256 JWT signed with a .p8 key (App Store Server API, App Store Connect API, APNs). */
export async function es256Jwt(pem: string, header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
  const key = ecdsaSigningKey(pem);
  const head = base64url(JSON.stringify({ alg: "ES256", typ: "JWT", ...header }));
  const body = base64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${base64url(sig)}`;
}
