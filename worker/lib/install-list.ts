// Installs of an app, one row each (GET /apps/:id/installs), and one install's first sessions
// (GET /apps/:id/installs/:installId/activity): to follow single users who did not buy, without knowing a customer id.
//
// Candidates come either from the install's first report (attributions, idx_attributions_ws_created) or, with `event`,
// from the installs that sent that event in the range: key events (first_open, paywall_*, purchase_*, onboarding_*,
// experiment_exposure and the app's patterns) are read exactly from app_events through (app_id, name, ts); any other
// event comes from Analytics Engine (sampled, 90 days), read in the Worker and passed in as `candidates`.
// Each candidate is then completed in chunks of CHUNK installs (primary-key / index probes only): attribution row and
// Apple Ads names, purchase state (install_links → transactions), key-event counts and experiment arms (app_events by
// (app_id, install_id, ts)). Filters that need those reads (purchase, variant) are applied chunk by chunk and the walk
// stops once `limit` rows are found or SCAN_MAX candidates were examined, so a call stays bounded.

import type { InstallActivity, InstallList, InstallListItem, InstallPurchaseState, InstallSource } from "../../shared/types";
import { EXPERIMENT_EXPOSURE_EVENT } from "../../shared/types";
import { lookupNames } from "./ads-names";
import { keyEventActivity } from "./customer-activity";
import { defineDbFunction, type Db } from "./db";
import { exactPlan } from "./key-events";
import { addDays, dayStart } from "./money";
import { installAttributions } from "./install-attribution";
import { appTestInstalls, excludeInstallsSql, PRODUCTION_INSTALL } from "./test-data";
import { now } from "./util";

/** Rows returned at most. */
export const INSTALL_LIST_MAX = 500;
/** Candidates examined at most per call (newest first). */
export const SCAN_MAX = 3_000;
/** Installs completed per round (≤ 90 bound ids per statement). */
const CHUNK = 80;
/** Longest range. */
export const INSTALL_LIST_MAX_DAYS = 92;

export interface InstallCandidate {
  install: string;
  first: number;
  last: number;
  n: number;
}

export interface InstallListArgs {
  workspaceId: string;
  appId: string;
  from: string;
  to: string;
  event: string | null;
  source: InstallSource | null;
  country: string | null;
  variant: string | null;
  purchase: InstallPurchaseState | "any" | null;
  includeTest: boolean;
  limit: number;
  /** Installs that sent `event` (Analytics Engine, newest first), when the event is not read exactly here. */
  candidates?: InstallCandidate[] | null;
  candidatesTruncated?: boolean;
}

export type InstallListResult = InstallList | { needsSampled: true; note: string | null };

const variantMatches = (variants: string[], want: string) => variants.some((v) => v === want || v.endsWith(`:${want}`) || v.startsWith(`${want}:`));

/** Purchase state from an install's transactions: paid when one paid purchase is not refunded, refunded when every paid one is, trial when only trials. */
export function purchaseState(rows: { kind: string; refunded: number }[]): InstallPurchaseState {
  if (!rows.length) return "none";
  const paid = rows.filter((r) => r.kind !== "trial");
  if (!paid.length) return "trial";
  return paid.some((r) => !r.refunded) ? "paid" : "refunded";
}

/** Purchase state and customer of these installs (install_links by (app_id, install_id), then transactions by primary key of the original). */
export async function installPurchases(db: Db, appId: string, ids: string[]): Promise<Map<string, { purchase: InstallPurchaseState; customerId: string | null }>> {
  const out = new Map<string, { purchase: InstallPurchaseState; customerId: string | null }>();
  if (!ids.length) return out;
  const { results } = await db
    .prepare(
      `SELECT l.install_id AS install, t.kind, t.customer_id, (t.refunded_at IS NOT NULL OR t.revoked_at IS NOT NULL) AS refunded
       FROM install_links l JOIN transactions t ON t.app_id = l.app_id AND t.original_transaction_id = l.original_transaction_id
       WHERE l.app_id = ? AND l.install_id IN (${ids.map(() => "?").join(",")}) AND t.environment = 'Production'`,
    )
    .bind(appId, ...ids)
    .all<{ install: string; kind: string; customer_id: string | null; refunded: number }>();
  const by = new Map<string, { kind: string; refunded: number; customer_id: string | null }[]>();
  for (const r of results) {
    const list = by.get(r.install) ?? [];
    list.push(r);
    by.set(r.install, list);
  }
  for (const id of ids) {
    const rows = by.get(id) ?? [];
    out.set(id, { purchase: purchaseState(rows), customerId: rows.find((r) => r.customer_id)?.customer_id ?? null });
  }
  return out;
}

