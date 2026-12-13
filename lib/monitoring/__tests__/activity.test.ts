import { describe, expect, it } from "vitest";
import { activityEstimate, backfillCheck } from "@/lib/monitoring/activity";
import type { RunRecord, TopicCheck } from "@/lib/monitoring/types";

const check = (o: Partial<TopicCheck> = {}): TopicCheck => ({
  topicId: "t1",
  name: "Hemoglobin Oxygenation",
  window: { from: "2026-09-01", to: "2026-11-30" },
  backfill: true,
  sources: { pubmed: { status: "ok", scanned: 160, fetched: 104, matched: 98 } },
  fetched: 104,
  matched: 98,
  excluded: 0,
  alreadyAssessed: 0,
  queued: 22,
  deferred: 44,
  triaged: 54,
  assessed: 22,
  developments: 9,
  highlyRelevant: 2,
  ...o,
});
const done = { status: "complete" as const };

describe("activityEstimate", () => {
  it("reports what was read and found, as a lower bound, without extrapolating", () => {
    const a = activityEstimate(check(), done);
    expect(a.headline).toBe("At least 9 relevant papers in the past 90 days, 2 highly relevant");
    expect(a.coverage).toContain("returned 104 records");
    expect(a.coverage).toContain("gave 54 candidates a quick first read and fully assessed 22 papers");
    expect(a.coverage).toContain("44 lower-ranked candidates were not read, so there may be more relevant work");
    expect(a.pace).toBe("active");
    // No rates or projections.
    expect(`${a.headline} ${a.coverage} ${a.outlook}`).not.toMatch(/per week|per month|expect \d|%/i);
  });

  it("calls a quiet topic specialised, and suggests broadening only when little matched", () => {
    const narrow = activityEstimate(check({ fetched: 6, matched: 4, triaged: 4, assessed: 2, deferred: 0, developments: 0, highlyRelevant: 0 }), done);
    expect(narrow.pace).toBe("specialised");
    expect(narrow.suggestBroaden).toBe(true);
    expect(narrow.outlook).toContain("it is your choice");
    const quietButBroad = activityEstimate(check({ developments: 0, highlyRelevant: 0 }), done);
    expect(quietButBroad.suggestBroaden).toBe(false);
  });

  it("says when sources failed, and does not present a failed run as a result", () => {
    const partial = activityEstimate(check({ sources: { pubmed: { status: "failed", scanned: 0, fetched: 0, matched: 0 } } }), done);
    expect(partial.incomplete).toBe(true);
    expect(partial.coverage).toContain("partial picture");
    const failed = activityEstimate(check(), { status: "failed" });
    expect(failed.state).toBe("failed");
    expect(failed.coverage).toContain("not the same as finding nothing");
    expect(activityEstimate(check(), { status: "evaluating" }).state).toBe("pending");
  });
});

describe("backfillCheck", () => {
  it("finds the newest run holding the topic's first look-back", () => {
    const run = (id: string, backfill: boolean): RunRecord => ({
      id,
      userId: "u",
      mode: "scheduled",
      status: "complete",
      diagnostics: { topicOrder: ["t1"], topics: [check({ backfill })] },
      batchId: null,
      error: null,
      createdAt: "2026-11-30T00:00:00Z",
      completedAt: null,
    });
    expect(backfillCheck("t1", [run("later", false), run("first", true)])?.run.id).toBe("first");
    expect(backfillCheck("t1", [run("later", false)])).toBeNull();
  });
});

describe("activityEstimate with a batched look-back", () => {
  const now = check({ queued: 10, assessed: 10, developments: 6, highlyRelevant: 1, batched: 18 });
  const later = check({ backfill: false, queued: 18, deferred: 0, assessed: 17, developments: 4, highlyRelevant: 2, finalFailures: 1, failedAssessments: 0 });

  it("says how many more are being read while the batch is pending", () => {
    const a = activityEstimate(now, done, { run: { status: "evaluating" }, check: later });
    expect(a.coverage).toContain("18 more candidates are being read now");
    expect(a.headline).toBe("At least 6 relevant papers in the past 90 days, 1 highly relevant");
  });

  it("adds the batch's results once collected, and names what was not assessed", () => {
    const a = activityEstimate(now, done, { run: { status: "complete" }, check: later });
    expect(a.assessed).toBe(27);
    expect(a.headline).toBe("At least 10 relevant papers in the past 90 days, 3 highly relevant");
    expect(a.coverage).toContain("1 candidate was not assessed");
    expect(a.coverage).not.toContain("being read now");
  });

  it("says a failed batch will be retried, never that nothing was found", () => {
    const a = activityEstimate(now, done, { run: { status: "failed" }, check: later });
    expect(a.coverage).toContain("18 more candidates could not be read in this look-back and will be retried");
  });

  it("links the batch run to its look-back", () => {
    const run = (o: Partial<RunRecord>): RunRecord => ({ id: "r", userId: "u", mode: "onboarding", status: "complete", diagnostics: { topicOrder: ["t1"], topics: [] }, batchId: null, error: null, createdAt: "", completedAt: null, ...o });
    const lookback = run({ id: "r1", diagnostics: { topicOrder: ["t1"], topics: [now] } });
    const batch = run({ id: "r2", status: "evaluating", batchId: "b", diagnostics: { topicOrder: ["t1"], topics: [later], deferredFrom: "r1" } });
    expect(backfillCheck("t1", [batch, lookback])).toMatchObject({ run: { id: "r1" }, batch: { run: { id: "r2" } } });
  });
});
