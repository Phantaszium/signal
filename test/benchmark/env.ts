import { existsSync } from "node:fs";

/**
 * Benchmarks call live APIs with the same keys as the app (Anthropic, NCBI,
 * Voyage). Load .env.local so a run never silently goes without them: a
 * missing Anthropic key once made every screening call fail open.
 */
export function loadBenchmarkEnv(): void {
  if (existsSync(".env.local")) process.loadEnvFile(".env.local");
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY is not set: add it to .env.local before running benchmarks.");
}
