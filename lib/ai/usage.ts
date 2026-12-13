import "server-only";

import Anthropic from "@anthropic-ai/sdk";
import { isSchemaMissing } from "@/lib/db/evaluations";
import { attemptsOf, costUsd, type TokenUsage } from "@/lib/monitoring/cost";
import { db } from "@/lib/supabase/admin";

/**
 * AI call accounting and failure classification.
 *
 * Every AI call is recorded in ai_usage with its stage, model, tokens and
 * cost, or with the kind of error it hit. Two things depend on this:
 *   - unit economics measured, not assumed (cost per stage, user, finding);
 *   - spending limits, checked before work is sent to the API;
 * and failures are classified so "out of credit" or "rate limited" is never
 * reported to a student as "nothing relevant was published".
 */

export { AI_FAILURE_COPY, BLOCKING_KINDS, type AiErrorKind } from "@/lib/ai/failures";
import type { AiErrorKind } from "@/lib/ai/failures";

export function classifyAiError(error: unknown): AiErrorKind {
  if (error instanceof Anthropic.APIConnectionError) return "network";
  if (error instanceof Anthropic.APIError) {
    // Billing errors arrive as a 400 invalid_request_error; the message is the
    // only thing that tells them apart from a malformed request.
    if (/credit balance|billing|purchase credits/i.test(error.message)) return "no_credit";
    if (error.status === 401 || error.status === 403) return "auth";
    if (error.status === 429) return "rate_limited";
    if (error.status === 529 || (error.status ?? 0) >= 500) return "overloaded";
    if (error.status === 400 || error.status === 404 || error.status === 413) return "invalid_request";
    return "network";
  }
  const kind = aiFailureKind(error);
  if (kind) return kind;
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[paperpuffin:ai-failure] unexpected error treated as transient: ${message.slice(0, 300)}`);
  return "network";
}

/**
 * The failure kind when an error came from the AI service or its
 * configuration, or null for anything else (our own bugs). The SDK throws a
 * plain Error, before sending anything, when no API key is set: that is a
 * configuration failure, classified as auth so runs stop instead of failing
 * open on every record.
 */
export function aiFailureKind(error: unknown): AiErrorKind | null {
  if (error instanceof Anthropic.APIError || error instanceof Anthropic.APIConnectionError) return classifyAiError(error);
  const message = error instanceof Error ? error.message : String(error);
  if (/could not resolve authentication method|api[_ ]?key/i.test(message)) return "auth";
  return null;
}

export interface CallMeta {
  workflow: "monitoring" | "onboarding" | "explain" | "guide" | "strategy" | "terms" | "assistant" | "benchmark" | "system";
  stage: "triage" | "escalation" | "assessment" | "generation" | "admin_alert";
  userId?: string | null;
  topicId?: string | null;
  runId?: string | null;
  publicationId?: string | null;
}

export interface UsageRow extends CallMeta {
  model: string;
  usage?: TokenUsage;
  ok: boolean;
  errorKind?: AiErrorKind;
  latencyMs?: number;
}

/**
 * Usage rows for one response: a "declined" row for each model that refused
 * before a fallback model answered, then the answering model's row.
 */
export function responseUsageRows(
  meta: CallMeta,
  message: Parameters<typeof attemptsOf>[0],
  requested: string,
  final: { ok: boolean; errorKind?: AiErrorKind; latencyMs?: number },
): UsageRow[] {
  return attemptsOf(message, requested).map((a) =>
    a.declined
      ? { ...meta, model: a.model, usage: a.usage, ok: false, errorKind: "declined" as const }
      : { ...meta, model: a.model, usage: a.usage, ...final },
  );
}

const warn = (e: unknown) => console.warn(`[paperpuffin:ai-usage] ${e instanceof Error ? e.message : JSON.stringify(e)}`);

/** Record calls. Never throws: accounting must not break the work it measures. */
export async function recordUsage(rows: UsageRow[]): Promise<void> {
  if (!rows.length) return;
  const payload = rows.map((r) => ({
    user_id: r.userId ?? null,
    topic_id: r.topicId ?? null,
    run_id: r.runId ?? null,
    publication_id: r.publicationId ?? null,
    workflow: r.workflow,
    stage: r.stage,
    model: r.model,
    batch: Boolean(r.usage?.batch),
    input_tokens: r.usage?.input ?? 0,
    output_tokens: r.usage?.output ?? 0,
    cache_read_tokens: r.usage?.cacheRead ?? 0,
    cache_write_tokens: r.usage?.cacheWrite ?? 0,
    cost_usd: r.usage ? Number(costUsd(r.usage, r.model).toFixed(6)) : 0,
    status: r.ok ? "ok" : "error",
    error_kind: r.errorKind ?? null,
    latency_ms: r.latencyMs ?? null,
  }));
  if (!rows.every((r) => r.ok)) {
    for (const r of rows.filter((x) => !x.ok)) {
      console.warn(`[paperpuffin:ai-failure] ${JSON.stringify({ kind: r.errorKind, workflow: r.workflow, stage: r.stage, model: r.model, user: r.userId, run: r.runId })}`);
    }
  }
  try {
    for (let i = 0; i < payload.length; i += 500) {
      const { error } = await db().from("ai_usage").insert(payload.slice(i, i + 500));
      if (error) throw error;
    }
  } catch (error) {
    if (!isSchemaMissing(error as { code?: string })) warn(error);
  }
}

// ------------------------------------------------------------- budgets

/**
 * Daily spending limits in US dollars, across everyone and per user.
 * Checked before sending work; on the limit, work waits for the next day
 * and the run says so. Set with SIGNAL_DAILY_AI_BUDGET_USD and
 * SIGNAL_USER_DAILY_AI_BUDGET_USD.
 */
export const BUDGET = {
  dailyUsd: Number(process.env.SIGNAL_DAILY_AI_BUDGET_USD) || 10,
  userDailyUsd: Number(process.env.SIGNAL_USER_DAILY_AI_BUDGET_USD) || 2,
};

/**
 * A direct call's reservation stops counting after this, in case the process
 * died before releasing it. Batch reservations last until the batch is
 * collected (or 24 hours), because the money is committed until then.
 */
const RESERVATION_TTL_MS = 15 * 60_000;

/**
 * Spend since `since`, overall or for one user, calculated from recorded
 * token usage at list API rates (not billing data), plus the estimates of
 * work in flight (reservations). 0 before migration 0006.
 */
export async function spentSince(since: Date, userId?: string): Promise<number> {
  let total = 0;
  const staleBefore = Date.now() - RESERVATION_TTL_MS;
  try {
    for (let from = 0; ; from += 1000) {
      let q = db()
        .from("ai_usage")
        .select("cost_usd, status, batch, created_at")
        .gte("created_at", since.toISOString())
        .order("id", { ascending: true })
        .range(from, from + 999);
      if (userId) q = q.eq("user_id", userId);
      const { data, error } = await q;
      if (error) throw error;
      for (const r of data ?? []) {
        if (r.status === "reserved" && !r.batch && Date.parse(r.created_at) < staleBefore) continue;
        total += Number(r.cost_usd) || 0;
      }
      if (!data || data.length < 1000) return total;
    }
  } catch (error) {
    if (!isSchemaMissing(error as { code?: string })) warn(error);
    return total;
  }
}

export type BudgetCheck = { ok: true } | { ok: false; scope: "global" | "user"; spent: number; limit: number };

/** Whether `estimateUsd` more spend fits today's limits (no reservation; for display and tests). */
export async function checkBudget(estimateUsd: number, userId?: string): Promise<BudgetCheck> {
  const since = new Date(Date.now() - 86_400_000);
  const global = await spentSince(since);
  if (global + estimateUsd > BUDGET.dailyUsd) return { ok: false, scope: "global", spent: global, limit: BUDGET.dailyUsd };
  if (userId) {
    const mine = await spentSince(since, userId);
    if (mine + estimateUsd > BUDGET.userDailyUsd) return { ok: false, scope: "user", spent: mine, limit: BUDGET.userDailyUsd };
  }
  return { ok: true };
}

export type Reservation =
  | { ok: true; release: () => Promise<void> }
  | { ok: false; scope: "global" | "user"; spent: number; limit: number };

/**
 * Reserve `estimateUsd` of today's limits before sending AI work. The
 * estimate is written first and the limits checked afterwards, including
 * every other reservation in flight, so concurrent requests (several people,
 * the sweep's parallel accounts, overlapping server instances) cannot each
 * pass the check and together overspend: near the limit they block instead.
 * Release once the real usage is recorded; a batch reservation (`batch`,
 * with its `runId`) is released when the batch is collected
 * (releaseRunReservations).
 *
 * `userId` is checked against the per-user limit unless `perUser` is false
 * (admins: overall limit only).
 */
export async function reserveBudget(
  estimateUsd: number,
  meta: CallMeta,
  opts: { perUser?: boolean; batch?: boolean } = {},
): Promise<Reservation> {
  const since = new Date(Date.now() - 86_400_000);
  let id: number | null = null;
  try {
    const { data, error } = await db()
      .from("ai_usage")
      .insert({
        user_id: meta.userId ?? null,
        topic_id: meta.topicId ?? null,
        run_id: meta.runId ?? null,
        publication_id: meta.publicationId ?? null,
        workflow: meta.workflow,
        stage: meta.stage,
        model: "reservation",
        batch: Boolean(opts.batch),
        cost_usd: Number(estimateUsd.toFixed(6)),
        status: "reserved",
      })
      .select("id")
      .single();
    if (error) throw error;
    id = data.id as number;
  } catch (error) {
    // Before migration 0006 there is nowhere to reserve: fall back to a plain check.
    if (!isSchemaMissing(error as { code?: string })) warn(error);
  }
  const release = async () => {
    if (id === null) return;
    const { error } = await db().from("ai_usage").delete().eq("id", id).eq("status", "reserved");
    if (error) warn(error);
  };
  // With the reservation written, the totals include it.
  const own = id === null ? estimateUsd : 0;
  const global = await spentSince(since);
  if (global + own > BUDGET.dailyUsd) {
    await release();
    return { ok: false, scope: "global", spent: global - (estimateUsd - own), limit: BUDGET.dailyUsd };
  }
  if (meta.userId && opts.perUser !== false) {
    const mine = await spentSince(since, meta.userId);
    if (mine + own > BUDGET.userDailyUsd) {
      await release();
      return { ok: false, scope: "user", spent: mine - (estimateUsd - own), limit: BUDGET.userDailyUsd };
    }
  }
  return { ok: true, release };
}

/** Release the batch reservations of a run, once its batch is collected or abandoned. */
export async function releaseRunReservations(runId: string): Promise<void> {
  const { error } = await db().from("ai_usage").delete().eq("run_id", runId).eq("status", "reserved");
  if (error && !isSchemaMissing(error)) warn(error);
}

export const SPENDING_LIMIT_MESSAGE =
  "PaperPuffin has reached today's AI spending limit. Try again tomorrow; everything you've saved is still in My Library.";

/**
 * Run AI work a person asks for directly (explanations, study guides, term
 * suggestions, topic strategies) inside the spending limits. Admins are held
 * to the overall limit only, as in monitoring runs. Returns null when the
 * limit is reached; the block is recorded, so the admin cost report shows it.
 */
export async function withinOnDemandBudget<T>(
  meta: Omit<CallMeta, "stage"> & { stage?: CallMeta["stage"] },
  estimateUsd: number,
  isAdmin: boolean,
  work: () => Promise<T>,
): Promise<T | null> {
  const full: CallMeta = { ...meta, stage: meta.stage ?? "generation" };
  const reservation = await reserveBudget(estimateUsd, full, { perUser: !isAdmin });
  if (!reservation.ok) {
    console.warn(`[paperpuffin:budget] ${JSON.stringify({ workflow: meta.workflow, user: meta.userId, scope: reservation.scope, spent: reservation.spent, limit: reservation.limit })}`);
    await recordUsage([{ ...full, model: "none", ok: false, errorKind: "budget_exceeded" }]);
    return null;
  }
  try {
    return await work();
  } finally {
    await reservation.release();
  }
}

/**
 * Average measured cost of one call at a stage over the last week, or the
 * fallback estimate while there is no data. Used for budget checks before a
 * batch, whose cost is only known when it finishes.
 */
export async function averageCost(stage: CallMeta["stage"], batch: boolean, fallback: number): Promise<number> {
  try {
    const { data, error } = await db()
      .from("ai_usage")
      .select("cost_usd")
      .eq("stage", stage)
      .eq("batch", batch)
      .eq("status", "ok")
      .gte("created_at", new Date(Date.now() - 7 * 86_400_000).toISOString())
      .order("id", { ascending: false })
      .limit(500);
    if (error) throw error;
    if (!data || data.length < 10) return fallback;
    return data.reduce((n, r) => n + (Number(r.cost_usd) || 0), 0) / data.length;
  } catch {
    return fallback;
  }
}
