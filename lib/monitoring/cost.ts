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
};

/** Unknown models are priced as Opus 5.5, so estimates err high. */
export function priceOf(model: string) {
  const key = Object.keys(PRICES).find((k) => model.startsWith(k));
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
} as const;
