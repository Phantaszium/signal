import "server-only";

import { anthropic, evaluationParams, parseEvaluation, type EvaluationOutcome } from "@/lib/ai/evaluate";
import { classifyAiError, recordUsage, type AiErrorKind, type UsageRow } from "@/lib/ai/usage";
import { usageOf } from "@/lib/monitoring/cost";
import type { MonitoringTopic, Publication, StudentProfile } from "@/lib/types";

export interface BatchRequest {
  /** Must be unique within the batch; used to match results back. */
  customId: string;
  topics: MonitoringTopic[];
  publication: Publication;
  student?: StudentProfile;
}

/**
 * Submit a scheduled run's evaluations as one Message Batch: half the price
 * of individual calls, and no serverless timeout to fit inside. Results
 * usually arrive within an hour; `collectBatch` picks them up.
 */
export async function submitBatch(requests: BatchRequest[]): Promise<string> {
  const batch = await anthropic().messages.batches.create({
    requests: requests.map((r) => ({
      custom_id: r.customId,
      params: evaluationParams(r.topics, r.publication, r.student),
    })),
  });
  return batch.id;
}

export type BatchStatus =
  | { done: false }
  | { done: true; results: Map<string, EvaluationOutcome> };

/** Kind of a batch item error, from its error object. */
function batchErrorKind(error: { type?: string; message?: string } | undefined): AiErrorKind {
  if (!error) return "network";
  if (/credit balance|billing/i.test(error.message ?? "")) return "no_credit";
  if (error.type === "rate_limit_error") return "rate_limited";
  if (error.type === "overloaded_error" || error.type === "api_error") return "overloaded";
  if (error.type === "authentication_error" || error.type === "permission_error") return "auth";
  return "invalid_request";
}

/**
 * Collect a finished batch. `topicIds` are the run's topics in the order
 * they were labelled. Each result's usage (or error) is recorded, against
 * `meta` and the publication its custom id maps to.
 */
export async function collectBatch(
  batchId: string,
  topicIds: string[],
  meta: {
    userId: string;
    runId: string;
    publicationOf: (customId: string) => string | undefined;
    /** "onboarding" for the batched part of a look-back, so its cost counts toward new accounts. */
    workflow?: "monitoring" | "onboarding";
  },
): Promise<BatchStatus> {
  const batch = await anthropic().messages.batches.retrieve(batchId);
  if (batch.processing_status !== "ended") return { done: false };

  const results = new Map<string, EvaluationOutcome>();
  const usage: UsageRow[] = [];
  for await (const entry of await anthropic().messages.batches.results(batchId)) {
    const base = { workflow: meta.workflow ?? "monitoring", stage: "assessment" as const, userId: meta.userId, runId: meta.runId, publicationId: meta.publicationOf(entry.custom_id) };
    // Keyed by custom_id: batch results arrive in any order.
    if (entry.result.type === "succeeded") {
      const outcome = parseEvaluation(entry.result.message, topicIds, { batch: true });
      results.set(entry.custom_id, outcome);
      usage.push({ ...base, model: entry.result.message.model, usage: usageOf(entry.result.message.usage, true), ok: outcome.ok, errorKind: outcome.ok ? undefined : outcome.kind });
    } else {
      const err = entry.result.type === "errored" ? (entry.result.error as { error?: { type?: string; message?: string } }).error : undefined;
      const kind = entry.result.type === "errored" ? batchErrorKind(err) : "network";
      results.set(entry.custom_id, { ok: false, reason: `batch ${entry.result.type}`, kind });
      usage.push({ ...base, model: "unknown", ok: false, errorKind: kind });
    }
  }
  await recordUsage(usage);
  return { done: true, results };
}

export { classifyAiError };
