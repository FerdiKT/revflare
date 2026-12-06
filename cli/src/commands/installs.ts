import { str } from "../args.js";
import type { Command } from "../context.js";
import { UsageError } from "../errors.js";
import { c, fmtDuration, fmtWhen, println, printJson, table } from "../format.js";
import { resolveApp } from "../resolve.js";
import { INSTALL_PURCHASE_STATES, INSTALL_SOURCES, type InstallActivity, type InstallList, type InstallListItem } from "../types.js";
import { positiveInt, RANGE_OPTIONS, rangeQuery } from "./common.js";
import { installLine } from "./attribution.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** "Apple Ads · HU Search → heads up game", "Organic"... */
export function acquisitionLabel(i: InstallListItem): string {
  if (i.source !== "apple_ads") return i.source === "organic" ? "Organic" : i.source === "unknown" ? c.gray("unknown") : i.source;
  const name = (id: string | null, n: string | null) => (id ? (n ?? `#${id}`) : null);
  const path = [name(i.campaignId, i.campaignName), name(i.keywordId, i.keywordName) ?? name(i.adGroupId, i.adGroupName)].filter(Boolean).join(" → ");
  return `Apple Ads${path ? ` · ${path}` : ""}`;
}

/** The furthest purchase / paywall steps of an install: "paywall 2 · start 1 · cancel 1". */
export function eventsLabel(e: Record<string, number>): string {
  const short: [string, string][] = [
    ["paywall_view", "paywall"],
    ["purchase_start", "start"],
    ["purchase_cancel", "cancel"],
    ["purchase_failed", "failed"],
    ["purchase_success", "success"],
  ];
  const parts = short.filter(([k]) => e[k]).map(([k, label]) => `${label} ${e[k]}`);
  const onboarding = Object.entries(e).filter(([k]) => k.startsWith("onboarding_")).reduce((s, [, n]) => s + n, 0);
  if (onboarding) parts.unshift(`onb ${onboarding}`);
  return parts.join(" · ");
}

const purchaseLabel = (p: InstallListItem["purchase"]) => (p === "paid" ? c.green("paid") : p === "trial" ? c.yellow("trial") : p === "refunded" ? c.red("refunded") : c.gray("none"));

async function activityCommand(ctx: Parameters<Command["run"]>[0], appSel: string, installId: string, latest: boolean) {
  const a = resolveApp(appSel, (await ctx.apps()).items);
  const r = await ctx.api.get<InstallActivity>(`/apps/${encodeURIComponent(a.id)}/installs/${encodeURIComponent(installId.toLowerCase())}/activity`, latest ? { order: "latest" } : {});
  if (ctx.json) return printJson(r);
  println(`${c.bold("Install")}  ${r.installId}  ${c.gray(a.name)}`);
  if (r.attribution) println(`${c.gray("Attribution".padEnd(14))}${installLine(r.attribution)}`);
  println(`${c.gray("Purchase".padEnd(14))}${purchaseLabel(r.purchase)}${r.customerId ? c.gray(`  customer ${r.customerId}`) : ""}`);
  const act = r.activity;
  if (!act?.sessions.length) {
    println("", "No events in the retention window.");
  } else {
    println("", `${c.bold(r.order === "first" ? "First sessions" : "Latest sessions")} ${c.gray(act.source === "events" ? "(every event)" : "(key events only)")}`);
    for (const s of act.sessions) {
      const meta = [fmtDuration(Math.max(0, s.endedAt - s.startedAt)), s.appVersion ? `v${s.appVersion}` : null, s.environment && s.environment !== "production" ? s.environment : null].filter(Boolean).join(" · ");
      println(`${c.gray(fmtWhen(s.startedAt).padEnd(20))}${c.gray(meta)}`);
      for (const e of s.events) println(`  ${c.gray(`+${fmtDuration(Math.max(0, e.ts - s.startedAt))}`.padEnd(9))}${e.name}${e.detail ? c.gray(` (${e.detail})`) : ""}${e.count > 1 ? c.gray(` ×${e.count}`) : ""}`);
    }
  }
  for (const n of r.notes) println(c.gray(n));
}

