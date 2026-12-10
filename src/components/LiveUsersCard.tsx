import { Link } from "react-router";
import type { LiveUsers } from "@shared/types";
import { api } from "../lib/api";
import { ago, cn, countryLabel, fullNumber } from "../lib/format";
import { useFetch } from "../lib/useFetch";
import { AppIcon } from "./Logo";
import { Card, CardHeader, Skeleton } from "./ui/Misc";

/** Live users (GET /live): installs with a RevflareKit event in the last 30 minutes; refreshes every minute. */
export function useLiveUsers(apps: string[] | undefined) {
  const key = apps?.join(",") ?? "";
  return useFetch(`live:${key}`, () => api.live({ apps: apps?.length ? apps : undefined }), { refreshMs: 60_000 });
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

export function LiveDot({ on = true }: { on?: boolean }) {
  return (
    <span className="relative flex size-2">
      {on && <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60 motion-reduce:hidden" />}
      <span className={cn("relative inline-flex size-2 rounded-full", on ? "bg-emerald-500" : "bg-zinc-400")} />
    </span>
  );
}

function MinuteBars({ d }: { d: LiveUsers }) {
  const max = Math.max(1, ...d.minutes.map((m) => m.users));
  return (
    <div>
      <div className="flex h-20 items-end gap-[3px]" role="img" aria-label={`Users per minute over the last ${d.windowMinutes} minutes`}>
        {d.minutes.map((m) => (
          <div key={m.at} className="group relative flex h-full flex-1 items-end" title={`${hhmm(m.at)} · ${fullNumber(m.users)} ${m.users === 1 ? "user" : "users"}`}>
            <div className={cn("w-full rounded-t-[2px]", m.users ? "bg-brand-500 group-hover:bg-brand-600 dark:bg-brand-400" : "bg-zinc-200 dark:bg-zinc-800")} style={{ height: m.users ? `${Math.max(6, (m.users / max) * 100)}%` : "3px" }} />
          </div>
        ))}
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-zinc-400 tabular-nums">
        <span>{d.minutes.length ? hhmm(d.minutes[0].at) : ""}</span>
        <span>{d.minutes.length ? hhmm(d.minutes[d.minutes.length - 1].at) : ""}</span>
      </div>
    </div>
  );
}

function Rows({ title, rows, total }: { title: string; rows: { key: string; label: React.ReactNode; users: number; to?: string }[]; total: number }) {
  return (
    <div className="min-w-0">
      <p className="mb-1.5 text-xs font-medium text-zinc-500 dark:text-zinc-400">{title}</p>
      {rows.length === 0 ? (
        <p className="text-sm text-zinc-500">No one right now.</p>
      ) : (
        <ul className="space-y-1">
          {rows.map((r) => {
            const inner = (
              <>
                <span className="relative z-10 flex min-w-0 flex-1 items-center gap-2 truncate text-sm">{r.label}</span>
                <span className="relative z-10 text-sm font-semibold tabular-nums">{fullNumber(r.users)}</span>
                <span className="absolute inset-y-0 left-0 rounded bg-brand-50 dark:bg-brand-950/40" style={{ width: `${total ? (r.users / total) * 100 : 0}%` }} />
              </>
            );
            return (
              <li key={r.key}>
                {r.to ? (
                  <Link to={r.to} className="relative flex items-center gap-2 overflow-hidden rounded px-2 py-1 hover:bg-zinc-50 dark:hover:bg-zinc-800/50">
                    {inner}
                  </Link>
                ) : (
                  <div className="relative flex items-center gap-2 overflow-hidden rounded px-2 py-1">{inner}</div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function LiveUsersCard({ apps, now }: { apps: string[] | undefined; now: number }) {
  const live = useLiveUsers(apps);
  const d = live.data;
  if (d && !d.configured) return null;
  const single = (apps?.length ?? 0) === 1;
  return (
    <Card className="mt-5">
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            <LiveDot on={!!d?.total} /> Live users
          </span>
        }
        description={d ? <>Last {d.windowMinutes} minutes · production · updated {ago(d.asOf, now)}{d.sampled ? " · sampled estimate" : ""}</> : "Last 30 minutes"}
        action={
          <span className="text-xs text-zinc-400" title="Installs that sent any RevflareKit event. Analytics Engine shows events about a minute late; apps count only while they send events.">
            Trails by 2–3 min
          </span>
        }
      />
      {live.error && !d ? (
        <p className="px-5 pb-5 text-sm text-zinc-500">Live users could not be loaded: {live.error.message}</p>
      ) : !d ? (
        <div className="grid gap-6 px-5 pb-5 md:grid-cols-3">
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
        </div>
      ) : (
        <div className="grid gap-6 px-5 pb-5 md:grid-cols-3">
          <div>
            <p className="text-3xl font-semibold tracking-tight tabular-nums">{fullNumber(d.total)}</p>
            <p className="mb-3 text-xs text-zinc-500 dark:text-zinc-400">
              {d.total === 1 ? "user" : "users"} · {fullNumber(d.minutes.at(-1)?.users ?? 0)} in the latest minute
            </p>
            <MinuteBars d={d} />
          </div>
          {!single && (
            <Rows
              title="Top apps"
              total={d.total}
              rows={d.apps.slice(0, 5).map((a) => ({ key: a.appId, users: a.users, to: `/apps/${a.appId}`, label: <><AppIcon name={a.name} url={a.iconUrl} size={20} /><span className="truncate">{a.name}</span></> }))}
            />
          )}
          <Rows title="Top countries" total={d.total} rows={d.countries.slice(0, single ? 8 : 5).map((x) => ({ key: x.country || "unknown", users: x.users, label: <span className="truncate">{countryLabel(x.country) === "—" ? "Unknown" : countryLabel(x.country)}</span> }))} />
        </div>
      )}
      {d && d.silentApps.length > 0 && (
        <div className="border-t border-zinc-100 px-5 py-3 text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
          <span className="font-medium text-amber-600 dark:text-amber-400">Not counted</span> (no RevflareKit events{d.silentApps.some((a) => a.lastEventAt) ? " for 7 days" : ""}):{" "}
          {d.silentApps.map((a, i) => (
            <span key={a.appId}>
              {i > 0 && ", "}
              <Link to={`/apps/${a.appId}`} className="hover:underline" title={a.lastEventAt ? `Last event ${ago(a.lastEventAt, now)}` : "No events yet"}>
                {a.name}
              </Link>
            </span>
          ))}
        </div>
      )}
    </Card>
  );
}
