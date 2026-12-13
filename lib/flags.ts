/**
 * Feature flags for the pilot, from profiles.flags. Pure: safe in the browser.
 *
 * Cohorts test three value propositions without separate builds:
 *   A  research monitoring
 *   B  monitoring + personalized reading plans
 *   C  monitoring + reading plans + project-aware research assistant
 * Individual flags override the cohort, e.g. {"cohort": "A", "reading_plan": true}.
 * Accounts without a cohort get A, today's product.
 */

export type Cohort = "A" | "B" | "C";

export interface Features {
  cohort: Cohort;
  readingPlan: boolean;
  assistant: boolean;
}

export function featuresFor(flags: Record<string, unknown> | null | undefined): Features {
  const f = flags ?? {};
  const cohort: Cohort = f.cohort === "B" || f.cohort === "C" ? f.cohort : "A";
  const bool = (key: string, fallback: boolean) => (typeof f[key] === "boolean" ? (f[key] as boolean) : fallback);
  return {
    cohort,
    readingPlan: bool("reading_plan", cohort === "B" || cohort === "C"),
    assistant: bool("assistant", cohort === "C"),
  };
}
