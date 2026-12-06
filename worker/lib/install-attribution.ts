// Attribution state of RevflareKit installs (worker/lib/attribution.ts writes it): per install (customer, install
// lookup) and its health per day × country (GET /apps/:id/attribution/health). Kept apart from attribution.ts so the
// customer read (worker/lib/metrics.ts) can use it without an import cycle.

import type { AttributionHealth, AttributionHealthRow, AttributionStatus, InstallAttribution } from "../../shared/types";
import { defineDbFunction, type Db } from "./db";
import { addDays, dayStart } from "./money";
import { appTestInstalls, installsInSql, installSource, PRODUCTION_INSTALL } from "./test-data";

const INSTALL_ROW_SQL = `SELECT install_id, status, attributed, token IS NOT NULL OR attempts > 0 AS token_sent, attempts, error, created_at, updated_at, resolved_at, installed_at,
  install_country, country, claim_type, conversion_type, click_date, campaign_id, ad_group_id, keyword_id, app_version, environment, test_attribution, referrer_source FROM attributions`;

interface InstallRow {
  install_id: string;
  status: string;
  attributed: number;
  token_sent: number;
  attempts: number;
  error: string | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
  installed_at: number | null;
  install_country: string | null;
  country: string | null;
  claim_type: string | null;
  conversion_type: string | null;
  click_date: string | null;
  campaign_id: string | null;
  ad_group_id: string | null;
  keyword_id: string | null;
  app_version: string | null;
  environment: string | null;
  test_attribution: number;
  referrer_source: string | null;
}

function toInstallAttribution(r: InstallRow): InstallAttribution {
  const status = (r.status === "resolved" || r.status === "failed" ? r.status : "pending") as AttributionStatus;
  const tokenSent = !!r.token_sent;
  return {
    installId: r.install_id,
    source: installSource(r),
    status,
    attributed: status === "resolved" && r.referrer_source === null ? r.attributed === 1 : null,
    tokenSent,
    attempts: r.attempts,
    error: r.error ?? (status === "failed" && !tokenSent ? "no token" : null),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    resolvedAt: r.resolved_at,
    installedAt: r.installed_at,
    installCountry: r.install_country,
    adsCountry: r.country,
    claimType: r.claim_type,
    conversionType: r.conversion_type,
    clickDate: r.click_date,
    campaignId: r.campaign_id,
    adGroupId: r.ad_group_id,
    keywordId: r.keyword_id,
    appVersion: r.app_version,
    environment: r.environment,
    test: !!r.test_attribution,
  };
}

/** Attribution rows of these installs of an app (primary-key probes, at most 90 ids), in the given order. */
export async function installAttributions(db: Db, appId: string, installIds: string[]): Promise<InstallAttribution[]> {
  const ids = [...new Set(installIds.map((x) => x.toLowerCase()))].slice(0, 90);
  if (!ids.length) return [];
  const { results } = await db
    .prepare(`${INSTALL_ROW_SQL} WHERE app_id = ? AND install_id IN (${ids.map(() => "?").join(",")})`)
    .bind(appId, ...ids)
    .all<InstallRow>();
  const byId = new Map(results.map((r) => [r.install_id, toInstallAttribution(r)]));
  return ids.map((id) => byId.get(id)).filter((x): x is InstallAttribution => !!x);
}

/** GET /apps/:id/installs/:installId: one install's attribution row. */
export const installAttribution = defineDbFunction("installAttribution", async (db, args: { appId: string; installId: string }): Promise<InstallAttribution | null> => {
  return (await installAttributions(db, args.appId, [args.installId]))[0] ?? null;
});

/** An error grouped into a reason: "HTTP 404", "token expired", "no token", "xcode build"... (at most 60 characters). */
export function attributionErrorReason(error: string | null, status: string, tokenSent: boolean): string | null {
  if (!error) return status === "failed" && !tokenSent ? "no token" : status === "failed" ? "failed (no error)" : null;
  const http = /^(\d{3})\b/.exec(error);
  if (http) return `HTTP ${http[1]}`;
  if (error.startsWith("xcode build")) return "xcode build";
  return error.slice(0, 60);
}

/** Longest range of GET /apps/:id/attribution/health. */
export const HEALTH_MAX_DAYS = 92;

/**
 * Attribution health of an app per UTC day (first report) and country (Apple's for attributed installs, like LTV; else the
 * install's first report): installs, token sent, attributed true /
 * false, pending, failed (and no token), error reasons. Production installs only; test devices and Apple's test
 * attribution are left out. Reads the workspace's installs of the range (idx_attributions_ws_created), grouped in SQL.
 */
export const attributionHealth = defineDbFunction("attributionHealth", async (db, args: { workspaceId: string; appId: string; from: string; to: string }): Promise<AttributionHealth> => {
  const t0 = dayStart(args.from);
  const t1 = dayStart(addDays(args.to, 1));
  const testDevices = installsInSql("a.install_id", await appTestInstalls(db, args.appId));
  const { results } = await db
    .prepare(
      `SELECT strftime('%Y-%m-%d', a.created_at / 1000, 'unixepoch') AS day, COALESCE(a.country, a.install_country, '??') AS ctry, a.status, a.attributed,
         a.token IS NOT NULL OR a.attempts > 0 AS token_sent, a.attempts > 1 AS retried, a.error, COUNT(*) AS n
       FROM attributions a WHERE a.workspace_id = ? AND a.created_at >= ? AND a.created_at < ? AND a.app_id = ? AND a.referrer_source IS NULL
         AND a.test_attribution = 0 AND ${PRODUCTION_INSTALL("a")}${testDevices ? ` AND NOT ${testDevices}` : ""}
       GROUP BY day, ctry, a.status, a.attributed, token_sent, retried, a.error`,
    )
    .bind(args.workspaceId, t0, t1, args.appId)
    .all<{ day: string; ctry: string; status: string; attributed: number; token_sent: number; retried: number; error: string | null; n: number }>();
  const empty = (): AttributionHealth["totals"] => ({ installs: 0, tokenSent: 0, attributed: 0, attributedRetried: 0, notAttributed: 0, notAttributedRetried: 0, pending: 0, failed: 0, noToken: 0, errors: {} });
  const rows = new Map<string, AttributionHealthRow>();
  const totals = empty();
  for (const r of results) {
    const k = `${r.day}|${r.ctry}`;
    let row = rows.get(k);
    if (!row) rows.set(k, (row = { date: r.day, country: r.ctry, ...empty() }));
    for (const x of [row, totals]) {
      x.installs += r.n;
      if (r.token_sent) x.tokenSent += r.n;
      if (r.status === "resolved") {
        if (r.attributed === 1) {
          x.attributed += r.n;
          if (r.retried) x.attributedRetried += r.n;
        } else {
          x.notAttributed += r.n;
          if (r.retried) x.notAttributedRetried += r.n;
        }
      } else if (r.status === "failed") {
        x.failed += r.n;
        if (!r.token_sent) x.noToken += r.n;
      } else x.pending += r.n;
      const reason = r.status === "resolved" ? null : attributionErrorReason(r.error, r.status, !!r.token_sent);
      if (reason) x.errors[reason] = (x.errors[reason] ?? 0) + r.n;
    }
  }
  const list = [...rows.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : b.installs - a.installs || (a.country < b.country ? -1 : 1)));
  return { appId: args.appId, from: args.from, to: args.to, totals, rows: list };
});