/** Key-event counts per name and experiment arms of these installs (app_events by (app_id, install_id, ts)). */
async function installEvents(db: Db, appId: string, ids: string[]): Promise<Map<string, { events: Record<string, number>; variants: string[] }>> {
  const out = new Map<string, { events: Record<string, number>; variants: string[] }>();
  for (const id of ids) out.set(id, { events: {}, variants: [] });
  if (!ids.length) return out;
  const { results } = await db
    .prepare(
      `SELECT install_id AS install, name, CASE WHEN name = ? THEN variant ELSE '' END AS v, COUNT(*) AS n FROM app_events
       WHERE app_id = ? AND install_id IN (${ids.map(() => "?").join(",")}) GROUP BY install_id, name, v`,
    )
    .bind(EXPERIMENT_EXPOSURE_EVENT, appId, ...ids)
    .all<{ install: string; name: string; v: string; n: number }>();
  for (const r of results) {
    const x = out.get(r.install);
    if (!x) continue;
    x.events[r.name] = (x.events[r.name] ?? 0) + r.n;
    if (r.v && !x.variants.includes(r.v)) x.variants.push(r.v);
  }
  for (const x of out.values()) x.variants.sort();
  return out;
}

export const listInstalls = defineDbFunction("listInstalls", async (db, args: InstallListArgs): Promise<InstallListResult> => {
  const t0 = dayStart(args.from);
  const t1 = dayStart(addDays(args.to, 1));
  const limit = Math.max(1, Math.min(INSTALL_LIST_MAX, Math.trunc(args.limit) || 50));
  const testDevices = args.includeTest ? [] : await appTestInstalls(db, args.appId);
  const notes: string[] = [];
  let candidates: InstallCandidate[];
  let truncated = false;
  let eventSource: InstallList["eventSource"] = null;

  if (args.event) {
    if (args.candidates) {
      candidates = args.candidates;
      truncated = !!args.candidatesTruncated;
      eventSource = "sampled";
    } else {
      const plan = await exactPlan(db, args.appId, [args.event], args.from, args.to);
      if (!plan.exact) return { needsSampled: true, note: plan.note };
      eventSource = "exact";
      const test = args.includeTest ? "" : ` AND environment = 'production'${excludeInstallsSql("install_id", testDevices)}`;
      const { results } = await db
        .prepare(
          `SELECT install_id AS install, MIN(ts) AS first, MAX(ts) AS last, COUNT(*) AS n FROM app_events WHERE app_id = ? AND name = ? AND ts >= ? AND ts < ?${test}
           GROUP BY install_id ORDER BY last DESC LIMIT ?`,
        )
        .bind(args.appId, args.event, t0, t1, SCAN_MAX + 1)
        .all<InstallCandidate>();
      truncated = results.length > SCAN_MAX;
      candidates = results.slice(0, SCAN_MAX);
    }
  } else {
    const test = args.includeTest ? "" : ` AND ${PRODUCTION_INSTALL("a")} AND a.test_attribution = 0${excludeInstallsSql("a.install_id", testDevices)}`;
    const country = args.country ? " AND COALESCE(a.install_country, a.country) = ?" : "";
    const { results } = await db
      .prepare(
        `SELECT a.install_id AS install, a.created_at AS first, a.created_at AS last, 0 AS n FROM attributions a
         WHERE a.workspace_id = ? AND a.created_at >= ? AND a.created_at < ? AND a.app_id = ?${test}${country} ORDER BY a.created_at DESC LIMIT ?`,
      )
      .bind(args.workspaceId, t0, t1, args.appId, ...(args.country ? [args.country] : []), SCAN_MAX + 1)
      .all<InstallCandidate>();
    truncated = results.length > SCAN_MAX;
    candidates = results.slice(0, SCAN_MAX);
  }

  const items: InstallListItem[] = [];
  let scanned = 0;
  for (let i = 0; i < candidates.length && items.length < limit; i += CHUNK) {
    const chunk = candidates.slice(i, i + CHUNK);
    scanned += chunk.length;
    const ids = chunk.map((c) => c.install);
    const attrs = new Map((await installAttributions(db, args.appId, ids)).map((a) => [a.installId, a]));
    let keep = chunk.filter((c) => {
      const a = attrs.get(c.install);
      if (!args.includeTest && a && (a.test || (a.environment && a.environment !== "production"))) return false;
      if (args.source && (a?.source ?? "unknown") !== args.source) return false;
      if (args.country && (a?.installCountry ?? a?.adsCountry ?? null) !== args.country) return false;
      return true;
    });
    if (!keep.length) continue;
    const purchases = await installPurchases(db, args.appId, keep.map((c) => c.install));
    if (args.purchase) keep = keep.filter((c) => (args.purchase === "any" ? purchases.get(c.install)!.purchase !== "none" : purchases.get(c.install)!.purchase === args.purchase));
    if (!keep.length) continue;
    const events = await installEvents(db, args.appId, keep.map((c) => c.install));
    if (args.variant) keep = keep.filter((c) => variantMatches(events.get(c.install)!.variants, args.variant!));
    if (!keep.length) continue;
    const names = await lookupNames(db, args.workspaceId, {
      campaign: keep.map((c) => attrs.get(c.install)?.campaignId),
      adgroup: keep.map((c) => attrs.get(c.install)?.adGroupId),
      keyword: keep.map((c) => attrs.get(c.install)?.keywordId),
    });
    for (const c of keep) {
      if (items.length >= limit) break;
      const a = attrs.get(c.install) ?? null;
      const ads = a?.source === "apple_ads";
      const ev = events.get(c.install)!;
      const p = purchases.get(c.install)!;
      items.push({
        installId: c.install,
        firstSeenAt: a?.createdAt ?? c.first,
        source: a?.source ?? "unknown",
        campaignId: ads ? a!.campaignId : null,
        campaignName: ads && a!.campaignId ? (names.get(`campaign:${a!.campaignId}`) ?? null) : null,
        adGroupId: ads ? a!.adGroupId : null,
        adGroupName: ads && a!.adGroupId ? (names.get(`adgroup:${a!.adGroupId}`) ?? null) : null,
        keywordId: ads ? a!.keywordId : null,
        keywordName: ads && a!.keywordId ? (names.get(`keyword:${a!.keywordId}`) ?? null) : null,
        country: a?.installCountry ?? a?.adsCountry ?? null,
        appVersion: a?.appVersion ?? null,
        environment: a?.environment ?? null,
        variants: ev.variants,
        purchase: p.purchase,
        customerId: p.customerId,
        events: ev.events,
        matched: args.event ? { first: c.first, last: c.last, count: c.n } : null,
      });
    }
  }
  if (scanned < candidates.length || truncated) truncated = true;
  if (eventSource === "sampled") notes.push(`"${args.event}" is not a stored key event for this range: installs come from Analytics Engine (sampled at high volume, kept 90 days); some installs may be missing.`);
  notes.push("Key-event counts and experiment arms come from the stored key events (kept per the app's retention, 180 days by default); purchases count when linked to the install (production).");
  if (!args.event) notes.push("By install date only installs that sent a RevflareKit attribution report are listed.");
  if (truncated) notes.push(`Stopped after ${scanned} installs: narrow the range or filters to see more.`);
  return {
    appId: args.appId,
    from: args.from,
    to: args.to,
    basis: args.event ? "event" : "install",
    event: args.event,
    filters: { source: args.source, country: args.country, variant: args.variant, purchase: args.purchase, includeTest: args.includeTest },
    eventSource,
    items,
    scanned,
    truncated,
    notes,
  };
});

/** One install's attribution, purchase state and key-event sessions (the Worker swaps in every event from Analytics Engine when it can). */
export const installActivity = defineDbFunction(
  "installActivity",
  async (db, args: { appId: string; installId: string; order: "first" | "latest" }): Promise<InstallActivity | null> => {
    const id = args.installId.toLowerCase();
    const attribution = (await installAttributions(db, args.appId, [id]))[0] ?? null;
    const p = (await installPurchases(db, args.appId, [id])).get(id)!;
    const keyEvents = await keyEventActivity(db, args.appId, [id], now(), args.order);
    const activity = keyEvents?.sessions.length ? keyEvents : null;
    if (!attribution && !activity && p.purchase === "none") return null;
    return { appId: args.appId, installId: id, order: args.order, attribution, purchase: p.purchase, customerId: p.customerId, activity, notes: [] };
  },
);

