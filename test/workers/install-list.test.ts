import { env, fetchMock } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetWaeCache } from "../../worker/lib/wae";
import { eventsTestHooks, resetEventsState } from "../../worker/lib/events";
import { call, notification, ownerClient } from "./helpers";

const SQL_PATH = `/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`;
const dbExec = (sql: string, params: (string | number | null)[] = []) => env.DATABASE.get(env.DATABASE.idFromName("main")).exec([{ sql, params, mode: "run" }], false);

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
beforeEach(() => {
  resetWaeCache();
  eventsTestHooks.binding = { writeDataPoint: () => {} };
  resetEventsState();
});
afterEach(() => {
  eventsTestHooks.binding = null;
  fetchMock.assertNoPendingInterceptors();
});

const token = (json: object) => `test:${JSON.stringify(json)}`;
const MIN = 60_000;

describe("install list and install activity", () => {
  it("lists installs by install date or by event, filters them and shows one install's first sessions", async () => {
    const owner = await ownerClient();
    const bundleId = "com.example.install-list";
    const app = await call(owner, "/api/v1/apps", { body: { name: "Installs", bundleId } });
    const appId = app.json.id as string;
    const sdkKey = app.json.sdkKey as string;
    const key = (app.json.revflareNotificationUrl as string).split("/").pop()!;
    const report = (body: object) => call(null, "/sdk/v1/report", { body: { sdkKey, ...body } });
    const send = (installId: string, events: object[], appVersion = "1.2.6") =>
      call(null, "/sdk/v1/events", { body: { installId, appVersion, events }, headers: { "x-revflare-key": sdkKey } });

    const ads = "a1a1a1a1-0000-4000-8000-000000000001";
    const organic = "a1a1a1a1-0000-4000-8000-000000000002";
    const buyer = "a1a1a1a1-0000-4000-8000-000000000003";
    const idle = "a1a1a1a1-0000-4000-8000-000000000004";
    await report({ installId: ads, appVersion: "1.2.6", attributionToken: token({ attribution: true, campaignId: 501, adGroupId: 502, keywordId: 503, countryOrRegion: "US", conversionType: "Download", claimType: "Click" }) });
    await report({ installId: organic, appVersion: "1.2.6", attributionToken: token({ attribution: false }) });
    await report({ installId: buyer, appVersion: "1.2.5", attributionToken: token({ attribution: false }) });
    await report({ installId: idle, appVersion: "1.2.6" });
    await call(owner, "/api/v1/attribution/names", { method: "PUT", body: { names: [{ kind: "campaign", id: "501", name: "HU Search" }, { kind: "keyword", id: "503", name: "heads up game" }] } });

    const t = Date.now() - 30 * MIN;
    const s = (n: number) => `5e5e5e5e-0000-4000-8000-00000000000${n}`;
    const flow = (installId: string, session: string, names: string[], variant: string) =>
      send(
        installId,
        names.map((name, k) => ({
          id: `${installId.slice(0, 8)}-${k}-4000-8000-${session.slice(-12)}`,
          name,
          ts: t + k * 1000,
          sessionId: session,
          props: name === "experiment_exposure" ? { experiment: "price", variant: `price:${variant}` } : name.startsWith("purchase") || name === "paywall_view" ? { product: "hu_lifetime" } : {},
        })),
      );
    expect((await flow(ads, s(1), ["first_open", "experiment_exposure", "paywall_view", "purchase_start", "purchase_cancel"], "high")).status).toBe(200);
    expect((await flow(organic, s(2), ["first_open", "experiment_exposure", "paywall_view", "purchase_start", "purchase_cancel"], "low")).status).toBe(200);
    expect((await flow(buyer, s(3), ["first_open", "experiment_exposure", "paywall_view", "purchase_start", "purchase_cancel", "purchase_start", "purchase_success"], "low")).status).toBe(200);
    // The buyer's purchase links to its install through appAccountToken.
    const n = await notification("ONE_TIME_CHARGE", { bundleId, transactionId: "77001", type: "Non-Consumable", purchaseDate: t + 10_000, price: 29990, appAccountToken: buyer });
    expect((await call(null, `/apple/notifications/${key}`, { body: { signedPayload: n.signedPayload } })).status).toBe(200);

    const list = async (q: string) => {
      const r = await call(owner, `/api/v1/apps/${appId}/installs?range=7d${q}`);
      expect(r.status).toBe(200);
      return r.json;
    };

    // By install date: every install, newest first.
    const all = await list("");
    expect(all.basis).toBe("install");
    expect(all.items.map((i: any) => i.installId).sort()).toEqual([ads, organic, buyer, idle].sort());
    const a = all.items.find((i: any) => i.installId === ads);
    expect(a).toMatchObject({ source: "apple_ads", campaignId: "501", campaignName: "HU Search", keywordId: "503", keywordName: "heads up game", country: "US", appVersion: "1.2.6", variants: ["price:high"], purchase: "none", matched: null });
    expect(a.events).toMatchObject({ first_open: 1, purchase_start: 1, purchase_cancel: 1 });
    expect(all.items.find((i: any) => i.installId === buyer)).toMatchObject({ source: "organic", purchase: "paid", appVersion: "1.2.5" });
    expect(all.items.find((i: any) => i.installId === buyer).customerId).toBeTruthy();

    // By event before key events cover the range: the installs come from Analytics Engine (sampled).
    const sqls: string[] = [];
    fetchMock
      .get("https://api.cloudflare.com")
      .intercept({ path: SQL_PATH, method: "POST" })
      .reply((opts) => {
        sqls.push(String(opts.body));
        return { statusCode: 200, data: JSON.stringify({ meta: [], data: [{ install: ads, first: t + 3000, last: t + 3000, n: 1, si: 1 }, { install: buyer, first: t + 3000, last: t + 5000, n: 2, si: 1 }] }) };
      });
    const sampled = await list("&event=purchase_start&purchase=none");
    expect(sqls[0]).toContain("blob1 = 'purchase_start'");
    expect(sampled).toMatchObject({ eventSource: "sampled" });
    expect(sampled.items.map((i: any) => i.installId)).toEqual([ads]);
    expect(sampled.notes.join(" ")).toContain("sampled");

    // Covered: read exactly from the stored key events.
    await dbExec("UPDATE apps SET key_events_since = ? WHERE id = ?", [new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10), appId]);
    // By event: purchase_start, without a purchase.
    const quit = await list("&event=purchase_start&purchase=none");
    expect(quit).toMatchObject({ basis: "event", event: "purchase_start", eventSource: "exact" });
    expect(quit.items.map((i: any) => i.installId).sort()).toEqual([ads, organic].sort());
    expect(quit.items[0].matched).toMatchObject({ count: 1 });
    const started = await list("&event=purchase_start");
    expect(started.items.find((i: any) => i.installId === buyer).matched.count).toBe(2);

    // Source, country, variant, purchase filters.
    expect((await list("&source=apple_ads")).items.map((i: any) => i.installId)).toEqual([ads]);
    expect((await list("&country=us")).items.map((i: any) => i.installId)).toEqual([ads]);
    expect((await list("&variant=low")).items.map((i: any) => i.installId).sort()).toEqual([organic, buyer].sort());
    expect((await list("&variant=price:high")).items.map((i: any) => i.installId)).toEqual([ads]);
    expect((await list("&purchase=any")).items.map((i: any) => i.installId)).toEqual([buyer]);
    expect((await list("&limit=1")).items).toHaveLength(1);
    expect((await call(owner, `/api/v1/apps/${appId}/installs?source=bogus`)).status).toBe(400);
    expect((await call(owner, `/api/v1/apps/${appId}/installs?purchase=maybe`)).status).toBe(400);
    expect((await call(owner, `/api/v1/apps/${appId}/installs?from=2026-01-01&to=2026-12-01`)).status).toBe(400);

    // One install's first session: Analytics Engine failing, the stored key events stand in.
    const failSql = () =>
      fetchMock
        .get("https://api.cloudflare.com")
        .intercept({ path: SQL_PATH, method: "POST" })
        .reply(() => ({ statusCode: 500, data: JSON.stringify({ errors: [{ message: "boom" }] }) }));
    failSql();
    failSql();
    const act = await call(owner, `/api/v1/apps/${appId}/installs/${organic.toUpperCase()}/activity`);
    expect(act.status).toBe(200);
    expect(act.json).toMatchObject({ installId: organic, order: "first", purchase: "none", customerId: null });
    expect(act.json.attribution).toMatchObject({ source: "organic", status: "resolved" });
    expect(act.json.activity.source).toBe("key_events");
    expect(act.json.activity.sessions[0].events.map((e: any) => e.name)).toEqual(["first_open", "experiment_exposure", "paywall_view", "purchase_start", "purchase_cancel"]);
    expect(act.json.activity.sessions[0].events[3].detail).toBe("product hu_lifetime");
    expect(act.json.notes.length).toBeGreaterThan(0);
    expect((await call(owner, `/api/v1/apps/${appId}/installs/a1a1a1a1-0000-4000-8000-0000000000ff/activity`)).status).toBe(404);
    expect((await call(owner, `/api/v1/apps/${appId}/installs/not-a-uuid/activity`)).status).toBe(400);
  });
});
