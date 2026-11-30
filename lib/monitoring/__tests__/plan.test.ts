import { describe, expect, it } from "vitest";
import { allocateCandidates, daysBefore, jaccard, topicWindow, type Candidate } from "@/lib/monitoring/plan";
import { pub } from "@/test/fixtures";

const NOW = Date.parse("2026-11-15T09:00:00Z");

describe("topicWindow", () => {
  it("looks back 90 days on a topic's first check", () => {
    expect(topicWindow({ backfilledAt: null, lastCheckedAt: null }, NOW)).toEqual({
      from: "2026-08-17",
      to: "2026-11-15",
      backfill: true,
    });
  });

  it("re-reads from a day before the last check, at least two days", () => {
    const w = topicWindow({ backfilledAt: "x", lastCheckedAt: "2026-11-14T09:00:00Z" }, NOW);
    expect(w).toEqual({ from: "2026-11-13", to: "2026-11-15", backfill: false });
    const longer = topicWindow({ backfilledAt: "x", lastCheckedAt: "2026-11-10T09:00:00Z" }, NOW);
    expect(longer.from).toBe("2026-11-09");
  });

  it("caps the window after a long gap", () => {
    const w = topicWindow({ backfilledAt: "x", lastCheckedAt: "2026-09-01T00:00:00Z" }, NOW);
    expect(w.from).toBe("2026-11-01");
  });
});

describe("daysBefore", () => {
  it("shifts an ISO day", () => {
    expect(daysBefore("2026-11-03", 7)).toBe("2026-10-27");
  });
});

describe("allocateCandidates", () => {
  const c = (id: string, topicId: string, prefilter: number): Candidate => ({
    publication: pub(id, id),
    topicId,
    prefilter,
  });

  it("shares the budget across topics so a broad topic cannot starve a narrow one", () => {
    const broad = Array.from({ length: 20 }, (_, i) => c(`b${i}`, "broad", 90 - i));
    const narrow = [c("n1", "narrow", 20), c("n2", "narrow", 18)];
    const { chosen, deferred } = allocateCandidates(
      new Map([
        ["broad", broad],
        ["narrow", narrow],
      ]),
      6,
    );
    expect(chosen.map((x) => x.publication.id).sort()).toEqual(["b0", "b1", "b2", "b3", "n1", "n2"]);
    expect(deferred.get("broad")).toBe(16);
    expect(deferred.get("narrow")).toBe(0);
  });

  it("takes each topic's best candidates first and assesses a shared record once", () => {
    const { chosen } = allocateCandidates(
      new Map([
        ["a", [c("x", "a", 10), c("shared", "a", 50)]],
        ["b", [c("shared", "b", 60), c("y", "b", 5)]],
      ]),
      10,
    );
    // Round one: topic a takes "shared"; topic b skips it and takes "y".
    expect(chosen.map((x) => x.publication.id)).toEqual(["shared", "y", "x"]);
  });
});

describe("allocateCandidates: diversity", () => {
  const c = (id: string, score: number, extra: Partial<Candidate> = {}, title = `${id}`): Candidate => ({
    publication: pub(id, title),
    topicId: "t",
    prefilter: score,
    ...extra,
  });

  it("keeps a strong paper from a quiet angle ahead of the tenth paper from a busy one", () => {
    const busy = Array.from({ length: 10 }, (_, i) => c(`scd${i}`, 80 - i, { angle: "scd" }));
    const structural = c("struct", 62, { angle: "structure" });
    const { chosen } = allocateCandidates(new Map([["t", [...busy, structural]]]), 4);
    expect(chosen.map((x) => x.publication.id)).toContain("struct");
  });

  it("reserves a slot for an exploratory candidate", () => {
    const targeted = Array.from({ length: 12 }, (_, i) => c(`t${i}`, 90 - i, { angle: `a${i % 3}` }));
    const explore = c("explore", 40, { exploratory: true, angle: "explore" });
    const { chosen } = allocateCandidates(new Map([["t", [...targeted, explore]]]), 7);
    expect(chosen.map((x) => x.publication.id)).toContain("explore");
  });

  it("drops near-duplicates of a better-ranked record and counts them", () => {
    const a = c("a", 80, {}, "Allosteric regulation of hemoglobin oxygen affinity by 2,3-BPG in red cells");
    const b = c("b", 70, {}, "Allosteric regulation of hemoglobin oxygen affinity by 2,3-BPG in red cells.");
    const other = c("o", 60, {}, "Molecular dynamics of the hemoglobin T to R transition");
    const { chosen, duplicates } = allocateCandidates(new Map([["t", [a, b, other]]]), 10);
    expect(chosen.map((x) => x.publication.id)).toEqual(["a", "o"]);
    expect(duplicates.get("t")).toBe(1);
  });

  it("returns the leftovers so they can be carried forward", () => {
    const list = Array.from({ length: 5 }, (_, i) => c(`x${i}`, 50 + i));
    const { leftover, deferred } = allocateCandidates(new Map([["t", list]]), 2);
    expect(leftover.get("t")).toHaveLength(3);
    expect(deferred.get("t")).toBe(3);
  });
});

describe("jaccard", () => {
  it("measures word overlap", () => {
    expect(jaccard(new Set(["a", "b"]), new Set(["a", "b"]))).toBe(1);
    expect(jaccard(new Set(["a"]), new Set(["b"]))).toBe(0);
  });
});
