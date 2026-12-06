import { useMemo } from "react";
import { Card, CardHeader, ErrorState, Skeleton, Table, td, th } from "./ui/Misc";
import { api } from "../lib/api";
import { cn, fullNumber, percent } from "../lib/format";
import { useFetch } from "../lib/useFetch";

const MAX_DAYS = 92;

/** "HTTP 404 3, token expired 1" (most first). */
const reasons = (e: Record<string, number>) =>
  Object.entries(e)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");

/**
 * RevflareKit attribution health of one app (GET /apps/:id/attribution/health): per day and country, installs that
 * reported, those that sent a token, Apple's answer (Apple Ads / organic), pending, failed and why. Compare Apple Ads
 * with Apple's tap installs to see how many ad installs Revflare could not attribute.
 */
export function AttributionHealthCard({ appId, from, to }: { appId: string | null; from: string; to: string }) {
  // The endpoint takes at most 92 days: longer ranges show their last 92.
  const start = useMemo(() => {
    const min = new Date(Date.parse(`${to}T00:00:00Z`) - (MAX_DAYS - 1) * 86_400_000).toISOString().slice(0, 10);
    return from < min ? min : from;
  }, [from, to]);
  const r = useFetch(appId ? `attribution-health:${appId}:${start}:${to}` : null, () => api.attributionHealth(appId!, start, to), { tags: ["metrics"] });
  const d = r.data;
  return (
    <Card className="mt-5 overflow-hidden">
      <CardHeader
        title="Attribution health"
        description={
          appId
            ? `Installs by first report day (UTC) and country${start !== from ? ` (last ${MAX_DAYS} days)` : ""}: token sent, Apple's answer, pending and failed. Organic = Apple said the install did not come from an ad.`
            : "Select one app in the filter to see, per day and country, how many installs sent a token and what Apple answered."
        }
      />
      {!appId ? null : r.error ? (
        <ErrorState error={r.error} onRetry={r.refetch} className="mx-5 mb-5" />
      ) : !d ? (
        <div className="space-y-2 px-5 pb-5">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-8" />
          ))}
        </div>
      ) : d.rows.length === 0 ? (
        <p className="px-5 pb-8 text-center text-sm text-zinc-500">No installs reported in this range.</p>
      ) : (
        <Table>
          <thead className="border-y border-zinc-100 bg-zinc-50/60 dark:border-zinc-800 dark:bg-zinc-800/30">
            <tr>
              <th className={th}>Day</th>
              <th className={th}>Country</th>
              <th className={cn(th, "text-right")}>Installs</th>
              <th className={cn(th, "text-right")}>Token sent</th>
              <th className={cn(th, "text-right")}>Apple Ads</th>
              <th className={cn(th, "text-right")}>Organic</th>
              <th className={cn(th, "text-right")}>Pending</th>
              <th className={cn(th, "text-right")}>Failed</th>
              <th className={th}>Errors</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
            {[...d.rows].reverse().map((x) => (
              <tr key={`${x.date}|${x.country}`}>
                <td className={cn(td, "tabular-nums")}>{x.date}</td>
                <td className={td}>{x.country === "??" ? "Unknown" : x.country}</td>
                <td className={cn(td, "text-right tabular-nums")}>{fullNumber(x.installs)}</td>
                <td className={cn(td, "text-right tabular-nums", x.tokenSent < x.installs && "text-amber-600")}>{fullNumber(x.tokenSent)}</td>
                <td className={cn(td, "text-right tabular-nums")}>{fullNumber(x.attributed)}</td>
                <td className={cn(td, "text-right tabular-nums")}>{fullNumber(x.notAttributed)}</td>
                <td className={cn(td, "text-right tabular-nums")}>{fullNumber(x.pending)}</td>
                <td className={cn(td, "text-right tabular-nums", x.failed > 0 && "text-red-600")}>
                  {fullNumber(x.failed)}
                  {x.noToken > 0 && <span className="text-zinc-500"> ({fullNumber(x.noToken)} no token)</span>}
                </td>
                <td className={cn(td, "text-xs text-zinc-500")}>{reasons(x.errors)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t border-zinc-200 bg-zinc-50/60 font-semibold dark:border-zinc-700 dark:bg-zinc-800/30">
            <tr>
              <td className={td} colSpan={2}>
                Total
              </td>
              <td className={cn(td, "text-right tabular-nums")}>{fullNumber(d.totals.installs)}</td>
              <td className={cn(td, "text-right tabular-nums")}>{fullNumber(d.totals.tokenSent)}</td>
              <td className={cn(td, "text-right tabular-nums")}>
                {fullNumber(d.totals.attributed)}
                {d.totals.installs > 0 && <span className="font-normal text-zinc-500"> ({percent(d.totals.attributed / d.totals.installs)})</span>}
              </td>
              <td className={cn(td, "text-right tabular-nums")}>{fullNumber(d.totals.notAttributed)}</td>
              <td className={cn(td, "text-right tabular-nums")}>{fullNumber(d.totals.pending)}</td>
              <td className={cn(td, "text-right tabular-nums")}>{fullNumber(d.totals.failed)}</td>
              <td className={cn(td, "text-xs font-normal text-zinc-500")}>{reasons(d.totals.errors)}</td>
            </tr>
          </tfoot>
        </Table>
      )}
    </Card>
  );
}
