/**
 * AI cost accounting. Each assessment stores the token usage the API
 * reported; this prices it. Prices are per million tokens (Anthropic
 * first-party rates, 2026-11); batch requests are half price.
 */

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  batch?: boolean;
}

const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  // Server-side fallback targets: a declined Opus 5.5 / Sonnet 5.5 request is
  // served by these, at their own rates.
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2 },
};

// Longest id first, so "claude-opus-5-5" never matches "claude-opus-5".
const PRICE_KEYS = Object.keys(PRICES).sort((a, b) => b.length - a.length);

/** Unknown models are priced as Opus 5.5, so estimates err high. */
export function priceOf(model: string) {
  const key = PRICE_KEYS.find((k) => model.startsWith(k));
  return PRICES[key ?? "claude-opus-5-5"];
}

export function costUsd(usage: TokenUsage, model: string): number {
  const p = priceOf(model);
  const dollars =
    (usage.input * p.input + usage.cacheWrite * p.input * 1.25 + usage.cacheRead * p.cacheRead + usage.output * p.output) /
    1_000_000;
  return usage.batch ? dollars / 2 : dollars;
}

/** Read usage from an API response, tolerating missing fields. */
export function usageOf(
  u: { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null } | null | undefined,
  batch = false,
): TokenUsage | undefined {
  if (!u) return undefined;
  return {
    input: u.input_tokens ?? 0,
    output: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    cacheWrite: u.cache_creation_input_tokens ?? 0,
    ...(batch ? { batch } : {}),
  };
}

type RawUsage = Parameters<typeof usageOf>[0];
type RawIteration = NonNullable<RawUsage> & { type?: string; model?: string | null };

export interface Attempt {
  model: string;
  usage: TokenUsage | undefined;
  /** A model that declined before the fallback model served the response. */
  declined: boolean;
}

/**
 * Every model that ran for one response. With server-side fallback the
 * top-level usage covers only the model that answered; `usage.iterations`
 * also lists the declined attempt, which is billed and was missing from the
 * recorded cost. Without a fallback this is the single top-level attempt.
 */
export function attemptsOf(
  message: { model: string; usage?: (RawUsage & { iterations?: RawIteration[] | null }) | null },
  requested: string,
): Attempt[] {
  const its = message.usage?.iterations ?? [];
  if (!its.some((i) => i.type === "fallback_message")) {
    return [{ model: message.model, usage: usageOf(message.usage), declined: false }];
  }
  return its.map((i) => ({
    model: i.type === "fallback_message" ? (i.model ?? message.model) : (i.model ?? requested),
    usage: usageOf(i),
    declined: i.type !== "fallback_message",
  }));
}

/**
 * Fallback per-call cost estimates (US dollars), used only for budget checks
 * until a week of measured usage exists (lib/ai/usage.ts averageCost).
 * Assumptions, not measurements: Opus 5.5 assessment ~2.5k in / 1.8k out;
 * Haiku 5.5 triage ~1.2k in / 0.2k out.
 */
export const ESTIMATE = {
  assessmentBatch: 0.023,
  assessmentDirect: 0.046,
  triage: 0.0003,
  escalation: 0.005,
  // Measured on the 2026-12-12 preview test (Opus 5.5 with fallback).
  guide: 0.05,
  terms: 0.012,
  strategy: 0.02,
} as const;
