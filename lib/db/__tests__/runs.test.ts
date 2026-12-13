import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/supabase/admin", () => ({ db: () => ({}) }));
const { toRun } = await import("@/lib/db/runs");

describe("toRun", () => {
  const row = {
    id: "r2",
    user_id: "u",
    mode: "onboarding" as const,
    status: "evaluating" as const,
    batch_id: "b",
    error: null,
    created_at: "2026-12-13T17:55:30Z",
    completed_at: null,
  };

  it("keeps the link from a look-back's batch run to the look-back", () => {
    const run = toRun({ ...row, diagnostics: { topicOrder: ["t1"], topics: [], deferredFrom: "r1" } });
    expect(run.diagnostics.deferredFrom).toBe("r1");
  });

  it("reads runs without diagnostics as having none", () => {
    expect(toRun({ ...row, diagnostics: null }).diagnostics).toEqual({ topicOrder: [], topics: [], durationMs: undefined, aiFailure: undefined });
  });
});
