import { afterEach, describe, expect, it, vi } from "vitest";
import { run } from "../src/main.js";
import type { InstallActivity, InstallList } from "../src/types.js";
import { app, capture, loggedInEnv, mockFetch } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

const APPS = { items: [app("app_1", "Heads Up", "com.example.headsup")] };
const I1 = "a1a1a1a1-0000-4000-8000-000000000001";
const t = Date.UTC(2026, 11, 5, 12);

const LIST: InstallList = {
  appId: "app_1",
  from: "2026-11-22",
  to: "2026-12-05",
  basis: "event",
  event: "purchase_start",
  filters: { source: null, country: null, variant: null, purchase: "none", includeTest: false },
  eventSource: "exact",
  items: [
    {
      installId: I1,
      firstSeenAt: t - 60_000,
      source: "apple_ads",
      campaignId: "501",
      campaignName: "HU Search",
      adGroupId: "502",
      adGroupName: null,
      keywordId: "503",
      keywordName: "heads up game",
      country: "US",
      appVersion: "1.2.6",
      environment: "production",
      variants: ["price:high"],
      purchase: "none",
      customerId: null,
      events: { first_open: 1, paywall_view: 2, purchase_start: 1, purchase_cancel: 1 },
      matched: { first: t, last: t, count: 1 },
    },
  ],
  scanned: 1,
  truncated: false,
  notes: ["Key-event counts ..."],
};

const ACTIVITY: InstallActivity = {
  appId: "app_1",
  installId: I1,
  order: "first",
  attribution: null,
  purchase: "none",
  customerId: null,
  activity: {
    source: "events",
    lastEventAt: t + 5000,
    truncated: false,
    sessions: [
      {
        sessionId: "s",
        installId: I1,
        startedAt: t,
        endedAt: t + 5000,
        appVersion: "1.2.6",
        environment: "production",
        events: [
          { name: "paywall_view", ts: t, detail: "product hu_lifetime", count: 1 },
          { name: "purchase_start", ts: t + 2000, detail: null, count: 1 },
          { name: "purchase_cancel", ts: t + 5000, detail: null, count: 1 },
        ],
      },
    ],
  },
  notes: [],
};

describe("installs", () => {
  it("lists installs with filters and prints source, variants, purchase and events", async () => {
    const out = capture();
    const { fetch, calls } = mockFetch({ "GET /apps": APPS, "GET /apps/app_1/installs": LIST });
    expect(await run(["installs", "com.example.headsup", "--event", "purchase_start", "--no-purchase", "--source", "apple_ads", "--country", "us", "--variant", "high", "--no-color"], { env: loggedInEnv(), fetch })).toBe(0);
    const q = calls.find((c) => c.url.pathname.endsWith("/installs"))!.url.searchParams;
    expect(Object.fromEntries(q)).toMatchObject({ range: "14d", event: "purchase_start", purchase: "none", source: "apple_ads", country: "US", variant: "high", limit: "50" });
    expect(out.stdout).toContain(I1);
    expect(out.stdout).toContain("Apple Ads · HU Search → heads up game");
    expect(out.stdout).toContain("price:high");
    expect(out.stdout).toContain("paywall 2");
  });

  it("shows one install's first session; rejects a bad id", async () => {
    const out = capture();
    const { fetch, calls } = mockFetch({ "GET /apps": APPS, [`GET /apps/app_1/installs/${I1}/activity`]: ACTIVITY });
    expect(await run(["installs", "com.example.headsup", I1.toUpperCase(), "--no-color"], { env: loggedInEnv(), fetch })).toBe(0);
    expect(calls.at(-1)!.url.searchParams.get("order")).toBeNull();
    expect(out.stdout).toContain("First sessions");
    expect(out.stdout).toMatch(/paywall_view \(product hu_lifetime\)[\s\S]*purchase_start[\s\S]*purchase_cancel/);
    expect(await run(["installs", "com.example.headsup", "nope"], { env: loggedInEnv(), fetch })).not.toBe(0);
  });
});
