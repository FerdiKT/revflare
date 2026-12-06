import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { getDb } from "../../worker/lib/db";
import { call, notification, ownerClient } from "./helpers";

// In TEST_MODE an attribution token "test:<json>" resolves to <json>; any other token stays pending (Apple not asked),
// and "test:<not json>" is a retryable error.
const token = (json: object) => `test:${JSON.stringify(json)}`;

describe("attribution state per install and health", () => {
  it("shows each install's state, sums it per day and country, and moves a sale to Apple Ads when its install resolves late", async () => {
    const owner = await ownerClient();
    const bundleId = "com.example.attribution-health";
    const app = await call(owner, "/api/v1/apps", { body: { name: "Health", bundleId } });
    const appId = app.json.id as string;
    const sdkKey = app.json.sdkKey as string;
    const key = (app.json.revflareNotificationUrl as string).split("/").pop()!;
    // The install country comes from Cloudflare (none in tests): rows fall back to Apple's country, else "??".
    const report = (body: object) => call(null, "/sdk/v1/report", { body: { sdkKey, ...body } });

    const late = "44444444-4444-4444-8444-444444444444";
    const organic = "55555555-5555-4555-8555-555555555555";
    const noToken = "66666666-6666-4666-8666-666666666666";
    const erroring = "77777777-7777-4777-8777-777777777777";
    // Pending: Apple has not answered yet.
    expect((await report({ installId: late, attributionToken: "pending-token-not-resolved" })).json.attribution).toBe("pending");
    await report({ installId: organic, attributionToken: token({ attribution: false }) });
    await report({ installId: noToken });
    await report({ installId: erroring, attributionToken: "test:{not json" });

    // The pending install buys with appAccountToken = install id: its source is unknown until Apple answers.
    const t = Date.now() - 60_000;
    const n = await notification("ONE_TIME_CHARGE", { bundleId, transactionId: "9100", type: "Non-Consumable", purchaseDate: t, price: 19990, appAccountToken: late });
    expect((await call(null, `/apple/notifications/${key}`, { body: { signedPayload: n.signedPayload } })).status).toBe(200);
    const feed = await call(owner, `/api/v1/transactions?apps=${appId}`);
    const cid = feed.json.items[0].customerId as string;
    let cu = await call(owner, `/api/v1/customers/${cid}`);
    expect(cu.json.attribution.source).toBe("unknown");
    expect(cu.json.installs).toEqual([expect.objectContaining({ installId: late, status: "pending", attributed: null, tokenSent: true, attempts: 0, error: null, resolvedAt: null })]);
    const ltvBefore = await call(owner, `/api/v1/ltv?apps=${appId}&by=source&currency=USD`);
    expect(ltvBefore.json.rows.some((r: any) => r.group === "apple_ads")).toBe(false);

    const one = await call(owner, `/api/v1/apps/${appId}/installs/${erroring}`);
    expect(one.status).toBe(200);
    expect(one.json).toMatchObject({ status: "pending", tokenSent: true, attempts: 1 });
    expect(one.json.error).toBeTruthy();
    expect((await call(owner, `/api/v1/apps/${appId}/installs/${noToken}`)).json).toMatchObject({ status: "failed", tokenSent: false, attempts: 0, error: "no token", source: "organic" });
    expect((await call(owner, `/api/v1/apps/${appId}/installs/88888888-8888-4888-8888-888888888888`)).status).toBe(404);

    // Apple answers later (the SDK sends the token again): the earlier sale moves to Apple Ads everywhere, cached reads too.
    await report({ installId: late, attributionToken: token({ attribution: true, campaignId: 901, adGroupId: 902, keywordId: 903, countryOrRegion: "US", conversionType: "Download", claimType: "Click" }) });
    cu = await call(owner, `/api/v1/customers/${cid}`);
    expect(cu.json.attribution).toMatchObject({ source: "apple_ads", campaignId: "901", adGroupId: "902" });
    expect(cu.json.installs[0]).toMatchObject({ status: "resolved", attributed: true, attempts: 1, conversionType: "Download", claimType: "Click", adsCountry: "US" });
    expect(cu.json.installs[0].resolvedAt).toBeGreaterThan(0);
    const attributed = await call(owner, `/api/v1/revenue/attributed?apps=${appId}&range=7d&currency=USD`);
    expect(attributed.json.rows.find((r: any) => r.revenue > 0)).toMatchObject({ campaignId: "901", revenue: 19.99 });
    const ltvAfter = await call(owner, `/api/v1/ltv?apps=${appId}&by=source&currency=USD`);
    expect(ltvAfter.json.rows.find((r: any) => r.group === "apple_ads")).toMatchObject({ installs: 1, payers: 1 });

    // Countries of the first report (Cloudflare in production): Apple's country wins for attributed installs.
    await getDb(env).prepare("UPDATE attributions SET install_country = 'CA' WHERE app_id = ? AND install_id IN (?, ?)").bind(appId, late, organic).run();
    const h = await call(owner, `/api/v1/apps/${appId}/attribution/health?range=7d`);
    expect(h.status).toBe(200);
    expect(h.json.totals).toEqual({ installs: 4, tokenSent: 3, attributed: 1, attributedRetried: 0, notAttributed: 1, notAttributedRetried: 0, pending: 1, failed: 1, noToken: 1, errors: expect.any(Object) });
    expect(h.json.totals.errors["no token"]).toBe(1);
    const byCountry = Object.fromEntries(h.json.rows.map((r: any) => [r.country, r]));
    expect(Object.keys(byCountry).sort()).toEqual(["??", "CA", "US"]);
    expect(byCountry.US).toMatchObject({ installs: 1, attributed: 1, tokenSent: 1 });
    expect(byCountry.CA).toMatchObject({ installs: 1, notAttributed: 1 });
    expect(byCountry["??"]).toMatchObject({ installs: 2, pending: 1, failed: 1, noToken: 1 });
    expect((await call(owner, `/api/v1/apps/${appId}/attribution/health?range=200d`)).status).toBe(400);
  });
});
