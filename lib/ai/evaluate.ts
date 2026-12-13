import "server-only";

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { env } from "@/lib/env";
import { assessmentSchema } from "@/lib/ai/schema";
import { SYSTEM_PROMPT, itemBlock, topicLabel, topicsBlock } from "@/lib/ai/prompt";
import { classifyAiError, recordUsage, responseUsageRows, type AiErrorKind, type CallMeta } from "@/lib/ai/usage";
import { usageOf } from "@/lib/monitoring/cost";
import type { AiAssessment, MonitoringTopic, Publication, StudentProfile } from "@/lib/types";

let client: Anthropic | null = null;
export function anthropic(): Anthropic {
  client ??= new Anthropic();
  return client;
}

const outputFormat = zodOutputFormat(assessmentSchema);

/**
 * Request body for one evaluation, shared by the manual path and the
 * scheduled batch so both judge items identically. Instructions, then the
 * researcher's topics, then the record: the first two are a stable prefix
 * and are cached across every item evaluated for the same user.
 */
export function evaluationParams(topics: MonitoringTopic[], pub: Publication, student?: StudentProfile) {
  return {
    model: env.model(),
    max_tokens: 16000,
    system: [
      { type: "text" as const, text: SYSTEM_PROMPT },
      {
        type: "text" as const,
        text: topicsBlock(topics, student),
        cache_control: { type: "ephemeral" as const },
      },
    ],
    messages: [{ role: "user" as const, content: itemBlock(pub) }],
    output_config: { effort: "medium" as const, format: outputFormat },
  };
}

const clampScore = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

export type EvaluationOutcome =
  | { ok: true; assessment: AiAssessment }
  | { ok: false; reason: string; kind?: AiErrorKind };

/**
 * Validate a finished model response into an assessment. `topicIds` are the
 * topics in the order they were labelled in the request (T1, T2, ...), so the
 * model's label can be mapped back to a topic.
 */
export function parseEvaluation(
  message: {
    stop_reason: string | null;
    model: string;
    content: { type: string; text?: string }[];
    usage?: Parameters<typeof usageOf>[0];
  },
  topicIds: string[],
  opts: { batch?: boolean } = {},
): EvaluationOutcome {
  if (message.stop_reason === "refusal") return { ok: false, reason: "declined by model", kind: "declined" };
  if (message.stop_reason === "max_tokens") return { ok: false, reason: "response truncated", kind: "malformed" };
  const text = [...message.content].reverse().find((b) => b.type === "text")?.text;
  if (!text) return { ok: false, reason: "no text in response", kind: "malformed" };

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, reason: "response was not JSON", kind: "malformed" };
  }
  const parsed = assessmentSchema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: "response did not match schema", kind: "malformed" };

  const { topic, ...a } = parsed.data;
  // Keep the overall score consistent with the kind of relevance: keyword
  // overlap alone never clears a threshold, and "adjacent" is background.
  const cap = a.relevanceKind === "superficial" || a.relevanceKind === "unrelated" ? 39 : a.relevanceKind === "adjacent" ? 59 : 100;
  a.relevance = { ...a.relevance, score: Math.min(a.relevance.score, cap) };
  const dim = (d: { score: number; reason: string }) => ({
    score: clampScore(d.score),
    reason: d.reason,
  });
  const topicIndex = topicIds.findIndex((_, i) => topicLabel(i) === topic.trim().toUpperCase());
  return {
    ok: true,
    assessment: {
      ...a,
      // An unrecognised label leaves the topic unset; callers fall back to
      // the topic the record was retrieved for.
      topicId: topicIndex >= 0 ? topicIds[topicIndex] : undefined,
      significance: { level: a.significance.level, reason: a.significance.reason },
      relevance: dim(a.relevance),
      facets: {
        question: clampScore(a.facets.question),
        mechanism: clampScore(a.facets.mechanism),
        methods: clampScore(a.facets.methods),
        usefulness: clampScore(a.facets.usefulness),
      },
      novelty: dim(a.novelty),
      evidence: dim(a.evidence),
      strategic: dim(a.strategic),
      model: message.model,
      evaluatedAt: new Date().toISOString(),
      usage: usageOf(message.usage, opts.batch),
    },
  };
}

/** Unreadable answers (invalid JSON, schema mismatch, truncation) are retried this many times on the same model. */
const MALFORMED_RETRIES = 1;

/**
 * Evaluate one item now. Used for manual checks, where the user is waiting.
 *
 * Failures are kept apart:
 *   - rate limits, overload and network errors: retried by the SDK with
 *     backoff (maxRetries), then reported as transient so the record is
 *     tried again in a later check;
 *   - an unreadable answer: retried once on the same model, then reported;
 *   - a safety refusal: reported as "declined" and never sent to another
 *     model or retried;
 *   - credit, key and spending-limit failures: reported as blocking.
 * Usage and failures are recorded against `meta`.
 */
export async function evaluateNow(
  topics: MonitoringTopic[],
  pub: Publication,
  student?: StudentProfile,
  meta: Omit<CallMeta, "stage" | "publicationId"> = { workflow: "monitoring" },
): Promise<EvaluationOutcome> {
  const params = evaluationParams(topics, pub, student);
  let outcome: EvaluationOutcome = { ok: false, reason: "not attempted", kind: "malformed" };
  for (let attempt = 0; attempt <= MALFORMED_RETRIES; attempt++) {
    const started = Date.now();
    try {
      const message = await anthropic().messages.create(params, { maxRetries: 3 });
      outcome = parseEvaluation(message, topics.map((t) => t.id));
      await recordUsage(
        responseUsageRows({ ...meta, stage: "assessment", publicationId: pub.id }, message, params.model, {
          ok: outcome.ok,
          errorKind: outcome.ok ? undefined : outcome.kind,
          latencyMs: Date.now() - started,
        }),
      );
    } catch (error) {
      const kind = classifyAiError(error);
      await recordUsage([{ ...meta, stage: "assessment", publicationId: pub.id, model: params.model, ok: false, errorKind: kind, latencyMs: Date.now() - started }]);
      return { ok: false, reason: error instanceof Error ? error.message.slice(0, 200) : "network error", kind };
    }
    if (outcome.ok || outcome.kind !== "malformed") return outcome;
  }
  return outcome;
}

/** Run `task` over `items` with at most `limit` in flight. */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await task(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}
