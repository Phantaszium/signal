import { beforeEach, describe, expect, it, vi } from "vitest";

// A fake ai_usage table: reads return today's recorded costs, inserts are kept.
const state = { costs: [] as { user_id: string | null; cost_usd: number }[], inserted: [] as Record<string, unknown>[] };

vi.mock("@/lib/supabase/admin", () => ({
  db: () => ({
    from: () => {
      let userId: string | null = null;
      const q = {
        select: () => q,
        gte: () => q,
        order: () => q,
        eq: (col: string, v: string) => {
          if (col === "user_id") userId = v;
          return q;
        },
        range: () => q,
        // The query builder is awaited after its filters are applied.
        then: (resolve: (v: unknown) => void) => resolve({ data: state.costs.filter((c) => !userId || c.user_id === userId), error: null }),
        insert: async (rows: Record<string, unknown>[]) => {
          state.inserted.push(...rows);
          return { error: null };
        },
      };
      return q;
    },
  }),
}));

const { allowOnDemand, BUDGET, responseUsageRows } = await import("@/lib/ai/usage");
const { attemptsOf } = await import("@/lib/monitoring/cost");

beforeEach(() => {
  state.costs = [];
  state.inserted = [];
});

describe("allowOnDemand", () => {
  it("allows work within both limits and records nothing", async () => {
    state.costs = [{ user_id: "u1", cost_usd: 0.5 }];
    expect(await allowOnDemand({ workflow: "guide", userId: "u1" }, 0.05)).toBe(true);
    expect(state.inserted).toHaveLength(0);
  });

  it("blocks a user over their daily limit and records the block", async () => {
    state.costs = [{ user_id: "u1", cost_usd: BUDGET.userDailyUsd - 0.01 }];
    expect(await allowOnDemand({ workflow: "explain", stage: "assessment", userId: "u1" }, 0.05)).toBe(false);
    expect(state.inserted).toMatchObject([{ workflow: "explain", stage: "assessment", status: "error", error_kind: "budget_exceeded", cost_usd: 0 }]);
  });

  it("holds admins to the overall limit only", async () => {
    state.costs = [{ user_id: "admin", cost_usd: BUDGET.userDailyUsd + 1 }];
    expect(await allowOnDemand({ workflow: "guide", userId: "admin" }, 0.05, true)).toBe(true);
    state.costs = [{ user_id: "other", cost_usd: BUDGET.dailyUsd }];
    expect(await allowOnDemand({ workflow: "guide", userId: "admin" }, 0.05, true)).toBe(false);
  });
});

describe("fallback cost accounting", () => {
  const served = {
    model: "claude-opus-5",
    usage: {
      input_tokens: 1275,
      output_tokens: 2539,
      cache_creation_input_tokens: 4718,
      cache_read_input_tokens: 0,
      iterations: [
        { type: "message", input_tokens: 1277, output_tokens: 0, cache_creation_input_tokens: 4718, cache_read_input_tokens: 0 },
        { type: "fallback_message", model: "claude-opus-5", input_tokens: 1275, output_tokens: 2539, cache_creation_input_tokens: 4718, cache_read_input_tokens: 0 },
      ],
    },
  };

  it("counts the declined attempt as well as the fallback that answered", () => {
    const attempts = attemptsOf(served, "claude-opus-5-5");
    expect(attempts.map((a) => [a.model, a.declined])).toEqual([
      ["claude-opus-5-5", true],
      ["claude-opus-5", false],
    ]);
    const rows = responseUsageRows({ workflow: "explain", stage: "assessment" }, served, "claude-opus-5-5", { ok: true, latencyMs: 30_000 });
    expect(rows.map((r) => [r.model, r.ok, r.errorKind])).toEqual([
      ["claude-opus-5-5", false, "declined"],
      ["claude-opus-5", true, undefined],
    ]);
  });

  it("is the single top-level attempt when no fallback ran", () => {
    const plain = { model: "claude-sonnet-5-5", usage: { input_tokens: 10, output_tokens: 5, iterations: [{ type: "message", input_tokens: 10, output_tokens: 5 }] } };
    expect(attemptsOf(plain, "claude-sonnet-5-5")).toEqual([
      { model: "claude-sonnet-5-5", usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, declined: false },
    ]);
  });
});
