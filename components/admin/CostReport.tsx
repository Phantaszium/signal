import { Panel } from "@/components/ui/primitives";
import type { UsageReport } from "@/lib/db/usage-report";

const usd = (n: number) => (n >= 1 ? `$${n.toFixed(2)}` : `$${n.toFixed(4)}`);

/** AI costs for the admin page. Server component; rendered only behind requireAdmin. */
export function CostReport({ report, emails }: { report: UsageReport; emails: Map<string, string> }) {
  if (!report.available) {
    return (
      <Panel title="AI costs">
        <p className="text-[13px] text-ink-muted">{report.reason}</p>
      </Panel>
    );
  }
  const perFinding = (n: number) => (n ? usd(report.monitoringUsd / n) : "n/a");
  return (
    <Panel title={`AI costs, last ${report.days} days`}>
      <p className="text-[12px] text-ink-faint">
        Calculated from the token usage the API reported, at list API rates. Not billing data: credits and invoice
        adjustments are not included.
      </p>
      <div className="mt-3 grid gap-3 text-[13px] sm:grid-cols-4">
        <Stat label="All workflows" value={usd(report.totalUsd)} />
        <Stat label="Monitoring checks" value={usd(report.monitoringUsd)} hint="scheduled, manual, onboarding" />
        <Stat
          label="Monitoring cost per relevant finding"
          value={perFinding(report.relevantFindings)}
          hint={`${report.relevantFindings} at relevance ≥ 40`}
        />
        <Stat
          label="Per highly relevant finding"
          value={perFinding(report.highlyRelevantFindings)}
          hint={`${report.highlyRelevantFindings} at relevance ≥ 75`}
        />
      </div>
      {Object.keys(report.failures).length > 0 && (
        <p className="mt-3 text-[12.5px] text-negative">
          Failed calls:{" "}
          {Object.entries(report.failures)
            .map(([kind, n]) => `${kind} ${n}`)
            .join(", ")}
        </p>
      )}
      {report.escalation && report.escalation.escalated > 0 && <Escalation stats={report.escalation} />}
      {report.lines.length > 0 ? (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-[12px]">
            <thead className="text-ink-faint">
              <tr>
                <th className="py-1 pr-3 font-medium">Workflow / stage</th>
                <th className="py-1 pr-3 font-medium">Model</th>
                <th className="py-1 pr-3 text-right font-medium">Calls</th>
                <th className="py-1 pr-3 text-right font-medium">Errors</th>
                <th className="py-1 pr-3 text-right font-medium">Tokens in / out</th>
                <th className="py-1 text-right font-medium">Cost</th>
              </tr>
            </thead>
            <tbody className="tabular text-ink">
              {report.lines.map((l) => (
                <tr key={`${l.workflow}|${l.stage}|${l.model}`} className="border-t border-line">
                  <td className="py-1.5 pr-3">
                    {l.workflow} / {l.stage}
                  </td>
                  <td className="py-1.5 pr-3 text-ink-muted">{l.model}</td>
                  <td className="py-1.5 pr-3 text-right">{l.calls}</td>
                  <td className="py-1.5 pr-3 text-right">{l.errors || ""}</td>
                  <td className="py-1.5 pr-3 text-right">
                    {l.inputTokens.toLocaleString("en-US")} / {l.outputTokens.toLocaleString("en-US")}
                  </td>
                  <td className="py-1.5 text-right">{usd(l.costUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="mt-3 text-[13px] text-ink-muted">No AI calls recorded in this period.</p>
      )}
      {report.perUser.length > 0 && (
        <p className="mt-3 text-[12px] text-ink-muted">
          Per user:{" "}
          {report.perUser
            .slice(0, 10)
            .map((u) => `${emails.get(u.userId) ?? u.userId.slice(0, 8)} ${usd(u.costUsd)}`)
            .join(" · ")}
        </p>
      )}
    </Panel>
  );
}

/** Second-model screening: its cost against the full assessments it avoided, and its audited misses. */
function Escalation({ stats: s }: { stats: NonNullable<Extract<UsageReport, { available: true }>["escalation"]> }) {
  const net = s.avoidedUsd === null ? null : s.avoidedUsd - s.costUsd;
  return (
    <div className="mt-4">
      <p className="text-[12.5px] font-medium text-ink">Screening escalation (second model)</p>
      <div className="mt-2 grid gap-3 text-[13px] sm:grid-cols-4">
        <Stat label="Escalated" value={String(s.escalated)} hint={`${s.ruledOut} ruled out by the second model`} />
        <Stat label="Escalation cost" value={usd(s.costUsd)} hint={`${s.calls} calls`} />
        <Stat
          label="Assessments avoided"
          value={s.avoidedUsd === null ? "n/a" : usd(s.avoidedUsd)}
          hint={s.assessmentUsd === null ? "no assessment cost measured yet" : `at ${usd(s.assessmentUsd)} each`}
        />
        <Stat
          label="Audit: relevant among ruled out"
          value={s.audited ? `${s.auditedRelevant} of ${s.audited}` : "none yet"}
          hint={s.audited ? `${s.auditedHighlyRelevant} highly relevant` : "a sample is assessed anyway"}
        />
      </div>
      {net !== null && (
        <p className="mt-2 text-[12px] text-ink-muted">
          Net: escalation {net >= 0 ? "saved" : "cost"} {usd(Math.abs(net))} this period, before counting any relevant
          papers it ruled out.
        </p>
      )}
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-xl border border-line px-3 py-2">
      <p className="text-[11px] text-ink-faint">{label}</p>
      <p className="tabular text-[16px] font-semibold text-ink">{value}</p>
      {hint && <p className="text-[10.5px] text-ink-faint">{hint}</p>}
    </div>
  );
}
