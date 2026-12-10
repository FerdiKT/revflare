import { useState, type FormEvent } from "react";
import { CheckCircle2, Download } from "lucide-react";
import type { AuditEntry, MfaSetup } from "@shared/types";
import { QrCode } from "../../components/QrCode";
import { Button } from "../../components/ui/Button";
import { Dialog } from "../../components/ui/Dialog";
import { Field, Input } from "../../components/ui/Form";
import { Card, CopyButton, CopyField, ErrorState, Skeleton } from "../../components/ui/Misc";
import { useToast } from "../../components/ui/Toast";
import { api } from "../../lib/api";
import { ago, date, dateTime, downloadFile, plural } from "../../lib/format";
import { useSession } from "../../lib/session";
import { invalidate, useFetch, useNow } from "../../lib/useFetch";
import { Section } from "../SettingsPage";

type Action = "recovery" | "replace" | "disable";

/**
 * Two-step verification (TOTP authenticator + 10 recovery codes, docs/security.md). When on, password and email-link
 * sign-ins also ask for a code. Managed with a web session only.
 */
export function TwoStepSection() {
  const { me } = useSession();
  const toast = useToast();
  const web = me.auth === "session";
  const r = useFetch(me.auth === "api_key" ? null : "me-mfa", api.me.mfa.status, { tags: ["me"] });
  const status = r.data;
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [code, setCode] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setSetup(null);
    setAction(null);
    setCode("");
    setError(null);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  /** A new secret (QR code); replacing an active one (new phone) needs a current code. */
  const start = (otp?: string) =>
    run(async () => {
      const s = await api.me.mfa.setup(otp);
      setAction(null);
      setCode("");
      setSetup(s);
    });

  const confirmSetup = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const res = await api.me.mfa.enable(code.trim());
      reset();
      if (res.recoveryCodes.length) setCodes(res.recoveryCodes);
      if (res.replaced) toast.success("New phone connected", "Codes from the old authenticator app no longer work.");
      else toast.success("Two-step verification is on", "Your other browsers and the iOS app were signed out.");
      invalidate("me");
    });
  };

  const submitAction = (e: FormEvent) => {
    e.preventDefault();
    const otp = code.trim();
    if (action === "replace") return void start(otp);
    void run(async () => {
      if (action === "disable") {
        await api.me.mfa.disable(otp);
        toast.success("Two-step verification is off");
      } else if (action === "recovery") {
        setCodes((await api.me.mfa.recovery(otp)).recoveryCodes);
      }
      reset();
      invalidate("me");
    });
  };

  const codeField = (label: string, help: string) => (
    <Field label={label} help={help}>
      {(id) => (
        <Input
          id={id}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          autoComplete="one-time-code"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="123456"
          maxLength={20}
          required
          autoFocus
        />
      )}
    </Field>
  );

  const cancel = (
    <Button type="button" onClick={reset}>
      Cancel
    </Button>
  );

  let body;
  if (me.auth === "api_key") body = <p className="text-sm text-zinc-500">Not available with an API key.</p>;
  else if (r.error) body = <ErrorState error={r.error} onRetry={r.refetch} />;
  else if (!status) body = <Skeleton className="h-10 w-64" />;
  else if (setup)
    body = (
      <form onSubmit={confirmSetup} className="grid max-w-md gap-4">
        <p className="text-sm">
          {status.enabled ? "Scan this QR code with the authenticator app on your new phone" : "Scan this QR code with an authenticator app (1Password, Google Authenticator, Authy…)"}, then enter the 6-digit code it shows.
        </p>
        <QrCode value={setup.otpauth} size={184} label="Two-step verification QR code" />
        <div>
          <p className="mb-1.5 text-xs text-zinc-500 dark:text-zinc-400">Can't scan it? Enter this key in the app:</p>
          <CopyField value={setup.secret} />
        </div>
        <Field label="Code from the app" help="The 6-digit code the app shows now.">
          {(id) => (
            <Input id={id} value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" placeholder="123456" maxLength={7} required />
          )}
        </Field>
        {error && <ErrorState error={error} />}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant="primary" loading={busy} disabled={!code.trim()}>
            {status.enabled ? "Use this phone" : "Enable"}
          </Button>
          {cancel}
        </div>
      </form>
    );
  else if (action)
    body = (
      <form onSubmit={submitAction} className="grid max-w-md gap-4">
        {action === "replace"
          ? codeField("Code from your current phone", "The 6-digit code from the authenticator app you use now, or a recovery code. A new QR code follows.")
          : codeField(action === "disable" ? "Code to turn it off" : "Code to create new recovery codes", "The 6-digit code from your authenticator app, or a recovery code.")}
        {action === "recovery" && <p className="text-xs text-zinc-500 dark:text-zinc-400">Your current recovery codes stop working.</p>}
        {error && <ErrorState error={error} />}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" variant={action === "disable" ? "danger" : "primary"} loading={busy} disabled={!code.trim()}>
            {action === "disable" ? "Turn off" : "Continue"}
          </Button>
          {cancel}
        </div>
      </form>
    );
  else if (status.enabled)
    body = (
      <div className="grid gap-4">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
          <CheckCircle2 className="size-4 text-emerald-600" />
          <span>On{status.enabledAt ? ` since ${date(status.enabledAt)}` : ""}</span>
          <span className="text-zinc-500">· {plural(status.recoveryLeft, "recovery code")} left</span>
        </p>
        {status.recoveryLeft <= 3 && <p className="text-sm text-amber-700 dark:text-amber-400">Few recovery codes left: create new ones and keep them somewhere safe.</p>}
        {web ? (
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => setAction("recovery")}>New recovery codes</Button>
            <Button onClick={() => setAction("replace")}>New phone</Button>
            <Button variant="danger" onClick={() => setAction("disable")}>
              Turn off
            </Button>
          </div>
        ) : (
          <WebOnlyNote />
        )}
      </div>
    );
  else
    body = (
      <div className="grid max-w-2xl gap-4">
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Off. When on, signing in with your password or an email link also asks for a code from an authenticator app. API keys, the CLI, MCP, Adsflare and
          QR pairing are not affected. Turning it on signs out your other browsers and the iOS app; pair the app again with a QR code.
        </p>
        {error && <ErrorState error={error} />}
        {web ? (
          <div>
            <Button variant="primary" loading={busy} onClick={() => void start()}>
              {status.pending ? "Turn on (start again)" : "Turn on"}
            </Button>
          </div>
        ) : (
          <WebOnlyNote />
        )}
      </div>
    );

  return (
    <Section title="Two-step verification" description="A code from an authenticator app when you sign in with your password or an email link.">
      <Card className="p-5">{body}</Card>
      <RecoveryCodesDialog codes={codes} onClose={() => setCodes(null)} />
    </Section>
  );
}

