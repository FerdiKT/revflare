// Live users ("now / last 30 minutes", like Firebase's realtime card): installs that sent any RevflareKit event in the
// last 30 minutes, per app, per minute and per country. Three Analytics Engine queries (worker/lib/wae.ts, liveSql)
// cached 1 minute (the window is rounded to the minute, so every reader in that minute shares them); production data
// from other devices than the apps' test ones (worker/lib/test-data.ts). Analytics Engine shows an event about a
// minute or two after it is written, and RevflareKit uploads its events every 30 seconds: the window ends 2 minutes
// before the current minute.
// An install counts when it sent an event (app_open, session_start, screen_view, app_background, the app's own...); an
// app open in the foreground without any event does not (no SDK heartbeat). Apps without events (no RevflareKit
// events, or none for a week: settings `events_last:<app>`) are listed as `silent` and not queried.

import type { LiveUsers } from "../../shared/types";
import type { Db } from "./db";
import { lastEventKey } from "./events";
import { parseTestInstalls } from "./test-data";
import { now } from "./util";
import { analyticsConfig, analyticsMissing, liveSql, num, runSql } from "./wae";

export const LIVE_WINDOW_MINUTES = 30;
export const LIVE_TTL_MS = 60_000;
/** Whole minutes left out at the end of the window (Analytics Engine delay). */
export const LIVE_LAG_MINUTES = 2;
const MINUTE = 60_000;
/** An app whose last production event is older than this is "silent" (shown, not queried). */
const SILENT_AFTER_MS = 7 * 86_400_000;
/** Apps per query (index1 IN (...)). */
const CHUNK = 50;

interface AppRow {
  id: string;
  name: string;
  icon_url: string | null;
  test_installs: string | null;
}

const minuteOf = (v: unknown): number => {
  const s = String(v ?? "");
  const t = Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? `${s.replace(" ", "T")}Z` : s);
  return Number.isFinite(t) ? Math.floor(t / MINUTE) * MINUTE : NaN;
};

export async function liveUsers(env: Env, db: Db, args: { workspaceId: string; appIds: string[] | null; origin?: string; at?: number }): Promise<LiveUsers> {
  const at = args.at ?? now();
  // [from, to): 30 whole minutes ending LIVE_LAG_MINUTES before the current one. Analytics Engine shows events about
  // two minutes late (measured on production, plus RevflareKit's 30-second upload), so the newest minutes would always
  // read near zero. Rounded so every reader in the minute shares the cached queries.
  const toMs = Math.floor(at / MINUTE) * MINUTE - LIVE_LAG_MINUTES * MINUTE;
  const fromMs = toMs - LIVE_WINDOW_MINUTES * MINUTE;
  const ids = args.appIds?.length ? args.appIds.slice(0, 200) : null;
  const { results: apps } = await db
    .prepare(
      `SELECT id, name, icon_url, test_installs FROM apps WHERE workspace_id = ? AND archived = 0${ids ? ` AND id IN (${ids.map(() => "?").join(", ")})` : ""} ORDER BY name COLLATE NOCASE`,
    )
    .bind(args.workspaceId, ...(ids ?? []))
    .all<AppRow>();
  const lastByApp = new Map<string, number>();
  for (let i = 0; i < apps.length; i += 90) {
    const part = apps.slice(i, i + 90);
    const { results } = await db
      .prepare(`SELECT key, value FROM settings WHERE key IN (${part.map(() => "?").join(", ")})`)
      .bind(...part.map((a) => lastEventKey(a.id)))
      .all<{ key: string; value: string }>();
    for (const r of results) lastByApp.set(r.key.slice(lastEventKey("").length), Number(r.value));
  }
  const silentApps = apps
    .filter((a) => !(lastByApp.get(a.id)! > at - SILENT_AFTER_MS))
    .map((a) => ({ appId: a.id, name: a.name, lastEventAt: lastByApp.get(a.id) ?? null }));
  // The "last event" note is written at most every 10 minutes per isolate: an app noted before the window minus that
  // margin sent nothing in it. Those are 0 without a query.
  const queried = apps.filter((a) => (lastByApp.get(a.id) ?? 0) >= fromMs - 15 * MINUTE);
  const minutes = Array.from({ length: LIVE_WINDOW_MINUTES }, (_, k) => ({ at: fromMs + k * MINUTE, users: 0 }));
  const base: LiveUsers = { asOf: at, windowMinutes: LIVE_WINDOW_MINUTES, configured: true, total: 0, minutes, apps: [], countries: [], silentApps, sampled: false };
  if (!analyticsMissing(env).query) return { ...base, configured: false };
  if (!queried.length) return base;

  const { dataset } = analyticsConfig(env);
  const opts = { origin: args.origin, ttlMs: LIVE_TTL_MS };
  const perApp = new Map<string, number>();
  const perMinute = new Map<number, number>();
  const perCountry = new Map<string, number>();
  let sampled = false;
  for (let i = 0; i < queried.length; i += CHUNK) {
    const part = queried.slice(i, i + CHUNK);
    const excluded = part.flatMap((a) => parseTestInstalls(a.test_installs));
    const q = liveSql(dataset, part.map((a) => a.id), fromMs, toMs, excluded);
    const [a, m, c] = await Promise.all([runSql(env, q.apps, opts), runSql(env, q.minutes, opts), runSql(env, q.countries, opts)]);
    for (const r of a) {
      perApp.set(String(r.app), Math.round(num(r.users)));
      if (num(r.si) > 1) sampled = true;
    }
    for (const r of m) {
      const t = minuteOf(r.minute);
      if (Number.isFinite(t)) perMinute.set(t, (perMinute.get(t) ?? 0) + Math.round(num(r.users)));
    }
    for (const r of c) {
      const country = String(r.country ?? "").toUpperCase();
      perCountry.set(country, (perCountry.get(country) ?? 0) + Math.round(num(r.users)));
    }
  }
  for (const b of minutes) b.users = perMinute.get(b.at) ?? 0;
  const byId = new Map(apps.map((a) => [a.id, a]));
  const appList = [...perApp.entries()]
    .filter(([, users]) => users > 0)
    .map(([appId, users]) => ({ appId, name: byId.get(appId)?.name ?? appId, iconUrl: byId.get(appId)?.icon_url ?? null, users }))
    .sort((x, y) => y.users - x.users || x.name.localeCompare(y.name));
  const countries = [...perCountry.entries()]
    .filter(([, users]) => users > 0)
    .map(([country, users]) => ({ country: /^[A-Z]{2}$/.test(country) ? country : "", users }))
    .sort((x, y) => y.users - x.users)
    .slice(0, 10);
  return { ...base, total: appList.reduce((s, x) => s + x.users, 0), apps: appList, countries, sampled };
}
