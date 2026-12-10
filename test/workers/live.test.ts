import { env, fetchMock } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resetEventsState } from "../../worker/lib/events";
import { resetWaeCache } from "../../worker/lib/wae";
import { call, ownerClient } from "./helpers";

const dbExec = (sql: string, params: (string | number)[] = []) => env.DATABASE.get(env.DATABASE.idFromName("main")).exec([{ sql, params, mode: "run" }], false);
const CF = "https://api.cloudflare.com";
const SQL_PATH = `/client/v4/accounts/${env.CF_ACCOUNT_ID}/analytics_engine/sql`;
const DEVICE = "e0000000-0000-4000-8000-000000000009";

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});
beforeEach(() => {
  resetEventsState();
  resetWaeCache();
});
afterEach(() => fetchMock.assertNoPendingInterceptors());

const aeTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

describe("GET /live", () => {
  it("counts production installs of the last 30 minutes per app, minute and country; flags silent apps; caches a minute", async () => {
    const owner = await ownerClient();
    const mk = async (name: string, bundleId: string) => (await call(owner, "/api/v1/apps", { body: { name, bundleId } })).json.id as string;
    const busy = await mk("Live busy", "com.example.livebusy");
    const quiet = await mk("Live quiet", "com.example.livequiet");
    const never = await mk("Live never", "com.example.livenever");
    await call(owner, `/api/v1/apps/${busy}/test-devices`, { method: "PUT", body: { installIds: [DEVICE] } });
    const t = Date.now();
    await dbExec("INSERT INTO settings (key, value) VALUES (?, ?), (?, ?)", [`events_last:${busy}`, String(t - 60_000), `events_last:${quiet}`, String(t - 3 * 86_400_000)]);

    const sqls: string[] = [];
    fetchMock
      .get(CF)
      .intercept({ path: SQL_PATH, method: "POST" })
      .reply((opts) => {
        const q = String(opts.body);
        sqls.push(q);
        const from = Number(/toDateTime\((\d+)\)/.exec(q)![1]) * 1000;
        const data = q.includes("GROUP BY app")
          ? [{ app: busy, users: 7, si: 1 }]
          : q.includes("GROUP BY minute")
            ? [
                { minute: aeTime(from + 28 * 60_000), users: 3 },
                { minute: aeTime(from + 29 * 60_000), users: 5 },
              ]
            : [
                { country: "tr", users: 4 },
                { country: "US", users: 3 },
                { country: "", users: 0 },
              ];
        return { statusCode: 200, data: JSON.stringify({ meta: [], data, rows: data.length }) };
      })
      .times(3);

    const path = `/api/v1/live?apps=${busy},${quiet},${never}`;
    const res = await call(owner, path);
    expect(res.status).toBe(200);
    const live = res.json;
    expect(live).toMatchObject({ configured: true, windowMinutes: 30, total: 7, sampled: false });
    expect(live.apps).toEqual([{ appId: busy, name: "Live busy", iconUrl: null, users: 7 }]);
    expect(live.countries).toEqual([
      { country: "TR", users: 4 },
      { country: "US", users: 3 },
    ]);
    expect(live.minutes).toHaveLength(30);
    expect(live.minutes.slice(-2).map((m: { users: number }) => m.users)).toEqual([3, 5]);
    expect(live.minutes[1].at - live.minutes[0].at).toBe(60_000);
    expect(live.silentApps.map((s: { name: string }) => s.name)).toEqual(["Live never"]);
    // Only the app with recent events is queried (the quiet one sent nothing since the window), production only, test device out.
    expect(sqls).toHaveLength(3);
    for (const q of sqls) {
      expect(q).toContain(`index1 IN ('${busy}')`);
      expect(q).toContain("(blob18 = 'production' OR double3 < 2)");
      expect(q).toContain(`blob2 NOT IN ('${DEVICE}')`);
    }
    // Cached for the minute: no new query (assertNoPendingInterceptors would also fail on an extra call).
    const again = await call(owner, path);
    expect(again.json.total).toBe(7);
    expect(sqls).toHaveLength(3);
  });

  it("needs read access", async () => {
    expect((await call(null, "/api/v1/live")).status).toBe(401);
  });
});
