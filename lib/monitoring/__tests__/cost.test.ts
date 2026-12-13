import { describe, expect, it } from "vitest";
import { costUsd } from "@/lib/monitoring/cost";

describe("costUsd", () => {
  it("prices usage per model, with cache reads cheap and batches half price", () => {
    const usage = { input: 1_000_000, output: 100_000, cacheRead: 1_000_000, cacheWrite: 0 };
    expect(costUsd(usage, "claude-opus-5-5")).toBeCloseTo(4 + 2 + 0.2);
    expect(costUsd({ ...usage, batch: true }, "claude-opus-5-5")).toBeCloseTo(3.1);
    expect(costUsd(usage, "claude-sonnet-5-5")).toBeCloseTo(2 + 1 + 0.1);
  });

  it("prices fallback models at their own rates, not as the model that declined", () => {
    const usage = { input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
    expect(costUsd(usage, "claude-opus-5")).toBeCloseTo(5 + 2.5);
    expect(costUsd(usage, "claude-opus-5-5")).toBeCloseTo(4 + 2);
    expect(costUsd(usage, "claude-sonnet-5")).toBeCloseTo(2 + 1);
  });
});
