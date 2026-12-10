-- Security hardening (10 Dec 2026, docs/security.md). Per-user two-step verification: a TOTP authenticator (RFC 6238)
-- + single-use recovery codes, off until the user turns it on (Settings → Account → Two-step verification).
-- secret_enc / next_secret_enc: encryptJson (AES-GCM under SECRET_KEY). status: pending (setup started) | active.
-- next_secret_enc: the secret of a new phone waiting for its first code while the active one keeps working.
-- last_step: the last accepted 30 s step (replay guard).
CREATE TABLE IF NOT EXISTS user_mfa (
  user_id TEXT PRIMARY KEY,
  secret_enc TEXT NOT NULL,
  status TEXT NOT NULL,
  last_step INTEGER NOT NULL DEFAULT 0,
  next_secret_enc TEXT,
  created_at INTEGER NOT NULL,
  enabled_at INTEGER
);

CREATE TABLE IF NOT EXISTS user_mfa_recovery (
  user_id TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  used_at INTEGER,
  PRIMARY KEY (user_id, hash)
);

-- Security events (sign-ins and failures, password changes, second factor, API keys, pairing codes). Pruned after
-- 180 days by the nightly cleanup.
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  user_id TEXT,
  actor TEXT,
  action TEXT NOT NULL,
  ip TEXT,
  user_agent TEXT,
  data TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log (user_id, at);
CREATE INDEX IF NOT EXISTS idx_audit_log_at ON audit_log (at);
