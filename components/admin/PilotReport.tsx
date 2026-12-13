import { CohortSelect } from "@/components/admin/CohortSelect";
import { Panel, formatDate } from "@/components/ui/primitives";
import type { PilotReport as Report } from "@/lib/db/pilot-report";

const week = (v: boolean | null) => (v === null ? "–" : v ? "yes" : "no");
const n = (counts: Record<string, number>, key: string) => counts[key] ?? 0;

/**
 * What pilot students actually did: return visits, retention in weeks two
 * and three, and which parts of the product they used. Server component,
 * rendered only behind requireAdmin.
 */
export function PilotReport({ report }: { report: Report }) {
  if (!report.available) {
    return (
      <Panel title="Pilot activity">
        <p className="text-[13px] text-ink-muted">{report.reason}</p>
      </Panel>
    );
  }
  return (
    <Panel title="Pilot activity (last 60 days)">
      <p className="text-[12px] text-ink-faint">
        From first-party events: visits are counted once per day. Week 2 / week 3: returned during days 7–13 / 14–20 after
        signing up (– if that week has not happened yet). Useful / not: feedback on recommended papers.
      </p>
      {report.rows.length === 0 ? (
        <p className="mt-3 text-[13px] text-ink-muted">No approved accounts yet.</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[760px] text-left text-[12px]">
            <thead className="text-ink-faint">
              <tr>
                <th className="py-1 pr-3 font-medium">Account</th>
                <th className="py-1 pr-3 font-medium">Cohort</th>
                <th className="py-1 pr-3 text-right font-medium">Days active 7 / 21</th>
                <th className="py-1 pr-3 font-medium">Wk 2 / 3</th>
                <th className="py-1 pr-3 text-right font-medium">Opened</th>
                <th className="py-1 pr-3 text-right font-medium">Guides</th>
                <th className="py-1 pr-3 text-right font-medium">Searches</th>
                <th className="py-1 pr-3 text-right font-medium">Useful / not</th>
                <th className="py-1 text-right font-medium">Briefings</th>
              </tr>
            </thead>
            <tbody className="tabular text-ink">
              {report.rows.map((r) => (
                <tr key={r.userId} className="border-t border-line align-middle">
                  <td className="py-1.5 pr-3">
                    <span className="block">{r.email}</span>
                    <span className="text-[11px] text-ink-faint">
                      joined {formatDate(r.createdAt)}
                      {r.lastVisit ? ` · last visit ${formatDate(r.lastVisit)}` : ""}
                    </span>
                  </td>
                  <td className="py-1.5 pr-3">
                    <CohortSelect userId={r.userId} cohort={r.cohort} />
                  </td>
                  <td className="py-1.5 pr-3 text-right">
                    {r.activeDays7} / {r.activeDays21}
                  </td>
                  <td className="py-1.5 pr-3">
                    {week(r.week2)} / {week(r.week3)}
                  </td>
                  <td className="py-1.5 pr-3 text-right">{n(r.counts, "paper_opened")}</td>
                  <td className="py-1.5 pr-3 text-right">{n(r.counts, "guide_requested")}</td>
                  <td className="py-1.5 pr-3 text-right">{n(r.counts, "search")}</td>
                  <td className="py-1.5 pr-3 text-right">
                    {r.useful} / {r.notUseful}
                  </td>
                  <td className="py-1.5 text-right">{n(r.counts, "briefing_sent")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