function WebOnlyNote() {
  return <p className="text-sm text-zinc-500">Manage two-step verification in Revflare on the web, signed in with your password or an email link.</p>;
}

/** The recovery codes, shown once (after turning it on or creating new ones). */
function RecoveryCodesDialog({ codes, onClose }: { codes: string[] | null; onClose: () => void }) {
  const text = (codes ?? []).join("\n");
  return (
    <Dialog
      open={!!codes}
      onClose={onClose}
      title="Recovery codes"
      description="Each code signs you in once if you lose your phone. Save them now (a password manager, or printed): they are not shown again."
      footer={
        <>
          <CopyButton text={text} label="Copy" />
          <Button size="sm" icon={<Download className="size-3.5" />} onClick={() => downloadFile("revflare-recovery-codes.txt", `Revflare recovery codes\n\n${text}\n`, "text/plain")}>
            Download .txt
          </Button>
          <Button variant="primary" onClick={onClose}>
            I saved them
          </Button>
        </>
      }
    >
      <div className="p-5">
        <ul className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-lg bg-zinc-50 p-4 font-mono text-sm ring-1 ring-zinc-200 dark:bg-zinc-950 dark:ring-zinc-800">
          {(codes ?? []).map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </div>
    </Dialog>
  );
}

const ACTION_LABELS: Record<string, string> = {
  "login.success": "Signed in",
  "login.fail": "Wrong password",
  "login.mfa_fail": "Wrong two-step code",
  "password.change": "Password changed",
  "password.fail": "Wrong current password",
  "mfa.setup": "Two-step verification setup started",
  "mfa.enable": "Two-step verification turned on",
  "mfa.replace": "Two-step verification moved to a new phone",
  "mfa.disable": "Two-step verification turned off",
  "mfa.recovery": "New recovery codes created",
  "mfa.recovery_used": "Recovery code used",
  "mfa.fail": "Wrong two-step code",
  "apikey.create": "API key created",
  "apikey.delete": "API key deleted",
  "pairing.create": "QR pairing code created",
  "device.pair": "iOS app paired",
};

function actionLabel(e: AuditEntry): string {
  const d = e.data ?? {};
  let label = ACTION_LABELS[e.action] ?? e.action;
  if (e.action === "login.success") {
    if (d.via === "email_link") label += " with an email link";
    else if (d.via === "app") label += " in the iOS app";
    if (d.mfa === "totp" || d.mfa === "recovery") label += " · 2FA";
  } else if (e.action === "login.mfa_fail" && d.via === "email_link") label += " (email link)";
  else if (e.action === "mfa.setup" && d.replacing) label = "New phone setup started";
  else if (e.action === "mfa.disable" && d.by) label += " by an admin";
  else if ((e.action === "apikey.create" || e.action === "apikey.delete") && typeof d.name === "string") label += `: ${d.name}`;
  return label;
}

/** "Chrome on macOS", "Revflare iOS app"… from a user agent; the full one is in the tooltip. */
function shortUserAgent(ua: string): string {
  if (/revflare|cfnetwork/i.test(ua)) return "iOS app";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : /^curl\//.test(ua)
              ? "curl"
              : null;
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS X|Macintosh/.test(ua) ? "macOS" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? (ua.length > 40 ? `${ua.slice(0, 40)}…` : ua);
}

/** The user's own recent security events (GET /me/security-log), newest first. */
export function SecurityActivitySection() {
  const { me } = useSession();
  const now = useNow(60_000);
  const r = useFetch(me.auth === "api_key" ? null : "me-security-log", () => api.me.securityLog(50), { tags: ["me"] });
  return (
    <Section title="Security activity" description="Sign-ins, failed attempts, password and two-step verification changes, API keys and iOS app pairings.">
      <Card className="overflow-hidden">
        {me.auth === "api_key" ? (
          <p className="p-5 text-sm text-zinc-500">Not available with an API key.</p>
        ) : r.error ? (
          <ErrorState error={r.error} onRetry={r.refetch} className="m-5" />
        ) : !r.data ? (
          <Skeleton className="m-5 h-24" />
        ) : r.data.items.length === 0 ? (
          <p className="p-5 text-sm text-zinc-500">Nothing yet.</p>
        ) : (
          <ul className="divide-y divide-zinc-100 text-sm dark:divide-zinc-800">
            {r.data.items.map((e) => (
              <li key={e.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 px-5 py-2.5">
                <span className={e.action.endsWith("fail") ? "text-red-600 dark:text-red-400" : undefined}>{actionLabel(e)}</span>
                <span className="text-xs text-zinc-500">
                  <span title={dateTime(e.at)}>{ago(e.at, now)}</span>
                  {e.ip ? ` · ${e.ip}` : ""}
                  {e.userAgent ? <span title={e.userAgent}> · {shortUserAgent(e.userAgent)}</span> : null}
                  {e.actor?.startsWith("api_key") ? " · API key" : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </Section>
  );
}
