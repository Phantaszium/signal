import { describe, expect, it } from "vitest";
import { featuresFor } from "@/lib/flags";

describe("featuresFor", () => {
  it("maps cohorts to features, defaulting to today's product", () => {
    expect(featuresFor(undefined)).toEqual({ cohort: "A", readingPlan: false, assistant: false });
    expect(featuresFor({ cohort: "B" })).toEqual({ cohort: "B", readingPlan: true, assistant: false });
    expect(featuresFor({ cohort: "C" })).toEqual({ cohort: "C", readingPlan: true, assistant: true });
  });

  it("lets individual flags override the cohort, and ignores junk", () => {
    expect(featuresFor({ cohort: "A", reading_plan: true }).readingPlan).toBe(true);
    expect(featuresFor({ cohort: "C", assistant: false }).assistant).toBe(false);
    expect(featuresFor({ cohort: "Z", reading_plan: "yes" })).toEqual({ cohort: "A", readingPlan: false, assistant: false });
  });
});
