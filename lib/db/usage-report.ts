import "server-only";

import { isSchemaMissing } from "@/lib/db/evaluations";
import { db } from "@/lib/supabase/admin";

/**
 * AI unit economics for the admin page, from ai_usage.
 *
 * Costs are CALCULATED from the token usage the API reported for each call,
 * at list API rates (lib/monitoring/cost.ts). They are not billing data:
 * credits, discounts and invoice adjustments are not reflected.
 *
 * Cost per finding compares like with like: the cost of monitoring workflows
 * (scheduled, manual and onboarding checks) against findings from those same
 * runs (assessments with a run id), over the same period. Both are dated by
 * completion: usage is recorded when a call or batch result returns, and an
 * assessment's evaluated_at is set at the same moment. Papers explained on
 * request ("explain" workflow, no run id) are excluded from both sides.
 *
 * Only the admin page (requireAdmin) imports this module, and the tables have
 * row level security with no policies, so usage data is never readable with
 * the public key.
 */

const MONITORING_WORKFLOWS = ["monitoring", "onboarding"];

export interface UsageLine {
  workflow: string;
  stage: string;
  model: string;
  calls: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export type UsageReport =
  | { available: false; days: number; reason: string }
  | {
      available: true;
      days: number;
      totalUsd: number;
      lines: UsageLine[];
      failures: Record<string, number>;
      perUser: { userId: string; costUsd: number }[];
      monitoringUsd: number;
      /** Monitoring-run assessments completed in the period, relevance ≥ 40 and ≥ 75. */
      relevantFindings: number;
      highlyRelevantFindings: number;
      screen: ScreenStats | null;
    };

/**
 * What the cheap screen rules out in monitoring runs, and how often it is
 * wrong, estimated from the audit sample of rejections that is assessed
 * regardless (lib/ai/triage.ts inScreenAudit). When second-model escalation
 * is on (SIGNAL_ESCALATION=on), its cost and the assessments it avoided are
 * shown separately.
 */
export interface ScreenStats {
  /** Records ruled out by the screen in the period, including audited ones. */
  ruledOut: number;
  /** Audit: ruled out, assessed anyway, assessment finished. */
  audited: number;
  auditedRelevant: number;
  auditedHighlyRelevant: number;
  /** Measured average cost of one full assessment in monitoring runs, or null without data. */
  assessmentUsd: number | null;
  /** Escalation, when it ran in the period (null otherwise). */
  escalation: {
    costUsd: number;
    calls: number;
    /** Ruled out by the second model, including audited ones. */
    ruledOut: number;
    /** Its non-audited rejections times the average assessment cost. */
    avoidedUsd: number | null;
    audited: number;
    auditedRelevant: number;
  } | null;
}

interface Row {
  workflow: string;
  stage: string;
  model: string;
  status: string;
  error_kind: string | null;
  user_id: string | null;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number | string;
}

async function findings(since: string, minRelevance: number): Promise<number> {
  const { count, error } = await db()
    .from("evaluations")
    .select("*", { count: "exact", head: true })
    .eq("status", "done")
    .not("run_id", "is", null)
    .gte("evaluated_at", since)
    .gte("relevance", minRelevance);
  if (error) throw error;
  return count ?? 0;
}

interface RejectedRow {
  status: string;
  relevance: number | null;
  triage: { escalated?: boolean; audit?: boolean } | null;
}

/** Screen rejections from monitoring runs created in the period; null if unavailable. */
async function screenStats(since: string, rows: Row[]): Promise<ScreenStats | null> {
  const rejected: RejectedRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db()
      .from("evaluations")
      .select("status, relevance, triage")
      .not("run_id", "is", null)
      .gte("created_at", since)
      .eq("triage->>decision", "not_relevant")
      .order("user_id", { ascending: true })
      .order("publication_id", { ascending: true })
      .range(from, from + 999);
    if (error) {
      if (isSchemaMissing(error)) return null;
      throw error;
    }
    rejected.push(...((data ?? []) as RejectedRow[]));
    if (!data || data.length < 1000) break;
  }
  const monitoring = rows.filter((r) => MONITORING_WORKFLOWS.includes(r.workflow));
  const escalationCalls = monitoring.filter((r) => r.stage === "escalation");
  const assessments = monitoring.filter((r) => r.stage === "assessment" && r.status === "ok");
  const assessmentUsd = assessments.length
    ? assessments.reduce((n, r) => n + (Number(r.cost_usd) || 0), 0) / assessments.length
    : null;
  const audited = (list: RejectedRow[]) => list.filter((r) => r.triage?.audit && r.status === "done");
  const relevant = (list: RejectedRow[], min: number) => list.filter((r) => (r.relevance ?? 0) >= min).length;
  const byEscalation = rejected.filter((r) => r.triage?.escalated);
  const all = audited(rejected);
  const esc = audited(byEscalation);
  return {
    ruledOut: rejected.length,
    audited: all.length,
    auditedRelevant: relevant(all, 40),
    auditedHighlyRelevant: relevant(all, 75),
    assessmentUsd,
    escalation: escalationCalls.length
      ? {
          costUsd: escalationCalls.reduce((n, r) => n + (Number(r.cost_usd) || 0), 0),
          calls: escalationCalls.length,
          ruledOut: byEscalation.length,
          avoidedUsd: assessmentUsd === null ? null : byEscalation.filter((r) => !r.triage?.audit).length * assessmentUsd,
          audited: esc.length,
          auditedRelevant: relevant(esc, 40),
        }
      : null,
  };
}

