import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { decryptJson, encryptJson, migrateSecretKey, resetEncryptionKeys, SECRET_KEY_MIGRATION } from "../worker/lib/crypto";
import type { Db } from "../worker/lib/db";

// Minimal Db over node:sqlite: what crypto.ts uses (prepare → bind → first / all / run).
function sqliteDb(): { db: Db; raw: DatabaseSync } {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE credentials (id TEXT PRIMARY KEY, secret TEXT NOT NULL);
    CREATE TABLE meta_integrations (app_id TEXT PRIMARY KEY, token TEXT);
    CREATE TABLE apps (id TEXT PRIMARY KEY, polar_secret TEXT);
    CREATE TABLE user_mfa (user_id TEXT PRIMARY KEY, secret_enc TEXT NOT NULL, next_secret_enc TEXT);`);
  const stmt = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    first: async <T>() => (raw.prepare(sql).get(...(params as never[])) ?? null) as T | null,
    all: async <T>() => ({ results: raw.prepare(sql).all(...(params as never[])) as T[] }),
    run: async () => (raw.prepare(sql).run(...(params as never[])), { meta: {} }),
  });
  return { db: { prepare: (sql: string) => stmt(sql) } as unknown as Db, raw };
}

class Bucket {
  objects = new Map<string, string>();
  async put(key: string, body: string) {
    this.objects.set(key, body);
  }
}

const envWith = (secret: string | undefined, bucket = new Bucket()) => ({ SECRET_KEY: secret, RAW: bucket }) as unknown as Env;

describe("SECRET_KEY migration", () => {
  beforeEach(() => resetEncryptionKeys());

  it("keeps old ciphertexts readable, moves them to SECRET_KEY once with a backup", async () => {
    const { db, raw } = sqliteDb();
    // Before: no SECRET_KEY, the database secret encrypts.
    const before = envWith(undefined);
    const cred = await encryptJson(before, db, { privateKey: "PLAINTEXT-P8-KEY" });
    const meta = await encryptJson(before, db, { token: "EAAB" });
    const polar = await encryptJson(before, db, { secret: "whsec" });
    raw.prepare("INSERT INTO credentials VALUES ('c1', ?)").run(cred);
    raw.prepare("INSERT INTO meta_integrations VALUES ('a1', ?), ('a2', NULL)").run(meta);
    raw.prepare("INSERT INTO apps VALUES ('a1', ?), ('a2', NULL)").run(polar);
    const dbSecret = (raw.prepare("SELECT value FROM settings WHERE key = 'encryption_key'").get() as { value: string }).value;

    // SECRET_KEY set: old ciphertexts still open (fallback), new ones use SECRET_KEY.
    resetEncryptionKeys();
    const bucket = new Bucket();
    const after = envWith("a-new-secret-key-from-wrangler", bucket);
    expect(await decryptJson(after, db, cred)).toEqual({ privateKey: "PLAINTEXT-P8-KEY" });
    const fresh = await encryptJson(after, db, { privateKey: "new" });
    raw.prepare("INSERT INTO credentials VALUES ('c2', ?)").run(fresh);

    const result = await migrateSecretKey(after, db, Date.parse("2026-12-10T10:00:00Z"));
    expect(result).toMatchObject({ done: true, moved: 3, kept: 1, failed: 0 });
    expect(bucket.objects.size).toBe(1);
    const backup = JSON.parse([...bucket.objects.values()][0]);
    expect(backup.rows.map((r: { blob: string }) => r.blob).sort()).toEqual([cred, meta, polar].sort());
    expect(JSON.stringify(backup)).not.toContain("PLAINTEXT-P8-KEY");

    // After the move the database secret no longer opens anything (fallback off), even while it is kept.
    resetEncryptionKeys();
    await expect(decryptJson(after, db, cred)).rejects.toThrow();
    // Every row now opens with SECRET_KEY alone (no database secret).
    const newCred = (raw.prepare("SELECT secret FROM credentials WHERE id = 'c1'").get() as { secret: string }).secret;
    expect(newCred).not.toBe(cred);
    raw.prepare("DELETE FROM settings WHERE key = 'encryption_key'").run();
    resetEncryptionKeys();
    expect(await decryptJson(after, db, newCred)).toEqual({ privateKey: "PLAINTEXT-P8-KEY" });
    const newMeta = (raw.prepare("SELECT token FROM meta_integrations WHERE app_id = 'a1'").get() as { token: string }).token;
    expect(await decryptJson(after, db, newMeta)).toEqual({ token: "EAAB" });
    expect(await decryptJson(after, db, fresh)).toEqual({ privateKey: "new" });
    // Old ciphertexts no longer open without the database secret; with it back (undo) they do.
    await expect(decryptJson(after, db, cred)).rejects.toThrow();
    raw.prepare("INSERT INTO settings VALUES ('encryption_key', ?)").run(dbSecret);
    resetEncryptionKeys();
    expect(await decryptJson(envWith(undefined), db, cred)).toEqual({ privateKey: "PLAINTEXT-P8-KEY" });

    // Runs once.
    resetEncryptionKeys();
    expect(await migrateSecretKey(after, db, Date.now())).toBeNull();
    expect(JSON.parse((raw.prepare("SELECT value FROM settings WHERE key = ?").get(SECRET_KEY_MIGRATION) as { value: string }).value)).toMatchObject({ moved: 3 });
  });

  it("does nothing without SECRET_KEY", async () => {
    const { db } = sqliteDb();
    expect(await migrateSecretKey(envWith(undefined), db, Date.now())).toBeNull();
  });
});
