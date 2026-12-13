import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A fake ai_usage table with the operations the budget code uses: summed
 * reads (optionally per user), inserts (with or without returning the id)
 * and deletes by id or run.
 */
interface Row {
  id: number;
  user_id: string | null;
  run_id: string | null;
  cost_usd: number;
  status: string;
  batch: boolean;
  created_at: string;
  error_kind?: string | null;
}
const state = { rows: [] as Row[], nextId: 1, readDelayMs: 0 };

vi.mock("@/lib/supabase/admin", () => ({
  db: () => ({
    from: () => {
      const filters: [string, unknown][] = [];
      const match = (r: Row) => filters.every(([col, v]) => (r as unknown as Record<string, unknown>)[col] === v);
      const q = {
        select: () => q,
        gte: () => q,
        order: () => q,
        range: () => q,
        eq: (col: string, v: unknown) => {
          filters.push([col, v]);
          return q;
        },
        then: (resolve: (v: unknown) => void) =>
          setTimeout(() => resolve({ data: state.rows.filter(match).map((r) => ({ ...r })), error: null }), state.readDelayMs),
        insert: (input: Partial<Row> | Partial<Row>[]) => {
          const added = (Array.isArray(input) ? input : [input]).map((r) => {
            const row = { id: state.nextId++, created_at: new Date().toISOString(), batch: false, run_id: null, user_id: null, cost_usd: 0, status: "ok", ...r } as Row;
            state.rows.push(row);
            return row;
          });
          const result = { data: null, error: null };
          return {
            select: () => ({ single: async () => ({ data: { id: added[0].id }, error: null }) }),
            then: (resolve: (v: unknown) => void) => resolve(result),
          };
        },
        delete: () => {
          const del = {
            eq: (col: string, v: unknown) => {
              filters.push([col, v]);
              return del;
            },
            then: (resolve: (v: unknown) => void) => {
              state.rows = state.rows.filter((r) => !match(r));
              resolve({ error: null });
            },
          };
          return del;
        },
      };
      return q;
    },
  }),
}));

const { BUDGET, releaseRunReservations, reserveBudget, responseUsageRows, spentSince, withinOnDemandBudget } = await import("@/lib/ai/usage");
const { attemptsOf } = await import("@/lib/monitoring/cost");

const spend = (user: string | null, usd: number, extra: Partial<Row> = {}) =>
  state.rows.push({ id: state.nextId++, user_id: user, run_id: null, cost_usd: usd, status: "ok", batch: false, created_at: new Date().toISOString(), ...extra });

beforeEach(() => {
  state.rows = [];
  state.nextId = 1;
  state.readDelayMs = 0;
});

describe("withinOnDemandBudget", () => {
  it("runs the work within both limits and leaves no reservation behind", async () => {
    spend("u1", 0.5);
    const out = await withinOnDemandBudget({ workflow: "guide", userId: "u1" }, 0.05, false, async () => {
      // While the call runs, its estimate counts against the limits.
      expect(state.rows.filter((r) => r.status === "reserved")).toHaveLength(1);
      return "guide";
    });
    expect(out).toBe("guide");
    expect(state.rows.filter((r) => r.status === "reserved")).toHaveLength(0);
  });

  it("blocks a user over their daily limit, records the block and never calls the AI", async () => {
    spend("u1", BUDGET.userDailyUsd - 0.01);
    const work = vi.fn(async () => "x");
    expect(await withinOnDemandBudget({ workflow: "explain", stage: "assessment", userId: "u1" }, 0.05, false, work)).toBeNull();
    expect(work).not.toHaveBeenCalled();
    expect(state.rows.find((r) => r.error_kind === "budget_exceeded")).toMatchObject({ status: "error", cost_usd: 0 });
    expect(state.rows.filter((r) => r.status === "reserved")).toHaveLength(0);
  });

  it("releases the reservation when the work throws", async () => {
    await expect(withinOnDemandBudget({ workflow: "terms", userId: "u1" }, 0.01, false, async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(state.rows.filter((r) => r.status === "reserved")).toHaveLength(0);
  });

  it("holds admins to the overall limit only", async () => {
    spend("admin", BUDGET.userDailyUsd + 1);
    expect(await withinOnDemandBudget({ workflow: "guide", userId: "admin" }, 0.05, true, async () => "ok")).toBe("ok");
    spend("other", BUDGET.dailyUsd);
    expect(await withinOnDemandBudget({ workflow: "guide", userId: "admin" }, 0.05, true, async () => "ok")).toBeNull();
  });
});

describe("reserveBudget under concurrency", () => {
  it("never lets simultaneous requests overspend together", async () => {
    // $0.10 left for the user; ten requests of $0.03 arrive at once, and every
    // read is slow, so all of them check before any finishes.
    spend("u1", BUDGET.userDailyUsd - 0.1);
    state.readDelayMs = 5;
    const results = await Promise.all(
      Array.from({ length: 10 }, () => reserveBudget(0.03, { workflow: "explain", stage: "assessment", userId: "u1" })),
    );
    const granted = results.filter((r) => r.ok).length;
    expect(granted * 0.03).toBeLessThanOrEqual(0.1 + 1e-9);
    // Blocked requests withdrew their reservations; granted ones still hold theirs.
    expect(state.rows.filter((r) => r.status === "reserved")).toHaveLength(granted);
  });

  it("counts a batch's reservation until its run is collected, then releases it", async () => {
    const r = await reserveBudget(1.5, { workflow: "monitoring", stage: "assessment", userId: "u1", runId: "run1" }, { batch: true });
    expect(r.ok).toBe(true);
    // Another request now sees the batch's committed estimate.
    expect(await spentSince(new Date(0), "u1")).toBeCloseTo(1.5);
    const second = await reserveBudget(0.6, { workflow: "explain", stage: "assessment", userId: "u1" });
    expect(second.ok).toBe(false);
    await releaseRunReservations("run1");
    expect(await spentSince(new Date(0), "u1")).toBeCloseTo(0);
  });

  it("stops counting a direct call's reservation after 15 minutes (its process died)", async () => {
    spend("u1", 1.9, { status: "reserved", created_at: new Date(Date.now() - 20 * 60_000).toISOString() });
    spend("u1", 0.5, { status: "reserved", batch: true, created_at: new Date(Date.now() - 20 * 60_000).toISOString() });
    expect(await spentSince(new Date(0), "u1")).toBeCloseTo(0.5);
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
