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