export const installs: Command = {
  name: "installs",
  args: "<app> [<install-id>]",
  summary: "RevflareKit installs one by one: source, campaign / keyword, country, version, experiment arms, purchase; one install's first session.",
  description:
    "Lists an app's installs newest first, by the day they first reported (default the last 14 days, at most 92), or with\n" +
    "--event <name> the installs that sent that event in the range (e.g. purchase_start, purchase_cancel, paywall_view).\n" +
    "Filters: --source (apple_ads, organic, unknown...), --country, --variant (experiment arm: <variant> or <experiment>:<variant>),\n" +
    "--no-purchase (no purchase linked) or --purchase none|trial|paid|refunded|any. EVENTS sums the install's key events.\n" +
    "Data: key events (first_open, paywall_*, purchase_*, onboarding_*, experiment_exposure, the app's patterns) are stored\n" +
    "exactly for the app's retention (180 days by default); any other --event comes from Analytics Engine (90 days, sampled at\n" +
    "high volume). Only installs that reported to RevflareKit appear; purchases count when linked to the install\n" +
    "(appAccountToken or the SDK's transaction report), production only.\n" +
    "<app> <install-id>: that install's first sessions, every event in order (--latest: the newest sessions).",
  options: {
    ...RANGE_OPTIONS,
    event: { type: "string", short: "e", arg: "<name>", description: "Installs that sent this event in the range" },
    source: { type: "string", arg: `<${INSTALL_SOURCES.join("|")}>`, description: "Acquisition source" },
    country: { type: "string", arg: "<CC>", description: "Install country (first report, else Apple's)" },
    variant: { type: "string", arg: "<variant>", description: "Experiment arm (<variant> or <experiment>:<variant>)" },
    purchase: { type: "string", arg: `<${INSTALL_PURCHASE_STATES.join("|")}|any>`, description: "Purchase state" },
    "no-purchase": { type: "boolean", description: "Same as --purchase none" },
    limit: { type: "string", short: "n", arg: "<n>", description: "Rows (default 50, at most 500)" },
    "include-test": { type: "boolean", description: "Include sandbox / Xcode builds and test devices" },
    latest: { type: "boolean", description: "<install-id>: the newest sessions instead of the first ones" },
  },
  min: 1,
  max: 2,
  examples: [
    "revflare installs com.example.app --range 7d",
    "revflare installs com.example.app --event purchase_start --no-purchase --range 14d",
    "revflare installs com.example.app --event purchase_cancel --source apple_ads --country US",
    "revflare installs com.example.app --variant price:high --purchase none",
    "revflare installs com.example.app 2f1c0e6a-0000-4000-8000-000000000000",
  ],
  async run(ctx, { values, positionals }) {
    if (positionals[1]) {
      if (!UUID_RE.test(positionals[1])) throw new UsageError("The install id is a UUID (revflare installs <app> to list them)");
      return activityCommand(ctx, positionals[0], positionals[1], !!values.latest);
    }
    const a = resolveApp(positionals[0], (await ctx.apps()).items);
    const q: Record<string, string | undefined> = { ...rangeQuery(values) };
    if (!q.range && !q.from) q.range = "14d";
    const purchase = values["no-purchase"] ? "none" : str(values.purchase);
    if (values["no-purchase"] && str(values.purchase) && str(values.purchase) !== "none") throw new UsageError("--no-purchase and --purchase disagree");
    Object.assign(q, {
      event: str(values.event),
      source: str(values.source),
      country: str(values.country)?.toUpperCase(),
      variant: str(values.variant),
      purchase,
      limit: positiveInt(str(values.limit), "limit", 50),
      includeTest: values["include-test"] ? "true" : undefined,
    });
    const r = await ctx.api.get<InstallList>(`/apps/${encodeURIComponent(a.id)}/installs`, q);
    if (ctx.json) return printJson(r);
    const by = r.event ? `that sent ${r.event}${r.eventSource === "sampled" ? " (sampled)" : ""}` : "by first report";
    println(`${c.bold("Installs")}  ${a.name}  ${r.from} → ${r.to}  ${c.gray(by)}`);
    if (!r.items.length) println("No installs match.");
    else
      println(
        table(
          [
            { header: "INSTALL" },
            { header: r.event ? `LAST ${r.event.toUpperCase()}` : "FIRST SEEN" },
            { header: "SOURCE" },
            { header: "CTRY" },
            { header: "VER" },
            { header: "VARIANTS" },
            { header: "PURCHASE" },
            { header: "EVENTS", flex: true },
          ],
          r.items.map((i) => [
            i.installId,
            fmtWhen(r.event && i.matched ? i.matched.last : i.firstSeenAt),
            acquisitionLabel(i),
            i.country ?? "-",
            i.appVersion ?? "-",
            i.variants.join(", ") || "-",
            purchaseLabel(i.purchase),
            eventsLabel(i.events),
          ]),
        ),
      );
    println(c.gray(`${r.items.length} shown, ${r.scanned} examined${r.truncated ? " (more exist: narrow the range or filters)" : ""}. One install: revflare installs ${positionals[0]} <install-id>`));
    for (const n of r.notes) println(c.gray(n));
  },
};