/** Never throws: a missing migration or a query error is reported, not raised. */
export async function usageReport(days = 7): Promise<UsageReport> {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  try {
    const rows: Row[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await db()
        .from("ai_usage")
        .select("workflow, stage, model, status, error_kind, user_id, input_tokens, output_tokens, cost_usd")
        .gte("created_at", since)
        .neq("stage", "admin_alert")
        // In-flight spending reservations are estimates, not usage.
        .neq("status", "reserved")
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (error) {
        if (isSchemaMissing(error)) return { available: false, days, reason: "Run migration 0006 to start recording AI usage." };
        throw error;
      }
      rows.push(...((data ?? []) as Row[]));
      if (!data || data.length < 1000) break;
    }

    const lines = new Map<string, UsageLine>();
    const failures: Record<string, number> = {};
    const perUser = new Map<string, number>();
    let totalUsd = 0;
    let monitoringUsd = 0;
    for (const r of rows) {
      const cost = Number(r.cost_usd) || 0;
      totalUsd += cost;
      if (MONITORING_WORKFLOWS.includes(r.workflow)) monitoringUsd += cost;
      const key = `${r.workflow}|${r.stage}|${r.model}`;
      const line = lines.get(key) ?? {
        workflow: r.workflow,
        stage: r.stage,
        model: r.model,
        calls: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      };
      line.calls += 1;
      if (r.status !== "ok") {
        line.errors += 1;
        const kind = r.error_kind ?? "unknown";
        failures[kind] = (failures[kind] ?? 0) + 1;
      }
      line.inputTokens += r.input_tokens;
      line.outputTokens += r.output_tokens;
      line.costUsd += cost;
      lines.set(key, line);
      if (r.user_id) perUser.set(r.user_id, (perUser.get(r.user_id) ?? 0) + cost);
    }

    const [relevantFindings, highlyRelevantFindings, screen] = await Promise.all([
      findings(since, 40),
      findings(since, 75),
      screenStats(since, rows),
    ]);
    return {
      available: true,
      days,
      totalUsd,
      lines: [...lines.values()].sort((a, b) => b.costUsd - a.costUsd),
      failures,
      perUser: [...perUser.entries()].map(([userId, costUsd]) => ({ userId, costUsd })).sort((a, b) => b.costUsd - a.costUsd),
      monitoringUsd,
      relevantFindings,
      highlyRelevantFindings,
      screen,
    };
  } catch (error) {
    console.error("[paperpuffin:usage-report] failed", error);
    return { available: false, days, reason: "The usage report could not be loaded. Details are in the server logs." };
  }
}
