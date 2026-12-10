# Account security

Security hardening of 10 Dec 2026. Code: `worker/lib/mfa.ts`, `worker/lib/audit.ts`, `worker/lib/crypto.ts`,
`worker/routes/account.ts` (`/me/*`), `worker/routes/auth.ts`; tests `test/workers/mfa.test.ts`,
`test/secret-key.test.ts`. The second factor is ported from Studioflare (commit 3a88b6a, docs/mfa.md).

## SECRET_KEY and stored credentials

App Store Connect / In-App Purchase / RevenueCat keys (`credentials.secret`), Meta access tokens
(`meta_integrations.token`), Polar webhook secrets (`apps.polar_secret`) and two-step secrets (`user_mfa`) are encrypted
with AES-GCM. The key is derived from the `SECRET_KEY` secret; without it, from a random secret stored in the database
(settings `encryption_key`), which means the database alone opens them. Set it:

```
openssl rand -base64 32 | npx wrangler secret put SECRET_KEY
```

What happens when `SECRET_KEY` is set on an instance that already stored keys:

- Until the move below, ciphertexts made with the database secret keep opening (fallback; each use logs
  `decrypt_legacy_key`). Once the move ran, the fallback is off.
- The next cron tick moves them once (`migrateSecretKey`): the old ciphertexts are written to R2 first
  (`RAW` bucket, `backups/secret-key-migration-<time>.json`, ciphertexts only, no plaintext), each one is
  re-encrypted with `SECRET_KEY`, checked to open, then written. The result is in settings `secret_key_migration`
  (`moved`, `kept`, `failed`, `backup`) and in the cron log (`secretKey`).
- The database secret is kept, so the move can be undone: write the backup's `blob`s back to their rows and remove
  `SECRET_KEY` and the settings row `secret_key_migration`. Once the move is verified it can be deleted (`DELETE FROM settings WHERE key = 'encryption_key'`) together
  with the R2 backup; until then, someone with both the database and the bucket could open the old ciphertexts.
- Never change `SECRET_KEY` afterwards without re-encrypting: stored keys would stop opening.

## Password changes

- Only from a **web session** (cookie). An API key (`rf_…`, CLI, MCP, Adsflare) or an iOS device token gets
  `403 {code: "session_required"}`, so a leaked API key cannot take over the account.
- They need the current password; wrong ones are throttled per user (5 in 15 minutes, then `429`; settings `pw_fail:<user>`).
- A change signs out every other session and iOS device of the user. API keys keep working (revoke them in Settings).

## Two-step verification (TOTP)

- **Off by default.** Each user turns it on in Settings → Account → Two-step verification: scan the QR code
  (`otpauth://`, RFC 6238: SHA-1, 6 digits, 30 s, ±1 step), confirm with a code, save the 10 recovery codes.
- When on:
  - `POST /api/v1/auth/login`, `POST /api/v1/auth/device` (iOS app password sign-in) and
    `POST /api/v1/auth/magic-link/verify` need `otp` (a 6-digit code or a recovery code). Without it:
    `401 {code: "mfa_required", mfaRequired: true}`; the sign-in form then shows the code field. A sign-in link is not
    used up until the code is right.
  - Turning it on signs out the user's other sessions and iOS devices; pair the iOS app again with a QR code
    (Settings → iOS app), which needs no code because it is made from a signed-in web session.
  - **Not affected:** API keys (CLI, MCP, Adsflare), the SDK and store webhooks, QR pairing codes, signing in on the web
    with an already signed-in iPhone (docs/app-login-spec.md).
- Routes (web session only): `GET /me/mfa`, `POST /me/mfa/setup` (`{otp}` when replacing an active factor: "New phone",
  the old one keeps working until the new one is confirmed), `POST /me/mfa/enable {code}`, `POST /me/mfa/disable {otp}`,
  `POST /me/mfa/recovery {otp}`.
- A TOTP code is accepted once (`user_mfa.last_step`). Recovery codes are stored as SHA-256 and are single use. Wrong
  codes: 10 per user in 15 minutes, then `429`.
- Lost phone and recovery codes: an instance admin turns it off in Admin → Users (`DELETE /admin/users/:id/mfa`); the user
  is signed out everywhere and signs in with the password. The only admin locked out: delete the user's `user_mfa` row
  in the database object (Cloudflare dashboard → Durable Objects → Data Studio).

## Audit log

Table `audit_log` (180 days, pruned by the nightly cleanup). Events: `login.success` (`via` web / app / email_link,
`mfa`), `login.fail`, `login.mfa_fail`, `password.change`, `password.fail`,
`mfa.setup|enable|replace|disable|recovery|recovery_used|fail`, `apikey.create|delete`, `pairing.create`,
`device.pair`, with IP, user agent and actor (`session`, `device`, `api_key:<id>`, `anonymous`).

- `GET /api/v1/me/security-log` (web session or device): the user's own events (Settings → Account → Security activity).
- `GET /api/v1/admin/audit-log?userId=&before=&limit=` (instance admins).

## HSTS

`Strict-Transport-Security: max-age=31536000; includeSubDomains` on every Worker response off localhost
(`worker/lib/headers.ts`) and on static assets (`public/_headers`).
