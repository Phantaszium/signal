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
      escalation: EscalationStats | null;
    };

/**
 * What the second screening model (escalation) costs and what it saves, for
 * monitoring runs in the period. It only changes the outcome when it rules a
 * record out: the cheap model's "uncertain" would have passed it anyway. So
 * its benefit is the full assessments it avoided, and its risk is relevant
 * papers among those it ruled out, estimated from the audit sample that is
 * assessed regardless (lib/ai/triage.ts inEscalationAudit).
 */
export interface EscalationStats {
  /** Calculated cost of escalation calls (monitoring workflows). */
  costUsd: number;
  calls: number;
  /** Records the cheap model was unsure about (or failed on), sent to the second model. */
  escalated: number;
  /** Of those, ruled out by the second model, including audited ones. */
  ruledOut: number;
  /** Measured average cost of one full assessment in monitoring runs, or null without data. */
  assessmentUsd: number | null;
  /** ruledOut minus audited, times the average assessment cost. */
  avoidedUsd: number | null;
  /** Audit: ruled out on escalation, assessed anyway. */
  audited: number;
  auditedRelevant: number;
  auditedHighlyRelevant: number;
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

interface EscalatedRow {
  status: string;
  relevance: number | null;
  triage: { decision?: string; audit?: boolean } | null;
}

/** Escalated records from monitoring runs created in the period; null if unavailable. */
async function escalationStats(since: string, rows: Row[]): Promise<EscalationStats | null> {
  const escalatedRows: EscalatedRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db()
      .from("evaluations")
      .select("status, relevance, triage")
      .not("run_id", "is", null)
      .gte("created_at", since)
      .eq("triage->>escalated", "true")
      .order("user_id", { ascending: true })
      .order("publication_id", { ascending: true })
      .range(from, from + 999);
    if (error) {
      if (isSchemaMissing(error)) return null;
      throw error;
    }
    escalatedRows.push(...((data ?? []) as EscalatedRow[]));
    if (!data || data.length < 1000) break;
  }
  const monitoring = rows.filter((r) => MONITORING_WORKFLOWS.includes(r.workflow));
  const escalationCalls = monitoring.filter((r) => r.stage === "escalation");
  const assessments = monitoring.filter((r) => r.stage === "assessment" && r.status === "ok");
  const assessmentUsd = assessments.length
    ? assessments.reduce((n, r) => n + (Number(r.cost_usd) || 0), 0) / assessments.length
    : null;
  const ruledOut = escalatedRows.filter((r) => r.triage?.decision === "not_relevant");
  const audited = ruledOut.filter((r) => r.triage?.audit && r.status === "done");
  return {
    costUsd: escalationCalls.reduce((n, r) => n + (Number(r.cost_usd) || 0), 0),
    calls: escalationCalls.length,
    escalated: escalatedRows.length,
    ruledOut: ruledOut.length,
    assessmentUsd,
    avoidedUsd: assessmentUsd === null ? null : (ruledOut.length - ruledOut.filter((r) => r.triage?.audit).length) * assessmentUsd,
    audited: audited.length,
    auditedRelevant: audited.filter((r) => (r.relevance ?? 0) >= 40).length,
    auditedHighlyRelevant: audited.filter((r) => (r.relevance ?? 0) >= 75).length,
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

    const [relevantFindings, highlyRelevantFindings, escalation] = await Promise.all([
      findings(since, 40),
      findings(since, 75),
      escalationStats(since, rows),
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
      escalation,
    };
  } catch (error) {
    console.error("[paperpuffin:usage-report] failed", error);
    return { available: false, days, reason: "The usage report could not be loaded. Details are in the server logs." };
  }
}
